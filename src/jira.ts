import { jiraDocument as document } from "./jira-documents.js";
import { jiraComment, jiraCreateField, jiraIssue, jiraIssueType, jiraProject, jiraUser, jiraVersion } from "./jira-models.js";
import { attachmentForm, decodeFile, readConfinedFile } from "./media.js";
import { basename } from "node:path";
import { JiraScope } from "./jira-scope.js";
import { productService } from "./auth.js";
import { jiraMediaTools } from "./media.js";
import { z } from "zod";
import { Api, segment, type Tool } from "./core.js";
import { register } from "./jira-tool.js";
import { JiraCommentPolicy, retainMedia } from "./jira-comments.js";
import { serviceDeskTools } from "./jira-service-desk.js";
import { jiraAgileTools } from "./jira-agile.js";
import { jiraDevTools } from "./jira-dev.js";
import { jiraExtraTools } from "./jira-extra.js";
import { jiraFormTools } from "./jira-forms.js";
import { queryLiteral, withScope } from "./query-scope.js";

const nonempty = z.string().min(1);
const issueKey = nonempty.describe("Issue key, for example OPS-42.");
const projectKey = z.string().regex(/^[A-Za-z][A-Za-z0-9_]*$/);
const maxResults = z.number().int().min(1).max(100);
const offset = z.number().int().nonnegative();
const essentialFields = "assignee,created,description,issuetype,labels,priority,reporter,status,summary,updated,versions";
const jsonFields = z.union([z.record(z.string(), z.unknown()), z.string()]).optional()
  .describe("Jira field object, or the same object encoded as a JSON string.");
const searchInput = {
  jql: z.string(),
  fields: z.string().default(essentialFields),
  limit: maxResults.default(10),
  start_at: offset.default(0).describe("Server/Data Center pagination offset."),
  page_token: nonempty.optional().describe("Cloud continuation token returned as next_page_token."),
  projects_filter: z.string().optional().describe("Comma-separated project keys."),
  expand: z.string().optional(), use_display_names: z.boolean().optional(),
};

type ObjectFields = Record<string, unknown>;

function asObject(value: unknown): ObjectFields {
  const parsed: unknown = typeof value === "string" ? JSON.parse(value) : value;
  if (parsed === undefined) return {};
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Expected a JSON object.");
  }
  return parsed as ObjectFields;
}

function list(value: string): string[] {
  return value.split(",").map(item => item.trim()).filter(Boolean);
}

function normalizedFields(value: ObjectFields, cloud: boolean): ObjectFields {
  const fields = { ...value };
  for (const key of ["description", "environment"]) {
    if (typeof fields[key] === "string") fields[key] = document(fields[key], cloud);
  }
  if (typeof fields.parent === "string") fields.parent = { key: fields.parent };
  return fields;
}

