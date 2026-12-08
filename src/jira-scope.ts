import { Api, segment, MediaResult, type Tool } from "./core.js";
import { queryLiteral, withScope } from "./query-scope.js";

type RecordData = Record<string, unknown>;
const record = (x: unknown): x is RecordData => Boolean(x && typeof x === "object" && !Array.isArray(x));
const csv = (x: unknown) => typeof x === "string" ? x.split(",").map(k => k.trim()).filter(Boolean) : [];
const issueRef = (value: unknown) => typeof value === "string" && /^(?:[a-z][a-z0-9_]*-\d+(?:-\d+)*|\d+)$/i.test(value);
const projectLists = new Set(["jira_get_all_projects", "jira_search_projects"]);
const issueLists = new Set(["jira_search", "jira_get_project_issues", "jira_get_board_issues", "jira_get_sprint_issues", "jira_get_queue_issues"]);

export class JiraScope {
  private readonly allowed: Set<string>;
  private readonly clause: string;
  constructor(private readonly api: Api, private readonly prefix: string, raw?: string) {
    const keys = csv(raw).map(k => k.toUpperCase());
    if (keys.some(k => !/^[A-Z][A-Z0-9_]*$/.test(k))) throw new Error("Invalid JIRA_PROJECTS_FILTER project key.");
    this.allowed = new Set(keys);
    this.clause = "project IN (" + keys.map(queryLiteral).join(", ") + ")";
  }
  private permits(project: unknown) {
    return typeof project === "string" && this.allowed.has(project.toUpperCase());
  }
  private deny(): never { throw new Error("Jira project is outside JIRA_PROJECTS_FILTER or could not be verified."); }

  and(query: string) {
    return this.allowed.size ? withScope(query, this.clause) : query;
  }

  enforce(tool: Tool): Tool {
    if (!this.allowed.size) return tool;
    return {
      ...tool,
      run: async input => {
        const checked = new Map<string, boolean>();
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
          const out: RecordData = {};
          for (const [key, entry] of Object.entries(value)) {
            if (/^customfield_\d+$|^changelogs?$/i.test(key)) continue;
            if (["parent", "issue_key", "epic_key", "source", "target"].includes(key) &&
                typeof entry === "string" && issueRef(entry) && !await inScope(entry)) continue;
            if (key === "issuelinks" && Array.isArray(entry)) {
              const permitted = [];
              for (const link of entry) {
                const related = link?.inwardIssue ?? link?.outwardIssue;
                if (related && await inScope(related.key ?? related.id)) permitted.push(await redact(link, depth + 1));
              }
              out[key] = permitted;
            } else out[key] = await redact(entry, depth + 1);
          }
          return out;
        }
        if (issueLists.has(tool.name) && record(result) && Array.isArray(result.issues)) {
          const matched = [];
          for (const item of result.issues) if (await inScope(item.key ?? item.id)) matched.push(item);
          return redact({ ...result, issues: matched, total: matched.length === result.issues.length ? result.total : -1 });
        }
        return redact(result);
      },
    };
  }
}
