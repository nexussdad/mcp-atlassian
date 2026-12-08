import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { Api, ApiError, segment, type Tool } from "./core.js";
import { register } from "./jira-tool.js";
import { jiraReportTools } from "./jira-reports.js";
import { jiraIssue } from "./jira-models.js";

type Row = Record<string, any>;
type Metadata = (projectKey: string, typeId?: string) => Promise<Row[]>;
const text = z.string().min(1);
const issueKey = z.string().regex(/^[A-Za-z][A-Za-z0-9_]*-\d+$/);
const projectKey = z.string().regex(/^[A-Za-z][A-Za-z0-9_]*$/);
const id = z.string().regex(/^\d+$/);
const batchIssue = z.object({
  project_key: projectKey, summary: text, issue_type: text, description: z.string().optional(),
  components: z.array(text).optional(), assignee: text.optional(),
}).catchall(z.unknown());

interface Option { id: string; value: string; disabled?: boolean; child_options?: Option[] }

function toOption(row: Row): Option {
  const result: Option = {id: String(row.id), value: row.value ?? row.name ?? ""};
  if (row.disabled) result.disabled = true;
  if (row.cascadingOptions?.length) result.child_options = row.cascadingOptions.map(toOption);
  return result;
}

function groupOptions(rows: Row[]): Option[] {
  const options = new Map(rows.map(row => [String(row.id), toOption(row)]));
  const roots: Option[] = [];
  for (const row of rows) {
    const item = options.get(String(row.id))!;
    if (row.optionId === undefined) roots.push(item);
    else {
      const parent = options.get(String(row.optionId));
      if (parent) (parent.child_options ??= []).push(item);
    }
  }
  return roots;
}

async function pageValues(client: Api, path: string): Promise<Row[]> {
  const values: Row[] = [];
  for (;;) {
    const page = await client.request(path, {query: {startAt: values.length, maxResults: 100}});
    if (!Array.isArray(page.values)) throw new Error("Unexpected Atlassian pagination response.");
    values.push(...page.values);
    if (!page.values.length || page.isLast || values.length >= page.total) return values;
  }
}