export function jiraTools(env: NodeJS.ProcessEnv): Tool[] {
  const service = productService(env, "JIRA");
  if (!service) return [];
  const { cloud, api: client } = service;
  const prefix = `rest/api/${cloud ? "3" : "2"}`;
  const scope = new JiraScope(client, prefix, env.JIRA_PROJECTS_FILTER);
  const commentPolicy = new JiraCommentPolicy(client, prefix, env.JIRA_INTERNAL_ONLY_PROJECTS);
  const issue = (key: string) => `${prefix}/issue/${segment(key)}`;
  const project = (key: string) => `${prefix}/project/${segment(key)}`;
  const assign = (identifier: string | null) => cloud ? { accountId: identifier } : { name: identifier };
  let fieldCache: Promise<{ id: string; name: string }[]> | undefined;
  function getFields(refresh = false) {
    if (refresh) fieldCache = undefined;
    fieldCache ??= client.request(prefix + "/field").catch((error: unknown) => {
      fieldCache = undefined;
      throw error;
    });
    return fieldCache!;
  }
  async function resolveFields(value: string): Promise<string> {
    const names = list(value);
    if (!names.some(field => /\s/.test(field))) return names.map(field => field.replace(/^cf_(\d+)$/, "customfield_$1")).join(",");
    const rows = await getFields();
    return names.map(field => rows.find(item => item.name.toLowerCase() === field.toLowerCase())?.id ?? field).join(",");
  }

  async function findUser(value: string) {
    if (value.toLowerCase() === "me") return client.request(prefix + "/myself");
    if (!cloud) {
      if (!value.includes("@")) return client.request(prefix + "/user", { query: { username: value } });
      const users = await client.request(prefix + "/user/search", { query: { username: value, maxResults: 20 } });
      return users.find((u: ObjectFields) => String(u.emailAddress).toLowerCase() === value.toLowerCase());
    }
    if (!value.includes("@") && (value.includes(":") || /^[a-f0-9]{20,}$/i.test(value))) {
      return client.request(prefix + "/user", { query: { accountId: value } });
    }
    const users = await client.request(prefix + "/user/search", { query: { query: value, maxResults: 20 } });
    return users.find((u: ObjectFields) => [u.accountId, u.emailAddress, u.displayName].some(x =>
      typeof x === "string" && x.toLowerCase() === value.toLowerCase())) ?? (users.length === 1 ? users[0] : undefined);
  }

  async function loadIssue(key: string, fields: string, options: {
    expand?: string; properties?: string; updateHistory?: boolean; commentLimit?: number; displayNames?: boolean;
  } = {}) {
    const record = await client.request(issue(key), { query: {
      fields: await resolveFields(fields), expand: options.expand, properties: options.properties, updateHistory: options.updateHistory,
    } });
    const wantsComments = fields === "*all" || list(fields).includes("comment");
    if (wantsComments && options.commentLimit && !record.fields?.comment?.comments) {
      const response = await client.request(issue(key) + "/comment", { query: { maxResults: options.commentLimit } });
      record.fields = { ...record.fields, comment: response };
    }
    if (record.fields?.comment?.comments) {
      record.fields.comment.comments = record.fields.comment.comments.slice(0, options.commentLimit ?? 10);
    }
    return { record, result: jiraIssue(record, service!.url, fields, options.displayNames) };
  }

  async function addIssueComment(key: string, body: string, visibility?: ObjectFields, publicComment?: boolean) {
    key = await commentPolicy.add(key, publicComment);
    if (publicComment !== undefined) {
      if (visibility !== undefined) throw new Error("Use public for JSM or visibility for Jira issue comments.");
      return client.request(`rest/servicedeskapi/request/${segment(key)}/comment`, {
        experimentalApi: true, method: "POST", body: { body, public: publicComment },
      });
    }
    return client.request(issue(key) + "/comment", {
      method: "POST", body: { body: document(body, cloud), visibility },
    });
  }

  async function applyTransition(key: string, id: string, fields: ObjectFields, comment?: string, updates?: ObjectFields) {
    const path = issue(key) + "/transitions";
    const value = id.trim();
    let selected = value;
    if (!/^\d+$/.test(value)) {
      const data = await client.request(path);
      const matches = (data.transitions ?? []).filter((t: { name: string }) => t.name.toLowerCase() === value.toLowerCase());
      if (matches.length !== 1) throw new Error("Transition name is missing or ambiguous. Use jira_get_transitions for the ID.");
      selected = String(matches[0].id);
    }
    commentPolicy.rejectCommentFields(fields);
    const update = { ...updates };
    if (comment || update.comment !== undefined) await commentPolicy.add(key, undefined);
    if (comment) {
      const existing = Array.isArray(update.comment) ? update.comment : [];
      update.comment = [...existing, { add: { body: comment } }];
    }
    for (const [field, attribute] of [["comment", "body"], ["worklog", "comment"]]) {
      const entries = update[field];
      if (!Array.isArray(entries)) continue;
      update[field] = entries.map(entry => typeof entry?.add?.[attribute] === "string"
        ? { ...entry, add: { ...entry.add, [attribute]: document(entry.add[attribute], cloud) } } : entry);
    }
    if (cloud && "description" in fields) {
      const current = await client.request(issue(key), { query: { fields: "description" } });
      retainMedia(fields.description, current.fields?.description);
    }
    await client.request(path, { method: "POST", body: {
      transition: { id: selected }, fields, update: Object.keys(update).length ? update : undefined,
    } });
  }

  function addWorklog(key: string, timeSpent: string, start?: string, message?: string,
    remaining?: string, original?: string) {
    return client.request(issue(key) + "/worklog", {
      method: "POST", query: { adjustEstimate: remaining ? "new" : undefined, newEstimate: remaining },
      body: { timeSpent, started: start, comment: message ? document(message, cloud) : undefined, originalEstimate: original },
    });
  }

  async function search(args: z.output<z.ZodObject<typeof searchInput>>) {
    const { limit, start_at, page_token, expand } = args;
    if (cloud && start_at) throw new Error("Use page_token to fetch subsequent Jira Cloud pages.");
    if (!cloud && page_token) throw new Error("Use start_at to fetch subsequent Jira Data Center pages.");
    let jql = args.jql;
    if (args.projects_filter) {
      const keys = z.array(projectKey).min(1).parse(list(args.projects_filter));
      jql = withScope(jql, `project in (${keys.map(queryLiteral).join(", ")})`);
    }
    jql = scope.and(jql);
    const body = {
      jql, fields: list(await resolveFields(args.fields)), maxResults: limit,
      ...(cloud ? { nextPageToken: page_token, expand } : { startAt: start_at, expand: expand && list(expand) }),
    };
    const page = await client.request(`${prefix}/${cloud ? "search/jql" : "search"}`, { method: "POST", body });
    return {
      total: page.total ?? -1, start_at: page.startAt ?? -1,
      max_results: page.maxResults ?? limit, issues: (page.issues ?? []).map((record: ObjectFields) => jiraIssue(record, service!.url, args.fields, args.use_display_names)),
      ...(page.nextPageToken ? { next_page_token: page.nextPageToken } : {}),
    };
  }

  async function projectList(includeArchived: boolean) {
    if (!cloud) {
      return client.request(`${prefix}/project`, { query: { includeArchived, expand: "description" } });
    }
    const entries: unknown[] = [];
    for (const status of includeArchived ? ["live", "archived"] : ["live"]) {
      let startAt = 0;
      while (true) {
        const page = await client.request(`${prefix}/project/search`, {
          query: { startAt, maxResults: 100, expand: "description", status },
        });
        entries.push(...page.values);
        startAt += page.values.length;
        if (page.isLast || !page.values.length || startAt >= page.total) break;
      }
    }
    return entries;
  }

  async function createMetadata(key: string, typeId?: string): Promise<ObjectFields[]> {
    const types = `${prefix}/issue/createmeta/${segment(key)}/issuetypes`;
    const path = typeId === undefined ? types : `${types}/${segment(typeId)}`;
    const result: ObjectFields[] = [];
    while (true) {
      const page = await client.request(path, { query: { startAt: result.length || undefined, maxResults: 50 } });
      const configured = Array.isArray(page.values) && page.values.length ? page.values
        : typeId === undefined ? (page.issueTypes?.length ? page.issueTypes : page.projects?.[0]?.issuetypes) : page.fields;
      const values = Array.isArray(configured) ? configured : configured && typeId !== undefined
        ? Object.entries(configured).flatMap(([fieldId, field]) =>
          field && typeof field === "object" ? [{ fieldId, ...field }] : []) : [];
      if (!Array.isArray(values)) throw new Error("Unexpected Jira create metadata format");
      result.push(...values);
      if (!values.length || page.isLast || typeof page.total !== "number" || result.length >= page.total) return result;
    }
  }

  const tools: Tool[] = [
    ...jiraMediaTools(client, cloud),
    ...jiraAgileTools(client, cloud),
    ...jiraDevTools(client, cloud),
    ...jiraExtraTools(client, cloud, createMetadata, document, env),
    ...jiraFormTools(env.JIRA_FORMS_CLOUD_ID || env.ATLASSIAN_OAUTH_CLOUD_ID, cloud, service.requestAuthorization, client, service.dispatcher),
    ...serviceDeskTools(client, cloud),
    register("search", "Search Jira with JQL and return one results page.", searchInput, search),
    register("get_project_issues", "List issues in a Jira project.", {
      project_key: projectKey, limit: maxResults.default(10), start_at: offset.default(0), page_token: nonempty.optional(),
    }, args => search({
      jql: `project = ${queryLiteral(args.project_key)}`, fields: essentialFields,
      limit: args.limit, start_at: args.start_at, page_token: args.page_token,
    })),
    register("get_issue", "Get a Jira issue and its requested fields.", {
      issue_key: issueKey, fields: z.string().default(essentialFields), expand: z.string().optional(),
      properties: z.string().optional(), update_history: z.boolean().default(true),
      comment_limit: z.number().int().min(0).max(100).default(10),
      include: z.string().optional(), epic_summary_children: z.boolean().default(false),
      max_epic_children: z.number().int().positive().default(100), use_display_names: z.boolean().default(false),
    }, async args => {
      const sections = new Set(list(args.include ?? ""));
      if (sections.has("all")) for (const name of ["comments", "changelog", "remote_links", "transitions", "watchers", "worklogs", "epic_summary"]) sections.add(name);
      const fields = [...new Set([...list(args.fields), ...(sections.has("comments") ? ["comment"] : []),
        ...(sections.has("epic_summary") ? ["issuetype"] : [])])].join(",");
      const expand = [...new Set([...list(args.expand ?? ""), ...(sections.has("changelog") ? ["changelog"] : []),
        ...(args.use_display_names ? ["names"] : [])])].join(",") || undefined;
      const { record, result } = await loadIssue(args.issue_key, fields, { expand,
        properties: args.properties, updateHistory: args.update_history, commentLimit: args.comment_limit,
        displayNames: args.use_display_names });
      if (sections.has("comments")) result.comments ??= [];
      if (sections.has("changelog")) result.changelogs ??= [];
      for (const [key, path, prop, fallback] of [
        ["remote_links", "remotelink", undefined, []], ["transitions", "transitions", "transitions", []],
        ["watchers", "watchers", undefined, {}], ["worklogs", "worklog", "worklogs", []],
      ] as const) {
        if (!sections.has(key)) continue;
        const data = await client.request(issue(args.issue_key) + "/" + path).catch(() => null);
        result[key] = (prop ? data?.[prop] : data) ?? fallback;
      }
      if (sections.has("epic_summary")) {
        if (!/^epic$/i.test(record.fields?.issuetype?.name ?? "")) result.epic_summary = { applicable: false, reason: "not_epic" };
        else {
          const jql = cloud ? `parent = ${queryLiteral(args.issue_key)}` : `"Epic Link" = ${queryLiteral(args.issue_key)}`;
          const page = await search({ jql, fields: "status,assignee,issuetype", limit: Math.min(args.max_epic_children, 100), start_at: 0 });
          const counts = (get: (child: ObjectFields) => string) => {
            const count = new Map<string, number>();
            for (const child of page.issues) count.set(get(child), (count.get(get(child)) ?? 0) + 1);
            return Object.fromEntries(count);
          };
          const done = page.issues.filter((child: { status?: { category?: string; name?: string } }) =>
            /^(done|closed|resolved)$/i.test(child.status?.category ?? child.status?.name ?? "")).length;
          result.epic_summary = { applicable: true, total_children: page.issues.length,
            by_status: counts(child => (child.status as {name?: string})?.name ?? "Unknown"),
            by_assignee: counts(child => (child.assignee as {display_name?: string})?.display_name ?? "Unassigned"),
            by_type: counts(child => (child.issue_type as {name?: string})?.name ?? "Unknown"),
            completion_percentage: page.issues.length ? 100 * done / page.issues.length : 0,
            ...(args.epic_summary_children ? { children: page.issues } : {}) };
        }
      }
      return result;
    }),
    register("get_all_projects", "List all accessible Jira projects.", {
      include_archived: z.boolean().default(false),
    }, async args => (await projectList(args.include_archived)).map(jiraProject)),
    register("search_projects", "Find projects by name or key prefix.", {
      query: nonempty, max_results: maxResults.default(20), current_project_ids: z.string().optional(),
    }, async args => {
      const excluded = list(args.current_project_ids ?? "");
      const data = await client.request(cloud ? `${prefix}/project/search` : `${prefix}/projects/picker`, {
        query: { query: args.query, maxResults: args.max_results, currentProjectIds: cloud ? undefined : excluded.join(",") || undefined },
      });
      return (cloud ? data.values : data.projects).filter((p: { id: string }) => !excluded.includes(String(p.id))).map(jiraProject);
    }),
    register("get_project_versions", "List versions for a project.", { project_key: projectKey },
      async args => (await client.request(`${project(args.project_key)}/versions`)).map(jiraVersion)),
    register("get_project_components", "List components for a project.", { project_key: projectKey },
      args => client.request(`${project(args.project_key)}/components`)),
    register("get_project_issue_types", "List issue types available when creating a project issue.",
      { project_key: projectKey }, async args => (await createMetadata(args.project_key)).map(jiraIssueType)),
    register("get_create_fields", "List the fields and allowed values for a project issue type.",
      { project_key: projectKey, issue_type_id: z.string().regex(/^\d+$/) },
      async args => (await createMetadata(args.project_key, args.issue_type_id)).map(jiraCreateField)),
    register("search_fields", "Find Jira fields by name or ID.", {
      keyword: z.string().default(""), limit: maxResults.default(10), refresh: z.boolean().default(false),
    }, async args => {
      const fields = await getFields(args.refresh);
      const keyword = args.keyword.toLowerCase();
      return fields.filter((f: { id: string; name: string }) =>
        f.id.toLowerCase().includes(keyword) || f.name.toLowerCase().includes(keyword)).slice(0, args.limit);
    }),
    register("get_transitions", "Get available issue transitions.", {
      issue_key: issueKey, expand_fields: z.boolean().default(false),
    }, async args => (await client.request(`${issue(args.issue_key)}/transitions`, {
      query: { expand: args.expand_fields ? "transitions.fields" : undefined },
    })).transitions),
    register("get_worklog", "Get issue worklogs including Jira pagination metadata.", {
      issue_key: issueKey, start_at: offset.default(0), limit: maxResults.default(50),
    }, args => client.request(`${issue(args.issue_key)}/worklog`, { query: { startAt: args.start_at, maxResults: args.limit } })),
    register("get_issue_watchers", "Get the watchers of an issue.", { issue_key: issueKey },
      args => client.request(`${issue(args.issue_key)}/watchers`)),
    register("search_assignable_users", "Search users assignable to this project or issue.", {
      query: nonempty, project_key: projectKey.optional(), issue_key: issueKey.optional(), limit: maxResults.default(20),
    }, args => client.request(`${prefix}/user/assignable/search`, { query: {
      [cloud ? "query" : "username"]: args.query, project: args.project_key, issueKey: args.issue_key, maxResults: args.limit,
    } })),
    register("get_user_profile", "Get a user's profile by Cloud account ID or Data Center username.", {
      user_identifier: nonempty, expand: z.string().optional(),
    }, async args => {
      const row = args.user_identifier.toLowerCase() === "me"
        ? await client.request(prefix + "/myself", { query: { expand: args.expand } })
        : await findUser(args.user_identifier);
      if (!row) throw new Error("Jira user was not found.");
      return { ...jiraUser(row), ...(row.groups ? { groups: row.groups } : {}), ...(row.applicationRoles ? { application_roles: row.applicationRoles } : {}) };
    }),
    register("get_link_types", "List Jira issue link types.", { name_filter: z.string().optional() }, async args => {
      const result = await client.request(`${prefix}/issueLinkType`);
      const filter = (args.name_filter ?? "").toLowerCase();
      return result.issueLinkTypes.filter((type: { name: string }) => type.name.toLowerCase().includes(filter));
    }),
    register("create_issue", "Create an issue using Jira field names. Text descriptions are plain text.", {
      project_key: projectKey, summary: nonempty, issue_type: nonempty, description: z.string().optional(),
      components: z.string().optional(), additional_fields: jsonFields,
      assignee: nonempty.optional().describe("Cloud account ID or Data Center login."),
    }, async args => {
      const fields = normalizedFields(asObject(args.additional_fields), cloud);
      commentPolicy.rejectCommentFields(fields);
      fields.project = { key: args.project_key };
      fields.summary = args.summary;
      fields.issuetype = { name: args.issue_type };
      if (args.description !== undefined) fields.description = document(args.description, cloud);
      if (args.components !== undefined) fields.components = list(args.components).map(name => ({ name }));
      if (args.assignee) {
        const user = await findUser(args.assignee);
        if (!user) throw new Error("Jira assignee was not found.");
        fields.assignee = assign(cloud ? user.accountId : user.name);
      }
      const created = await client.request(`${prefix}/issue`, { method: "POST", body: { fields } });
      const saved = await loadIssue(created.key, "*all").catch(() => ({ result: jiraIssue({ ...created, fields }, service.url) }));
      return { message: "Issue created successfully", issue: saved.result };
    }, true),
    register("update_issue", "Update Jira issue fields.", {
      issue_key: issueKey, fields: jsonFields, additional_fields: jsonFields, components: z.string().optional(),
      attachments: z.string().optional(), attachments_base64: z.string().optional(),
      transition: z.string().optional(), comment: z.string().optional(), comment_visibility: jsonFields,
      worklog: z.string().optional(), worklog_started: z.string().optional(), return_fields: z.string().default("*all"),
    }, async args => {
      const fields = normalizedFields({ ...asObject(args.additional_fields), ...asObject(args.fields) }, cloud);
      if (args.components !== undefined) fields.components = list(args.components).map(name => ({ name }));
      commentPolicy.rejectCommentFields(fields);
      if (cloud && "description" in fields) {
        const current = await client.request(issue(args.issue_key), { query: { fields: "description" } });
        retainMedia(fields.description, current.fields?.description);
      }
      const operations_performed: string[] = [];
      const operations_failed: string[] = [];
      const attachments = args.attachments?.trim().startsWith("[")
        ? z.array(nonempty).parse(JSON.parse(args.attachments)) : list(args.attachments ?? "");
      const inline = args.attachments_base64 ? z.array(z.object({
        filename: nonempty, content_base64: nonempty,
      })).parse(JSON.parse(args.attachments_base64)) : [];
      const noteVisibility = args.comment_visibility === undefined ? undefined : asObject(args.comment_visibility);
      async function operation(label: string, action: () => Promise<unknown>) {
        try {
          await action();
          operations_performed.push(label);
        } catch (error) {
          operations_failed.push(label + ": " + (error instanceof Error ? error.message : "failed"));
        }
      }
      const key = args.issue_key;
      if (Object.keys(fields).length) await operation("fields_updated", () => client.request(issue(key), { method: "PUT", body: { fields } }));
      const attachmentResults: ObjectFields[] = [];
      const attach = async (filename: string, read: () => Promise<Buffer>) => {
        try {
          const data = await client.request(issue(key) + "/attachments", { method: "POST", form: attachmentForm(filename, await read()) });
          attachmentResults.push({ filename, success: true, attachments: data });
          if (!operations_performed.includes("attachments_added")) operations_performed.push("attachments_added");
        } catch (error) {
          attachmentResults.push({ filename, success: false });
          operations_failed.push("attachment: " + (error instanceof Error ? error.message : "failed"));
        }
      };
      for (const path of attachments) await attach(basename(path), () => readConfinedFile(path, env));
      for (const file of inline) await attach(file.filename, async () => decodeFile(file.content_base64));
      if (args.transition) await operation("transitioned", () => applyTransition(key, args.transition!, {}));
      if (args.comment) await operation("comment_added", () => addIssueComment(key, args.comment!, noteVisibility));
      if (args.worklog) await operation("worklog_added", () => addWorklog(key, args.worklog!, args.worklog_started));
      let result;
      try { result = (await loadIssue(key, args.return_fields)).result; }
      catch { result = { key }; operations_failed.push("refetch: could not retrieve the Jira issue"); }
      if (attachmentResults.length) result.attachment_results = attachmentResults;
      const message = operations_failed.length ? (operations_performed.length ? "Issue update completed with errors" : "Issue update failed")
        : operations_performed.length ? "Issue updated successfully" : "No issue updates were requested";
      return { message, issue: result, operations_performed, operations_failed };
    }, true),
    register("delete_issue", "Permanently delete a Jira issue.", { issue_key: issueKey }, async args => {
      await client.request(issue(args.issue_key), { method: "DELETE" });
      return { message: "Issue deleted successfully", key: args.issue_key };
    }, true),
    register("assign_issue", "Assign or unassign a Jira issue.", {
      issue_key: issueKey, assignee: z.string().nullish().describe("Cloud account ID or Data Center login. Pass null to unassign."),
    }, async args => {
      const user = args.assignee ? await findUser(args.assignee) : undefined;
      if (args.assignee && !user) throw new Error("Jira assignee was not found.");
      await client.request(`${issue(args.issue_key)}/assignee`, { method: "PUT", body: assign(user ? (cloud ? user.accountId : user.name) : null) });
      return { message: "Issue assignee updated", key: args.issue_key };
    }, true),
    register("transition_issue", "Transition an issue by available transition ID or exact name.", {
      issue_key: issueKey, transition_id: nonempty, fields: jsonFields, comment: z.string().optional(), update_data: jsonFields,
    }, async args => {
      const fields = normalizedFields(asObject(args.fields), cloud);
      await applyTransition(args.issue_key, args.transition_id, fields, args.comment, asObject(args.update_data));
      const result = await loadIssue(args.issue_key, "*all").catch(() => null);
      return { message: "Issue transitioned successfully", issue: result?.result ?? { key: args.issue_key } };
    }, true),
    register("add_comment", "Add a plain-text Jira comment, or a JSM request comment with explicit visibility.", {
      issue_key: issueKey, body: nonempty, visibility: jsonFields, public: z.boolean().optional(),
    }, async args => {
      const comment = await addIssueComment(args.issue_key, args.body,
        args.visibility === undefined ? undefined : asObject(args.visibility), args.public);
      return comment?.id ? jiraComment(comment) : comment;
    }, true),
    register("add_worklog", "Record time spent on an issue.", {
      issue_key: issueKey, time_spent: nonempty, comment: z.string().optional(), started: z.string().optional(),
      remaining_estimate: z.string().optional(), original_estimate: z.string().optional(),
    }, args => addWorklog(args.issue_key, args.time_spent, args.started, args.comment,
      args.remaining_estimate, args.original_estimate), true),
    register("add_watcher", "Add a watcher using their Cloud account ID or Data Center username.", {
      issue_key: issueKey, user_identifier: nonempty,
    }, async args => {
      await client.request(`${issue(args.issue_key)}/watchers`, { method: "POST", body: args.user_identifier });
      return { message: "Watcher added", key: args.issue_key };
    }, true),
    register("remove_watcher", "Remove a Jira issue watcher.", {
      issue_key: issueKey, account_id: nonempty.optional(), username: nonempty.optional(),
    }, async args => {
      const user = cloud ? args.account_id : args.username;
      if (!user) throw new Error(cloud ? "Provide a Cloud account_id." : "Provide a Data Center username.");
      await client.request(`${issue(args.issue_key)}/watchers`, {
        method: "DELETE", query: { [cloud ? "accountId" : "username"]: user },
      });
      return { message: "Watcher removed", key: args.issue_key };
    }, true),
    register("create_issue_link", "Link two Jira issues.", {
      link_type: nonempty, inward_issue_key: issueKey, outward_issue_key: issueKey,
      comment: nonempty.optional(), comment_visibility: jsonFields,
    }, async args => {
      if (!args.comment && args.comment_visibility !== undefined) throw new Error("comment_visibility requires comment");
      const [inward, outward] = args.comment ? await Promise.all([
        commentPolicy.add(args.inward_issue_key, undefined), commentPolicy.add(args.outward_issue_key, undefined),
      ]) : [args.inward_issue_key, args.outward_issue_key];
      await client.request(`${prefix}/issueLink`, { method: "POST", body: {
        type: { name: args.link_type }, inwardIssue: { key: inward }, outwardIssue: { key: outward },
        comment: args.comment ? {
          body: document(args.comment, cloud),
          visibility: args.comment_visibility === undefined ? undefined : asObject(args.comment_visibility),
        } : undefined,
      } });
      return { message: "Issue link created" };
    }, true),
    register("create_remote_issue_link", "Link a Jira issue to an external resource.", {
      issue_key: issueKey, url: z.string().url(), title: nonempty, summary: z.string().optional(),
      relationship: z.string().optional(), icon_url: z.string().url().optional(),
    }, args => client.request(`${issue(args.issue_key)}/remotelink`, {
      method: "POST", body: {
        relationship: args.relationship, object: {
          url: args.url, title: args.title, summary: args.summary, icon: args.icon_url ? { url16x16: args.icon_url } : undefined,
        },
      },
    }), true),
    register("remove_issue_link", "Delete an issue link by ID.", {
      link_id: z.string().regex(/^\d+$/),
    }, async args => {
      await client.request(`${prefix}/issueLink/${segment(args.link_id)}`, { method: "DELETE" });
      return { message: "Issue link removed" };
    }, true),
    register("edit_comment", "Edit a Jira issue comment.", {
      issue_key: issueKey, comment_id: z.string().regex(/^\d+$/), body: nonempty, visibility: jsonFields,
    }, async args => {
      const { path, currentBody } = await commentPolicy.edit(args.issue_key, args.comment_id, cloud);
      const body = document(args.body, cloud);
      if (cloud) retainMedia(body, currentBody);
      return client.request(path, { method: "PUT", body: {
        body, ...(args.visibility === undefined ? {} : { visibility: asObject(args.visibility) }),
      } });
    }, true),
  ];
  return tools.map(tool => scope.enforce(tool));
}
