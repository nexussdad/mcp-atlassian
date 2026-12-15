import { jiraDocument as document } from "./jira-documents.js";
import { displayFieldNames, jiraCreateField, jiraDateTime, jiraIssue, jiraIssueType, jiraLinkType, jiraProject, jiraTransition, jiraUser, jiraVersion, jiraWorklog, type Row } from "./jira-models.js";
import { jiraMarkdown } from "./jira-documents.js";
import { attachmentForm, decodeFile, readConfinedFile } from "./media.js";
import { basename } from "node:path";
import { JiraScope } from "./jira-scope.js";
import { productService } from "./auth.js";
import { jiraMediaTools } from "./media.js";
import { z } from "zod";
import { Api, ApiError, segment, type Tool } from "./core.js";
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

function worklogSeconds(time: string): number {
  if (/^\s*[+-]?\d+\s*s$/.test(time)) return Number(time.slice(0, -1));
  const units: Record<string, number> = { w: 604_800, d: 86_400, h: 3600, m: 60 };
  const seconds = [...time.matchAll(/(\d+)([wdhm])/g)].reduce((total, [, value, unit]) => total + Number(value) * units[unit], 0);
  if (seconds) return seconds;
  const value = Number(time);
  return time.trim() && Number.isFinite(value) ? Math.trunc(value) : 60;
}

