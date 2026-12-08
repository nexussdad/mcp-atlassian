import { Api, segment, MediaResult, type Tool } from "./core.js";
import { queryLiteral, withScope } from "./query-scope.js";
import { displayFieldNames } from "./jira-models.js";
import { restrictRenderedLinks } from "./jira-rendered.js";

type RecordData = Record<string, unknown>;
const record = (x: unknown): x is RecordData => Boolean(x && typeof x === "object" && !Array.isArray(x));
const csv = (x: unknown) => typeof x === "string" ? x.split(",").map(k => k.trim()).filter(Boolean) : [];
const issueRef = (value: unknown) => typeof value === "string" && /^(?:[a-z][a-z0-9_]*-\d+(?:-\d+)*|\d+)$/i.test(value);
const projectLists = new Set(["jira_get_all_projects", "jira_search_projects"]);
const issueLists = new Set(["jira_search", "jira_get_project_issues", "jira_get_board_issues", "jira_get_sprint_issues", "jira_get_queue_issues"]);
const fieldName = (value: unknown) => typeof value === "string" ? value.trim().toLowerCase().replace(/\s+/g, " ") : "";
const customType = "com.atlassian.jira.plugin.system.customfieldtypes:";
const plainTypes = new Set(["textfield", "textarea", "readonlyfield", "select", "multiselect", "radiobuttons", "multicheckboxes",
  "cascadingselect", "float", "datepicker", "datetime", "userpicker", "multiuserpicker", "grouppicker", "multigrouppicker",
  "labels", "url", "version", "multiversion", "project"]);
const referenceFields = new Set(["issuelinks", "link", "parent", "issueparentassociation", "issuekey", "key", "epic link", "parent link", "epic child"]);
type FieldKind = "plain" | "issue" | "drop";

function fieldsByKind(fields: unknown) {
  if (!Array.isArray(fields)) return null;
  const result = new Map<string, FieldKind>();
  for (const field of fields) {
    const custom = String(field?.schema?.custom ?? "");
    const kind = custom === "com.pyxis.greenhopper.jira:gh-sprint" ? "drop" :
      field?.schema?.type === "issuelinks" || ["com.pyxis.greenhopper.jira:gh-epic-link", "com.atlassian.jpo:jpo-custom-field-parent"].includes(custom) ? "issue" :
      custom.startsWith(customType) && plainTypes.has(custom.slice(customType.length)) ? "plain" : undefined;
    if (kind) for (const name of [fieldName(field.id), fieldName(field.name)]) if (name) result.set(name, kind);
  }
  return result;
}