export function jiraExtraTools(client: Api, cloud: boolean, metadata: Metadata,
    document: (text: string, cloud: boolean) => unknown, env: NodeJS.ProcessEnv,
    fieldDefinitions: () => Promise<Row[]>, readIssue: (key: string, mode: "essential" | "raw") => Promise<Row>): Tool[] {
  const rest = `rest/api/${cloud ? "3" : "2"}`;
  const issue = (key: string) => `${rest}/issue/${segment(key)}`;

  async function fieldOptions(field: string, contextId?: string, project?: string, typeName?: string): Promise<Row[]> {
    if (cloud) {
      const path = `${rest}/field/${segment(field)}/context`;
      let context = contextId;
      if (!context) {
        const contexts = await pageValues(client, path);
        context = (contexts.find(ctx => ctx.isGlobalContext) ?? contexts[0])?.id;
      }
      return context ? pageValues(client, `${path}/${segment(context)}/option`) : [];
    }
    if (!project || !typeName) throw new Error("Data Center needs project_key and issue_type.");
    const types = await metadata(project);
    const type = types.find(row => row.name.toLowerCase() === typeName.toLowerCase());
    if (!type) throw new Error("Issue type not found in project metadata.");
    const fields = await metadata(project, type.id);
    return fields.find(row => (row.fieldId ?? row.key) === field)?.allowedValues ?? [];
  }

  const result = [
    ...jiraReportTools(client, cloud, env),
    register("get_project_fields", "List the create fields for a project and which issue types use each one.", {
      project_key: projectKey,
    }, async args => {
      const merged = new Map<string, Row>();
      for (const type of await metadata(args.project_key)) {
        for (const field of await metadata(args.project_key, type.id)) {
          const key = field.fieldId ?? field.key;
          if (!key) continue;
          const entry = merged.get(key) ?? {
            field_id: key, name: field.name, schema_type: field.schema?.type ?? "",
            custom: Boolean(field.schema?.custom), required: false, issue_types: [],
          };
          entry.required ||= Boolean(field.required);
          if (!entry.issue_types.includes(type.name)) entry.issue_types.push(type.name);
          merged.set(key, entry);
        }
      }
      return [...merged.values()];
    }),
    register("get_field_options", "Find allowed custom field options, including cascading choices.", {
      field_id: z.string().regex(/^customfield_\d+$/), context_id: id.optional(),
      project_key: projectKey.optional(), issue_type: text.optional(), contains: z.string().optional(),
      return_limit: z.number().int().positive().optional(), values_only: z.boolean().default(false),
    }, async args => {
      const rows = await fieldOptions(args.field_id, args.context_id, args.project_key, args.issue_type);
      const match = args.contains?.toLowerCase() ?? "";
      const options = groupOptions(rows).filter(opt => opt.value.toLowerCase().includes(match)
        || opt.child_options?.some(child => child.value.toLowerCase().includes(match))).slice(0, args.return_limit);
      return args.values_only ? options.map(opt => opt.child_options?.length
        ? {value: opt.value, children: opt.child_options.map(child => child.value)} : opt.value) : options;
    }),
    register("batch_create_issues", "Create up to 50 Jira issues, or validate the input locally without creating them.", {
      issues: text.describe("JSON array with project_key, summary, issue_type and optional description, components and assignee. Assignee is a Cloud account ID or Data Center login."),
      validate_only: z.boolean().default(false),
    }, async args => {
      const entries = z.array(batchIssue).max(50).parse(JSON.parse(args.issues));
      const issueUpdates = entries.map(({ project_key, summary, issue_type, description, components, assignee, ...extra }) => {
        if (["comment", "project", "issuelinks"].some(field => Object.hasOwn(extra, field))) {
          throw new Error("Use a dedicated Jira tool for comments, project moves and issue links.");
        }
        return { fields: { ...extra, project: { key: project_key }, summary, issuetype: { name: issue_type },
          description: description ? document(description, cloud) : undefined,
          components: components?.length ? components.map(name => ({ name: name.trim() })) : undefined,
          assignee: assignee ? { [cloud ? "accountId" : "name"]: assignee } : undefined,
          ...(typeof extra.parent === "string" ? { parent: { key: extra.parent } } : {}) } };
      });
      const message = args.validate_only ? "Issues validated successfully" : "Issues created successfully";
      if (args.validate_only || !entries.length) return { message, issues: [] };
      const created = await client.request(`${rest}/issue/bulk`, { method: "POST", body: { issueUpdates } });
      const issues: Row[] = [];
      for (const row of created.issues ?? []) {
        if (!row.key) continue;
        const issue = await readIssue(row.key, "raw").catch(() => undefined);
        if (issue) issues.push(issue);
      }
      return { message, issues };
    }, true),
    register("link_to_epic", "Link an existing issue to its parent epic.", {
      issue_key: issueKey, epic_key: issueKey,
    }, async args => {
      await client.request(issue(args.issue_key), { query: { updateHistory: true } });
      const epic = await client.request(issue(args.epic_key), { query: { updateHistory: true } });
      if (!/^epic$/i.test(epic.fields?.issuetype?.name ?? "")) throw new Error(`${args.epic_key} is not an Epic`);
      const update = (fields: Row) => client.request(issue(args.issue_key), { method: "PUT", body: { fields } });
      try {
        await update({ parent: { key: args.epic_key } });
      } catch (error) {
        if (!(error instanceof ApiError) || ![400, 422].includes(error.status)) throw error;
        const fields = await fieldDefinitions().catch(() => []);
        const link = fields.find(field => /^customfield_\d+$/.test(field.id) &&
          (field.schema?.custom === "com.pyxis.greenhopper.jira:gh-epic-link" || /^epic\s+link$/i.test(field.name)));
        if (link) await update({ [link.id]: args.epic_key });
        else if (!cloud) await client.request(`rest/agile/1.0/epic/${segment(args.epic_key)}/issue`, {
          method: "POST", body: { issues: [args.issue_key] },
        });
        else throw error;
      }
      return { message: `Issue ${args.issue_key} has been linked to epic ${args.epic_key}.`, issue: await readIssue(args.issue_key, "essential") };
    }, true),
  ];
  if (cloud) {
    result.push(register("move_issue", "Move one Jira Cloud issue to another project, preserving its issue type.", {
      issue_key: issueKey, target_project_key: projectKey,
    }, async args => {
      const source = await client.request(issue(args.issue_key), {query: {fields: "issuetype,project"}});
      if (source.fields.project?.key?.toUpperCase() === args.target_project_key.toUpperCase()) return {issue: source};
      const sourceType = source.fields.issuetype;
      const targets = await metadata(args.target_project_key);
      const type = targets.find(type => type.id === sourceType.id) ?? targets.find(type =>
        type.name.toLowerCase() === sourceType.name.toLowerCase() && Boolean(type.subtask) === Boolean(sourceType.subtask));
      if (!type) throw new Error("Target project does not support the issue type.");
      const task = await client.request(`${rest}/bulk/issues/move`, {method: "POST", body: {
        sendBulkNotification: false, targetToSourcesMapping: {[`${args.target_project_key},${type.id}`]: {
          inferClassificationDefaults: true, inferFieldDefaults: true, inferStatusDefaults: true,
          inferSubtaskTypeDefault: true, issueIdsOrKeys: [args.issue_key],
        }},
      }});
      if (!task.taskId) throw new Error("Jira did not return a bulk move task ID. Check Jira before retrying.");
      const queue = `${rest}/bulk/queue/${segment(task.taskId)}`;
      for (let poll = 0; poll < 15; poll++) {
        if (poll) await sleep(2000);
        const status = await client.request(queue);
        if (status.status === "COMPLETE") {
          if (status.invalidOrInaccessibleIssueCount > 0) throw new Error(`Issue move failed. Check task ${task.taskId}.`);
          const moved = await client.request(issue(String(source.id)), {query: {fields: "summary,issuetype,project"}});
          if (moved.fields?.project?.key?.toUpperCase() !== args.target_project_key.toUpperCase()) {
            throw new Error(`Move task ${task.taskId} completed but the target project could not be confirmed.`);
          }
          const normalized = jiraIssue(moved, env.JIRA_URL!, "*all", false, false);
          delete normalized.browse_url;
          return { message: `Issue moved successfully from ${args.issue_key} to project ${args.target_project_key}`, issue: normalized };
        }
        if (["FAILED", "CANCELLED", "CANCEL_REQUESTED", "DEAD"].includes(status.status)) {
          throw new Error(`Move task ${task.taskId}: ${status.status}.`);
        }
      }
      throw new Error(`Move task timed out after 30 seconds (task ID: ${task.taskId})`);
    }, true));
  }
  return result;
}