function fieldSimilarity(keyword: string, candidate: string) {
  const target = candidate.toLowerCase().slice(0, 256);
  const [short, long] = keyword.length <= target.length ? [keyword, target] : [target, keyword];
  if (!short.length) return 0;
  if (long.includes(short)) return 100;
  const alignment = new Uint16Array(short.length + 1);
  let best = 0;
  for (const character of long) {
    let previous = 0;
    for (let i = 1; i <= short.length; i++) {
      const current = alignment[i];
      alignment[i] = character === short[i - 1] ? previous + 1 : 0;
      best = Math.max(best, alignment[i]);
      previous = current;
    }
  }
  return 100 * best / short.length;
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
  const scope = new JiraScope(client, prefix, new URL(service.url).origin, env.JIRA_PROJECTS_FILTER, getFields);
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
    const names = list(value).map(field => field.replace(/^cf_(\d+)$/, "customfield_$1"));
    const known = new Set([...list(essentialFields), "*all", "*navigable", "attachment", "comment", "components", "duedate", "environment",
      "fixVersions", "issuelinks", "parent", "project", "resolution", "resolutiondate", "security", "subtasks", "timetracking", "worklog"]);
    if (!names.some(field => !known.has(field) && !/^customfield_\d+$/.test(field))) return names.join(",");
    const rows = await getFields().catch(() => []);
    return names.map(field => rows.find(item => item.name?.toLowerCase() === field.toLowerCase())?.id ?? field).join(",");
  }

  async function issueModel(record: Row, fields: string, displayNames?: boolean, cleanText = true) {
    if (Object.keys(record.fields ?? {}).some(key => key.startsWith("customfield_") && !record.names?.[key])) {
      const definitions = await getFields().catch(() => []);
      record.names = { ...Object.fromEntries((definitions ?? []).map(item => [item.id, item.name])), ...record.names };
    }
    return jiraIssue(record, service!.url, fields, displayNames, cleanText);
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
    const resolved = await resolveFields(fields);
    const requested = scope.enabled && !["*all", "project"].some(field => list(resolved).includes(field)) ? resolved + ",project" : resolved;
    const record = await client.request(issue(key), { query: {
      fields: requested, expand: options.expand, properties: options.properties, updateHistory: options.updateHistory,
    } });
    scope.verifyProject(record.fields?.project?.key);
    const wantsComments = fields === "*all" || list(fields).includes("comment");
    if (wantsComments && options.commentLimit && !record.fields?.comment?.comments) {
      const response = await client.request(issue(key) + "/comment", { query: { maxResults: options.commentLimit } });
      record.fields = { ...record.fields, comment: response };
    }
    if (record.fields?.comment?.comments) {
      record.fields.comment.comments = record.fields.comment.comments.slice(0, options.commentLimit ?? 10);
    }
    return { record, result: await issueModel(record, fields, options.displayNames) };
  }

  async function addIssueComment(key: string, body: string, visibility?: ObjectFields, publicComment?: boolean) {
    key = await commentPolicy.add(key, publicComment);
    if (publicComment !== undefined) {
      if (visibility !== undefined) throw new Error("Use public for JSM or visibility for Jira issue comments.");
      const request = "rest/servicedeskapi/request/" + segment(key);
      if (publicComment === false) {
        try { await client.request(request, { experimentalApi: true }); }
        catch (error) {
          if (!(error instanceof ApiError && error.status === 404)) throw error;
          return client.request(issue(key) + "/comment", { method: "POST", body: {
            body: document(body, cloud), properties: [{ key: "sd.public.comment", value: { internal: true } }],
          } });
        }
      }
      return client.request(request + "/comment", {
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
    const transitions = await getTransitions(key);
    const match = transitions.find((t: Row) => String(t.id) === value) ?? transitions.find((t: Row) => t.name?.toLowerCase() === value.toLowerCase());
    if (!match) throw new Error(`Transition '${id}' not found. Available options: ${transitions.map((t: Row) => `${t.name} (${t.id})`).join(", ") || "none"}`);
    const selected = String(match.id);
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
      transition: { id: selected }, fields: Object.keys(fields).length ? fields : undefined,
      update: Object.keys(update).length ? update : undefined,
    } });
  }

  async function addWorklog(key: string, timeSpent: string, start?: string, message?: string,
    remaining?: string, original?: string) {
    const updated = original ? await client.request(issue(key), { method: "PUT", query: { notifyUsers: true }, body: {
      update: { timetracking: { originalEstimate: original } },
    } }).then(() => true, () => false) : false;
    const data = await client.request(issue(key) + "/worklog", {
      method: "POST", query: { adjustEstimate: remaining ? "new" : undefined, newEstimate: remaining },
      body: { timeSpentSeconds: worklogSeconds(timeSpent), started: start || undefined, comment: message ? document(message, cloud) : undefined },
    });
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("Unexpected response from Jira worklog API.");
    return { ...jiraWorklog(data), original_estimate_updated: updated, remaining_estimate_updated: Boolean(remaining) };
  }

  async function getWorklogs(key: string) {
    const worklogs: ReturnType<typeof jiraWorklog>[] = [];
    for (let page = 0; page < 50; page++) {
      const data = await client.request(issue(key) + "/worklog", {
        query: { maxResults: 100, startAt: worklogs.length },
      });
      if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("Unexpected response from Jira worklog API.");
      const entries = (data.worklogs ?? []) as Parameters<typeof jiraWorklog>[0][];
      worklogs.push(...entries.map(jiraWorklog));
      if (!entries.length || worklogs.length >= (data.total ?? 0)) return { worklogs };
    }
    return { worklogs, truncated: true, hint: "Worklogs truncated at the worklog read limit; the issue has more worklogs." };
  }

  async function getTransitions(key: string, expandFields = false) {
    const data = await client.request(issue(key) + "/transitions", { query: { expand: expandFields ? "transitions.fields" : undefined } });
    if (!Array.isArray(data?.transitions)) return [];
    return data.transitions.filter((row: unknown) => row && typeof row === "object" && !Array.isArray(row))
      .map((row: Row) => jiraTransition(row, expandFields));
  }

  async function getWatchers(key: string) {
    const data = await client.request(issue(key) + "/watchers");
    const watchers = Array.isArray(data?.watchers) ? data.watchers.map(jiraUser) : [];
    return { issue_key: key, watcher_count: data?.watchCount ?? watchers.length, is_watching: data?.isWatching ?? false, watchers };
  }

  async function search(args: z.output<z.ZodObject<typeof searchInput>>) {
    const { start_at, page_token, expand } = args;
    const cap = Number(env.ATLASSIAN_MAX_PAGINATION_LIMIT);
    const limit = Number.isInteger(cap) && cap > 0 ? Math.min(args.limit, cap) : args.limit;
    let jql = args.jql;
    if (args.projects_filter) {
      const keys = z.array(projectKey).min(1).parse(list(args.projects_filter));
      jql = withScope(jql, `project in (${keys.map(queryLiteral).join(", ")})`);
    }
    jql = scope.and(jql);
    const fields = list(await resolveFields(args.fields));
    let page;
    if (cloud) {
      const issues: Row[] = [];
      const names: Row = Object.create(null);
      const seen = new Set<string>();
      let next = page_token;
      while (issues.length < limit) {
        const result = await client.request(`${prefix}/search/jql`, { method: "POST", body: {
          jql, fields: fields.length ? fields : ["id", "key"], maxResults: Math.min(100, limit - issues.length), nextPageToken: next, expand,
        } });
        const batch = result.issues ?? [];
        issues.push(...batch);
        Object.assign(names, result.names);
        next = result.nextPageToken;
        if (!next || seen.has(next) || !batch.length) break;
        seen.add(next);
      }
      page = { issues: issues.slice(0, limit), names, total: -1, startAt: 0, maxResults: limit, nextPageToken: next };
    } else {
      page = await client.request(`${prefix}/search`, { query: {
        jql, fields: fields.join(","), startAt: start_at, maxResults: Math.min(50, limit), expand,
      } });
    }
    return {
      total: page.total ?? -1, start_at: page.startAt ?? -1,
      max_results: page.maxResults ?? limit, issues: await Promise.all((page.issues ?? []).map((record: Row) => issueModel({ ...record,
        names: { ...page.names, ...record.names } }, args.fields, args.use_display_names, false))),
      ...(page.nextPageToken ? { next_page_token: page.nextPageToken } : {}),
    };
  }

  async function projectList(includeArchived: boolean) {
    if (!cloud) {
      return client.request(`${prefix}/project`, { query: { includeArchived: includeArchived || undefined, expand: "description" } });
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
    ...jiraAgileTools(client, cloud, (row, fields) => issueModel(row, fields, false, false)),
    ...jiraDevTools(client, cloud),
    ...jiraExtraTools(client, cloud, createMetadata, document, env, getFields,
      async (key, mode) => {
        if (mode === "essential") return (await loadIssue(key, essentialFields + ",comment", { updateHistory: true })).result;
        const record = await client.request(issue(key), { query: { updateHistory: true } });
        scope.verifyProject(record.fields?.project?.key);
        return issueModel(record, "*all", false, false);
      }),
    ...jiraFormTools(env.JIRA_FORMS_CLOUD_ID || env.ATLASSIAN_OAUTH_CLOUD_ID, service.requestAuthorization, service.dispatcher),
    ...serviceDeskTools(client, cloud, scope.enabled, service.url),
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
        displayNames: false });
      if (sections.has("comments")) result.comments ??= [];
      if (sections.has("changelog")) result.changelogs ??= [];
      if (sections.has("remote_links")) result.remote_links = await client.request(issue(args.issue_key) + "/remotelink").catch(() => []);
      if (sections.has("transitions")) result.transitions = await getTransitions(args.issue_key).catch(() => []);
      if (sections.has("watchers")) result.watchers = await getWatchers(args.issue_key).catch(() => ({}));
      if (sections.has("worklogs")) Object.assign(result, await getWorklogs(args.issue_key).catch(() => ({ worklogs: [] })));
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
      return args.use_display_names ? displayFieldNames(result, ["comments", "changelogs", "remote_links", "transitions", "watchers", "worklogs", "epic_summary", "hint", "truncated"]) : result;
    }),
    register("get_all_projects", "List all accessible Jira projects.", {
      include_archived: z.boolean().default(false),
    }, async args => {
      const rows = await projectList(args.include_archived).catch(() => []);
      return Array.isArray(rows) ? rows.map(jiraProject).map(project => ({ ...project, key: String(project.key).toUpperCase() })) : [];
    }),
    register("search_projects", "Find projects by name or key prefix.", {
      query: nonempty, max_results: maxResults.default(20), current_project_ids: z.string().optional(),
    }, async args => {
      const excluded = list(args.current_project_ids ?? "");
      const data = await client.request(cloud ? `${prefix}/project/search` : `${prefix}/projects/picker`, {
        query: { query: args.query, maxResults: args.max_results, currentProjectIds: cloud ? undefined : excluded.join(",") || undefined },
      }).catch(() => null);
      const rows: Row[] = (cloud ? data?.values : data?.projects) ?? [];
      return rows.filter(row => !cloud || !excluded.includes(String(row.id)))
        .map(row => ({ ...row, ...(row.key ? { key: String(row.key).toUpperCase() } : {}) }));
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
      const fields = await getFields(args.refresh).catch(() => []);
      const keyword = args.keyword.toLowerCase().slice(0, 256);
      if (!keyword) return fields.slice(0, args.limit);
      const score = (field: Row) => Math.max(0, ...[field.id, field.key, field.name, ...(field.clauseNames ?? [])]
        .filter(value => typeof value === "string").map(name => fieldSimilarity(keyword, name)));
      return fields.map(field => ({ field, score: score(field) })).sort((a, b) => b.score - a.score).slice(0, args.limit).map(entry => entry.field);
    }),
    register("get_transitions", "Get available issue transitions.", {
      issue_key: issueKey, expand_fields: z.boolean().default(false),
    }, args => getTransitions(args.issue_key, args.expand_fields)),
    register("get_worklog", "Get issue worklogs.", { issue_key: issueKey }, args => getWorklogs(args.issue_key)),
    register("get_issue_watchers", "Get the watchers of an issue.", { issue_key: issueKey },
      args => getWatchers(args.issue_key)),
    register("search_assignable_users", "Search users assignable to this project or issue.", {
      query: nonempty, project_key: projectKey.optional(), issue_key: issueKey.optional(), limit: z.number().int().min(1).max(1000).default(20),
    }, async args => {
      if (Boolean(args.project_key) === Boolean(args.issue_key)) return {
        success: false, error: "Exactly one of project_key or issue_key must be provided.", query: args.query,
      };
      try {
        const rows = await client.request(`${prefix}/user/assignable/search`, { query: {
          [cloud ? "query" : "username"]: args.query, maxResults: args.limit, startAt: 0, project: args.project_key, issueKey: args.issue_key,
        } });
        const users = Array.isArray(rows) ? rows.filter(row => row && typeof row === "object" && !Array.isArray(row)).map(jiraUser) : [];
        return { success: true, count: users.length, users };
      } catch (error) { return { success: false, error: String(error instanceof Error ? error.message : error), query: args.query }; }
    }),
    register("get_user_profile", "Get a user's profile by Cloud account ID or Data Center username.", {
      user_identifier: nonempty, expand: z.string().optional(),
    }, async args => {
      try {
        const row = args.user_identifier.toLowerCase() === "me"
          ? await client.request(prefix + "/myself", { query: { expand: args.expand } })
          : await findUser(args.user_identifier);
        if (!row) throw new Error(`User '${args.user_identifier}' not found`);
        return { success: true, user: { ...jiraUser(row), ...(row.groups ? { groups: row.groups } : {}),
          ...(row.applicationRoles ? { applicationRoles: row.applicationRoles } : {}) } };
      } catch (error) { return { success: false, error: String(error instanceof Error ? error.message : error), user_identifier: args.user_identifier }; }
    }),
    register("get_link_types", "List Jira issue link types.", { name_filter: z.string().optional() }, async args => {
      const result = await client.request(`${prefix}/issueLinkType`);
      const filter = (args.name_filter ?? "").toLowerCase();
      return (result.issueLinkTypes ?? []).filter((type: { name: string }) => type.name.toLowerCase().includes(filter)).map(jiraLinkType);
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
        if (!(cloud ? user?.accountId : user?.name)) throw new Error("Jira assignee was not found.");
        fields.assignee = assign(cloud ? user.accountId : user.name);
      }
      const created = await client.request(`${prefix}/issue`, { method: "POST", query: cloud ? undefined : { updateHistory: false }, body: { fields } });
      const record = await client.request(issue(created.key), { query: { updateHistory: true } }).catch(() => ({ ...created, fields }));
      const saved = await issueModel(record, "*all", false, false);
      delete saved.browse_url;
      return { message: "Issue created successfully", issue: saved };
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
          const id = (Array.isArray(data) ? data[0] : data)?.id;
          attachmentResults.push({ filename, success: true, ...(id != null ? { attachment_id: String(id) } : {}), attachments: data });
          if (!operations_performed.includes("attachments_uploaded")) operations_performed.push("attachments_uploaded");
        } catch (error) {
          attachmentResults.push({ filename, success: false });
          operations_failed.push("attachment: " + (error instanceof Error ? error.message : "failed"));
        }
      };
      for (const path of attachments) await attach(basename(path), () => readConfinedFile(path, env));
      for (const file of inline) await attach(file.filename, async () => decodeFile(file.content_base64));
      if (args.transition) await operation(`transitioned_to:${args.transition}`, () => applyTransition(key, args.transition!, {}));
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
      await client.request(issue(args.issue_key), { method: "DELETE", query: { deleteSubtasks: true } });
      return { message: `Issue ${args.issue_key} has been deleted successfully.` };
    }, true),
    register("assign_issue", "Assign or unassign a Jira issue.", {
      issue_key: issueKey, assignee: z.string().nullish().describe("Cloud account ID or Data Center login. Pass null to unassign."),
    }, async args => {
      let identifier: string | null = null;
      if (args.assignee) {
        const raw = args.assignee.trim();
        const user: Row | undefined = raw.startsWith("{") ? asObject(raw) : await findUser(raw).catch(() => undefined) ??
          (await client.request(`${prefix}/user/assignable/search`, { query: { [cloud ? "query" : "username"]: raw,
            issueKey: args.issue_key, startAt: 0, maxResults: 20 } })).find((entry: Row) =>
            [entry.displayName, entry.name, entry.emailAddress, entry.accountId].some(value => String(value).toLowerCase() === raw.toLowerCase()));
        identifier = cloud ? user?.accountId ?? user?.account_id : user?.name ?? user?.username ?? user?.key ?? user?.accountId ?? user?.account_id;
        if (!identifier) throw new Error("Jira assignee was not found.");
      }
      await client.request(`${issue(args.issue_key)}/assignee`, { method: "PUT", body: assign(identifier) });
      const assigned = await loadIssue(args.issue_key, essentialFields + ",comment", { updateHistory: true });
      return { message: `Issue ${args.issue_key} assigned successfully`, issue: assigned.result };
    }, true),
    register("transition_issue", "Transition an issue by available transition ID or exact name.", {
      issue_key: issueKey, transition_id: nonempty, fields: jsonFields, comment: z.string().optional(), update_data: jsonFields,
    }, async args => {
      const fields = normalizedFields(asObject(args.fields), cloud);
      await applyTransition(args.issue_key, args.transition_id, fields, args.comment, asObject(args.update_data));
      const result = await loadIssue(args.issue_key, essentialFields + ",comment", { updateHistory: true }).catch(() => null);
      return { message: `Issue ${args.issue_key} transitioned successfully`, issue: result?.result ?? null };
    }, true),
    register("add_comment", "Add a plain-text Jira comment, or a JSM request comment with explicit visibility.", {
      issue_key: issueKey, body: nonempty, visibility: jsonFields, public: z.boolean().optional(),
    }, async args => {
      const publicComment = args.public === false && args.visibility !== undefined ? undefined : args.public;
      const comment = await addIssueComment(args.issue_key, args.body,
        args.visibility === undefined ? undefined : asObject(args.visibility), publicComment);
      if (!comment || typeof comment !== "object" || Array.isArray(comment)) throw new Error("Unexpected response from the Jira comments endpoint.");
      const created = typeof comment.created === "object" ? comment.created?.iso8601 : comment.created;
      return { id: publicComment === undefined ? comment.id ?? null : String(comment.id ?? ""), body: jiraMarkdown(comment.body),
        created: publicComment !== undefined && !created ? "" : jiraDateTime(created), author: comment.author?.displayName ?? "Unknown",
        ...(publicComment !== undefined ? { public: comment.public ?? publicComment } : {}) };
    }, true),
    register("add_worklog", "Record time spent on an issue.", {
      issue_key: issueKey, time_spent: nonempty, comment: z.string().optional(), started: z.string().optional(),
      remaining_estimate: z.string().optional(), original_estimate: z.string().optional(),
    }, async args => ({ message: "Worklog added successfully", worklog: await addWorklog(args.issue_key, args.time_spent,
      args.started, args.comment, args.remaining_estimate, args.original_estimate) }), true),
    register("add_watcher", "Add a watcher using their Cloud account ID or Data Center username.", {
      issue_key: issueKey, user_identifier: nonempty,
    }, async args => {
      await client.request(`${issue(args.issue_key)}/watchers`, { method: "POST", body: args.user_identifier });
      return { success: true, message: `User '${args.user_identifier}' added as watcher to ${args.issue_key}`,
        issue_key: args.issue_key, user: args.user_identifier };
    }, true),
    register("remove_watcher", "Remove a Jira issue watcher.", {
      issue_key: issueKey, account_id: nonempty.optional(), username: nonempty.optional(),
    }, async args => {
      const user = args.account_id || args.username;
      if (!user) throw new Error("Either username or account_id must be provided");
      await client.request(`${issue(args.issue_key)}/watchers`, {
        method: "DELETE", query: cloud ? { accountId: args.account_id } : { username: args.username },
      });
      return { success: true, message: `User '${user}' removed from watching ${args.issue_key}`, issue_key: args.issue_key, user };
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
      return { success: true, message: `Link created between ${args.inward_issue_key} and ${args.outward_issue_key}`,
        link_type: args.link_type, inward_issue: args.inward_issue_key, outward_issue: args.outward_issue_key };
    }, true),
    register("create_remote_issue_link", "Link a Jira issue to an external resource.", {
      issue_key: issueKey, url: z.string().url(), title: nonempty, summary: z.string().optional(),
      relationship: z.string().optional(), icon_url: z.string().url().optional(),
    }, async args => {
      await client.request(`${issue(args.issue_key)}/remotelink`, {
        method: "POST", body: {
          relationship: args.relationship, object: {
            url: args.url, title: args.title, summary: args.summary, icon: args.icon_url ? { url16x16: args.icon_url } : undefined,
          },
        },
      });
      return { success: true, message: `Remote link created for issue ${args.issue_key}`, issue_key: args.issue_key,
        link_title: args.title, link_url: args.url, relationship: args.relationship ?? "" };
    }, true),
    register("remove_issue_link", "Delete an issue link by ID.", {
      link_id: z.string().regex(/^\d+$/),
    }, async args => {
      await client.request(`${prefix}/issueLink/${segment(args.link_id)}`, { method: "DELETE" });
      return { success: true, message: `Link with ID ${args.link_id} has been removed`, link_id: args.link_id };
    }, true),
    register("edit_comment", "Edit a Jira issue comment.", {
      issue_key: issueKey, comment_id: z.string().regex(/^\d+$/), body: nonempty, visibility: jsonFields,
    }, async args => {
      const { path, currentBody } = await commentPolicy.edit(args.issue_key, args.comment_id, cloud);
      const body = document(args.body, cloud);
      if (cloud) retainMedia(body, currentBody);
      const edited = await client.request(path, { method: "PUT", query: cloud ? undefined : { notifyUsers: true }, body: {
        body, ...(args.visibility === undefined ? {} : { visibility: asObject(args.visibility) }),
      } });
      if (!edited || typeof edited !== "object" || Array.isArray(edited)) throw new Error("Unexpected response from the Jira comments endpoint.");
      return { id: edited.id ?? null, body: jiraMarkdown(edited.body), updated: jiraDateTime(edited.updated), author: edited.author?.displayName ?? "Unknown" };
    }, true),
  ];
  return tools.map(tool => scope.enforce(tool));
}