function possibleIssueKeys(value: unknown): string[] {
  if (typeof value === "string") {
    const text = value.trim().replace(/^\[/, "");
    const keys = text.match(/\b[A-Z][A-Z0-9_]*-\d+(?:-\d+)*\b/gi) ?? [];
    return keys[0] && text.startsWith(keys[0]) ? keys : [];
  }
  if (Array.isArray(value)) return value.flatMap(possibleIssueKeys);
  return record(value) ? Object.values(value).flatMap(possibleIssueKeys) : [];
}

export class JiraScope {
  private readonly allowed: Set<string>;
  private readonly clause: string;
  constructor(private readonly api: Api, private readonly prefix: string, private readonly origin: string, raw: string | undefined,
    private readonly getFields: () => Promise<unknown>) {
    const keys = csv(raw).map(k => k.toUpperCase());
    if (keys.some(k => !/^[A-Z][A-Z0-9_]*$/.test(k))) throw new Error("Invalid JIRA_PROJECTS_FILTER project key.");
    this.allowed = new Set(keys);
    this.clause = "project IN (" + keys.map(queryLiteral).join(", ") + ")";
  }
  private permits(project: unknown) {
    return typeof project === "string" && this.allowed.has(project.toUpperCase());
  }
  private deny(): never { throw new Error("Jira project is outside JIRA_PROJECTS_FILTER or could not be verified."); }

  get enabled() { return this.allowed.size !== 0; }

  verifyProject(project: unknown) { if (this.enabled && !this.permits(project)) this.deny(); }

  and(query: string) {
    return this.allowed.size ? withScope(query, this.clause) : query;
  }

  enforce(tool: Tool): Tool {
    if (!this.allowed.size) return tool;
    return {
      ...tool,
      run: async input => {
        const checked = new Map<string, boolean>();
        let metadata: Promise<Map<string, FieldKind> | null> | undefined;
        const kinds = () => metadata ??= this.getFields().then(fieldsByKind).catch(() => null);
        const inProject = (key: string) => this.permits(key.split("-")[0]);
        const ensure = async (identifier: unknown): Promise<void> => {
          if (!await inScope(identifier)) this.deny();
        };
        const inScope = async (identifier: unknown): Promise<boolean> => {
          if (!issueRef(String(identifier))) return false;
          const key = String(identifier);
          if (!checked.has(key)) {
            try {
              const issue = await this.api.request(`${this.prefix}/issue/${segment(key)}`, { query: { fields: "project" } });
              const permit = this.permits(issue?.fields?.project?.key);
              checked.set(key, permit);
              if (issue?.key) checked.set(issue.key, permit);
              if (issue?.id) checked.set(String(issue.id), permit);
            } catch { checked.set(key, false); }
          }
          return checked.get(key) === true;
        };
        async function issueFieldAllowed(value: unknown): Promise<boolean> {
          if (value == null) return true;
          if (Array.isArray(value)) return (await Promise.all(value.map(issueFieldAllowed))).every(Boolean);
          if (record(value)) return value.key || value.id ? await inScope(value.key ?? value.id) && await issueFieldAllowed(value.data)
            : record(value.data) || Array.isArray(value.data) ? issueFieldAllowed(value.data) : false;
          return inScope(value);
        }
        async function historyAllowed(item: RecordData) {
          const rules = await kinds();
          const id = fieldName(item.fieldId ?? item.field_id);
          const name = fieldName(item.field);
          const kind = rules?.get(id) ?? rules?.get(name) ??
            ([id, name].some(key => referenceFields.has(key)) ? "issue" : [id, name].some(key => ["project", "sprint"].includes(key)) ? "drop" : undefined);
          if (kind === "drop") return false;
          if (kind === "plain") return true;
          const from = [item.fromString ?? item.from_string, item.from ?? item.from_id].filter(Boolean);
          const to = [item.toString ?? item.to_string, item.to ?? item.to_id].filter(Boolean);
          if (kind === "issue") {
            if (!from.length && !to.length) return false;
            for (const side of [from, to]) {
              if (!side.length) continue;
              const refs = side.flatMap(text => String(text).match(/\b[A-Z][A-Z0-9_]*-\d+(?:-\d+)*\b/gi) ?? []);
              if (!refs.length || !refs.every(inProject)) return false;
              for (const ref of refs) if (!await inScope(ref)) return false;
            }
            return true;
          }
          return id.startsWith("customfield_") || item.fieldtype === "custom"
            ? rules !== null && [...from, ...to].flatMap(possibleIssueKeys).every(inProject) : true;
        }
        const project = async (identifier: unknown) => {
          if (!identifier) this.deny();
          const detail = await this.api.request(`${this.prefix}/project/${segment(String(identifier))}`).catch(() => null);
          if (!this.permits(detail?.key)) this.deny();
        };
        const board = async (identifier: unknown) => {
          if (!identifier) this.deny();
          let offset = 0;
          for (let page = 0; page < 20; page++) {
            const data = await this.api.request(`rest/agile/1.0/board/${segment(String(identifier))}/project`,
              { query: { startAt: offset, maxResults: 50 } }).catch(() => null);
            if (!data || !Array.isArray(data.values) || !data.values.length || !data.values.every((r: RecordData) => this.permits(r.key))) this.deny();
            offset += data.values.length;
            if (data.isLast === true || (typeof data.total === "number" && offset >= data.total)) return;
          }
          this.deny();
        };

        for (const key of ["issue_key", "epic_key", "inward_issue_key", "outward_issue_key"]) if (input[key]) await ensure(input[key]);
        for (const key of ["issue_keys", "issue_ids_or_keys"]) for (const ref of csv(input[key])) await ensure(ref);
        for (const key of ["project_key", "target_project_key"]) if (input[key] && !this.permits(input[key])) this.deny();
        if (typeof input.jql === "string") {
          for (const ref of new Set(input.jql.match(/\b[A-Z][A-Z0-9_]+-\d+(?:-\d+)*\b/gi) ?? [])) await ensure(ref);
        }
        if (input.board_id) await board(input.board_id);
        if (input.sprint_id) {
          const sprint = await this.api.request(`rest/agile/1.0/sprint/${segment(input.sprint_id)}`).catch(() => null);
          await board(sprint?.originBoardId);
        }
        if (input.version_id) {
          const version = await this.api.request(`${this.prefix}/version/${segment(input.version_id)}`).catch(() => null);
          await project(version?.projectId ?? version?.project);
        }
        if (input.link_id) {
          const link = await this.api.request(`${this.prefix}/issueLink/${segment(input.link_id)}`).catch(() => null);
          await ensure(link?.inwardIssue?.key ?? link?.inwardIssue?.id);
          await ensure(link?.outwardIssue?.key ?? link?.outwardIssue?.id);
        }
        if (input.service_desk_id) {
          const desk = await this.api.request(`rest/servicedeskapi/servicedesk/${segment(input.service_desk_id)}`).catch(() => null);
          await project(desk?.projectId ?? desk?.projectKey);
        }
        async function parseFields(value: unknown): Promise<void> {
          if (!value) return;
          const data: unknown = typeof value === "string" ? JSON.parse(value) : value;
          if (!record(data)) throw new Error("Expected a Jira field object.");
          for (const [key, field] of Object.entries(data)) {
            if (key === "project" || key === "issuelinks" || key === "subtasks" || key === "comment") {
              throw new Error("Use a dedicated Jira tool for this field while JIRA_PROJECTS_FILTER is enabled.");
            }
            if (/^(?:parent|epic[_ ]?(?:key|link))$/i.test(key) && field) {
              if (Array.isArray(field)) {
                for (const change of field) if (record(change) && (change.set ?? change.add)) {
                  const ref = change.set ?? change.add;
                  await ensure(record(ref) ? ref.key ?? ref.id : ref);
                }
              } else await ensure(record(field) ? field.key ?? field.id : field);
            }
            if (/^customfield_\d+$/i.test(key) && field) {
              const kind = (await kinds())?.get(fieldName(key));
              if (kind === "plain") continue;
              if (kind === "drop") throw new Error("Use a dedicated Jira tool for scoped project and sprint fields.");
              if (kind === "issue") { if (!await issueFieldAllowed(field)) throw new Error("Cannot verify the project of a related Jira issue."); continue; }
              const raw = JSON.stringify(field);
              const references = raw.match(/\b[A-Z][A-Z0-9_]+-\d+(?:-\d+)*\b/gi) ?? [];
              for (const ref of references) await ensure(ref);
              if (/^\d+$/.test(String(field)) || /"(?:key|id)"\s*:/.test(raw)) {
                throw new Error("Use the issue-specific tools for structured Jira references in scoped custom fields.");
              }
            }
          }
        }
        if (tool.write) {
          for (const key of ["fields", "additional_fields", "update_data"]) await parseFields(input[key]);
          if (typeof input.issues === "string") {
            const batch: unknown = JSON.parse(input.issues);
            if (!Array.isArray(batch)) throw new Error("Expected an issue array.");
            for (const item of batch) {
              if (!record(item) || !this.permits(item.project_key)) this.deny();
              await parseFields(item.additional_fields);
              const { project_key, summary, issue_type, description, components, assignee, additional_fields, ...extra } = item;
              await parseFields(extra);
            }
          }
        }
        const args: RecordData = { ...input, use_display_names: false };
        if (tool.name === "jira_get_board_issues") args.jql = this.and(typeof args.jql === "string" ? args.jql : "");
        if (tool.name === "jira_get_sprint_issues") args.jql = this.and("");
        const result = await tool.run(args);
        if (projectLists.has(tool.name) && Array.isArray(result)) return result.filter(row => this.permits(row.key));
        if (tool.name === "jira_get_agile_boards" && Array.isArray(result)) {
          const boards = [];
          for (const row of result) {
            try { await board(row.id); boards.push(row); } catch { /* Ignore inaccessible boards. */ }
          }
          return boards;
        }
        if (result instanceof MediaResult) return result;
        const safeHtml = (html: string) => restrictRenderedLinks(html, this.origin, project => this.permits(project));
        async function redact(value: unknown, depth = 0): Promise<unknown> {
          if (depth > 12) return undefined;
          if (Array.isArray(value)) {
            const elements = [];
            for (const entry of value) {
              const kept = await redact(entry, depth + 1);
              if (kept !== undefined) elements.push(kept);
            }
            return elements;
          }
          if (!record(value)) return value;
          if (typeof value.key === "string" && issueRef(value.key) && value.key.includes("-") && !await inScope(value.key)) return undefined;
          const out: RecordData = Object.create(null);
          for (const [key, entry] of Object.entries(value)) {
            if (/^customfield_\d+$/i.test(key)) {
              const kind = (await kinds())?.get(fieldName(key));
              if (kind === "drop") continue;
              const original = record(entry) && Object.hasOwn(entry, "value") && (Object.hasOwn(entry, "name") || Object.keys(entry).length === 1)
                ? entry.value : entry;
              if (kind === "issue" && !await issueFieldAllowed(original)) continue;
              if (!kind) {
                const refs = possibleIssueKeys(original);
                if (!refs.every(inProject) || (record(original) && original.id && !original.key)) continue;
                let safe = true;
                for (const ref of refs) if (!await inScope(ref)) safe = false;
                if (!safe || record(entry) && fieldName(entry.name) === "sprint") continue;
              }
              out[key] = kind === "plain" ? entry : await redact(entry, depth + 1);
              continue;
            }
            if (key === "items" && Array.isArray(entry) && entry.some(item => record(item) && "field" in item)) {
              const items = [];
              for (const item of entry) if (record(item) && await historyAllowed(item)) items.push(item);
              if (items.length) out[key] = items;
              continue;
            }
            if (key === "rendered_fields" || key === "renderedFields") {
              if (!record(entry)) continue;
              const visible: RecordData = Object.create(null);
              for (const [field, html] of Object.entries(entry)) {
                if (field.startsWith("customfield_") && (await kinds())?.get(field) !== "plain") continue;
                visible[field] = typeof html === "string" ? safeHtml(html) : field === "comment" && Array.isArray(html)
                  ? html.map(comment => record(comment) && typeof comment.body === "string" ? { ...comment, body: safeHtml(comment.body) } : comment)
                  : html;
              }
              if (Object.keys(visible).length) out[key] = visible;
              continue;
            }
            if (["parent", "issue_key", "epic_key", "source", "target"].includes(key) &&
                typeof entry === "string" && issueRef(entry) && !await inScope(entry)) continue;
            if (key === "issuelinks" && Array.isArray(entry)) {
              const permitted = [];
              for (const link of entry) {
                const relations = [link?.inwardIssue, link?.inward_issue, link?.outwardIssue, link?.outward_issue].filter(Boolean);
                if (relations.length && (await Promise.all(relations.map(related => inScope(related.key ?? related.id)))).every(Boolean)) {
                  permitted.push(await redact(link, depth + 1));
                }
              }
              out[key] = permitted;
            } else out[key] = await redact(entry, depth + 1);
          }
          return out;
        }
        if (issueLists.has(tool.name) && record(result) && Array.isArray(result.issues)) {
          const matched = [];
          for (const item of result.issues) if (await inScope(item.key ?? item.id)) matched.push(item);
          if (tool.name === "jira_get_queue_issues") {
            const queue = record(result.queue) && result.queue.issue_count !== undefined
              ? { ...result.queue, issue_count: matched.length } : result.queue;
            return redact({ ...result, queue, issues: matched, size: matched.length });
          }
          const cleaned = await redact({ ...result, issues: matched, total: matched.length === result.issues.length ? result.total : -1 });
          if (input.use_display_names === true && record(cleaned) && Array.isArray(cleaned.issues)) cleaned.issues = cleaned.issues.map(row => displayFieldNames(row));
          return cleaned;
        }
        const cleaned = await redact(result);
        return input.use_display_names === true && tool.name === "jira_get_issue" && record(cleaned) ? displayFieldNames(cleaned) : cleaned;
      },
    };
  }
}
