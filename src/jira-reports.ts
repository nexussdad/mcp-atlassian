import { formatMinutes, jiraSlaTool, type IssueDates, type StatusVisit } from "./jira-sla.js";
import { z } from "zod";
import { Api, segment, type Tool } from "./core.js";
import { jiraChangelog, jiraDateTime } from "./jira-models.js";
import { register } from "./jira-tool.js";
import { queryLiteral } from "./query-scope.js";

type Row = Record<string, any>;
const projectKey = z.string().regex(/^[A-Za-z][A-Za-z0-9_]*$/);
const cap = z.number().int().min(1).max(500).default(200);
const childLabels = new Set(["is child of", "is contained by", "split from"]);

async function cloudHistory(client: Api, ids: string[], fields?: string[], limit = -1) {
  const byIssue = new Map<string, Row[]>();
  const seen = new Set<string>();
  let nextPageToken: string | undefined;
  for (let i = 0; i < 100; i++) {
    const page = await client.request("rest/api/3/changelog/bulkfetch", {method: "POST", body: {
      issueIdsOrKeys: ids, fieldIds: fields ?? null, nextPageToken,
    }});
    for (const log of page.issueChangeLogs ?? []) {
      const key = String(log.issueId);
      const histories = byIssue.get(key) ?? [];
      const more = limit < 0 ? log.changeHistories : log.changeHistories.slice(0, Math.max(0, limit - histories.length));
      histories.push(...more);
      byIssue.set(key, histories);
    }
    nextPageToken = page.nextPageToken;
    if (!nextPageToken) return { byIssue, truncated: false };
    if (seen.has(nextPageToken)) break;
    seen.add(nextPageToken);
  }
  return { byIssue, truncated: true };
}

function iso(value: unknown) {
  const date = jiraDateTime(value);
  return date === "None" ? undefined : date.replace(" ", "T");
}

function statusTimeline(histories: Row[], created?: string) {
  const transitions = histories.flatMap(log => {
    const entered_at = iso(log.created);
    if (!entered_at || !Array.isArray(log.items)) return [];
    return log.items.filter((item: Row) => item.field?.toLowerCase() === "status").map(item => ({
      from: item.fromString, status: item.toString, entered_at, transitioned_by: log.author?.displayName || log.author?.name,
    }));
  }).sort((a, b) => Date.parse(a.entered_at) - Date.parse(b.entered_at));
  const first = transitions[0]?.from;
  if (first && created) transitions.unshift({status: first, entered_at: created, from: undefined, transitioned_by: undefined});
  const changes: StatusVisit[] = [];
  const summary = new Map<string, NonNullable<IssueDates["status_summary"]>[number]>();
  for (let i = 0; i < transitions.length; i++) {
    const {status, entered_at, transitioned_by} = transitions[i];
    if (!status) continue;
    const exited_at = transitions[i + 1]?.entered_at;
    const duration_minutes = exited_at ? Math.trunc((Date.parse(exited_at) - Date.parse(entered_at)) / 60_000) : undefined;
    const entry: StatusVisit = {status, entered_at, transitioned_by, exited_at, duration_minutes,
      duration_formatted: duration_minutes === undefined ? undefined : formatMinutes(duration_minutes)};
    const row = summary.get(status) ?? {status, total_duration_minutes: 0, total_duration_formatted: "0m", visit_count: 0};
    row.visit_count++;
    row.total_duration_minutes += entry.duration_minutes ?? 0;
    row.total_duration_formatted = formatMinutes(row.total_duration_minutes);
    summary.set(status, row);
    changes.push(entry);
  }
  return {changes, summary: [...summary.values()].sort((a, b) => b.total_duration_minutes - a.total_duration_minutes)};
}

const projectOf = (key: string) => key.slice(0, key.lastIndexOf("-"));

function crossLinks(issue: Row, project: string) {
  const links = [];
  for (const link of issue.fields.issuelinks ?? []) {
    for (const direction of ["inward", "outward"]) {
      const other = link[direction + "Issue"];
      if (other?.key && projectOf(other.key).toUpperCase() !== project.toUpperCase()) {
        links.push({target: other, direction, name: link.type?.name ?? "", label: link.type?.[direction] ?? ""});
      }
    }
  }
  return links;
}

function csv(input: string): string[] {
  return input.split(",").map(value => value.trim()).filter(Boolean);
}

export function jiraReportTools(client: Api, cloud: boolean, env: NodeJS.ProcessEnv): Tool[] {
  const rest = `rest/api/${cloud ? "3" : "2"}`;

  async function projectIssues(project: string, limit: number, epics: boolean) {
    const jql = `project = ${queryLiteral(project)}${epics ? " AND issuetype = Epic" : ""} ORDER BY updated DESC`;
    const fields = ["summary", "status", "parent", "issuelinks"];
    const issues: Row[] = [];
    let token: string | undefined;
    const seen = new Set<string>();
    while (issues.length < limit) {
      const maxResults = Math.min(50, limit - issues.length);
      const page = await client.request(`${rest}/${cloud ? "search/jql" : "search"}`, {method: "POST", body: {
        jql, fields, maxResults, ...(cloud ? {nextPageToken: token} : {startAt: issues.length}),
      }});
      issues.push(...page.issues);
      token = page.nextPageToken;
      if (!page.issues.length || (cloud ? !token : issues.length >= page.total)) break;
      if (token) {
        if (seen.has(token)) throw new Error("Jira returned a repeated search page token.");
        seen.add(token);
      }
    }
    return issues.slice(0, limit);
  }

  async function readDates(args: {issue_key: string; include_status_changes: boolean; include_status_summary: boolean}): Promise<IssueDates> {
    const history = args.include_status_changes || args.include_status_summary;
    const issue = await client.request(`${rest}/issue/${segment(args.issue_key)}`, {query: {
      fields: "status,created,updated,duedate,resolutiondate", expand: history ? "changelog" : undefined, updateHistory: true,
    }});
    if (!issue) throw new Error(`Issue ${args.issue_key} not found`);
    const {created, updated, duedate, resolutiondate, status} = issue.fields ?? {};
    const data: IssueDates = {issue_key: args.issue_key, created: iso(created), updated: iso(updated),
      due_date: iso(duedate), resolution_date: iso(resolutiondate), current_status: status?.name || undefined};
    if (history && Array.isArray(issue.changelog?.histories)) {
      const timeline = statusTimeline(issue.changelog.histories, data.created);
      if (args.include_status_changes && timeline.changes.length) data.status_changes = timeline.changes;
      if (args.include_status_summary && timeline.summary.length) data.status_summary = timeline.summary;
    }
    return data;
  }

  const result = [
    register("get_issue_dates", "Get issue dates, time spent in each status and status transitions.", {
      issue_key: z.string().regex(/^[A-Za-z][A-Za-z0-9_]*-\d+$/),
      include_status_changes: z.boolean().default(true), include_status_summary: z.boolean().default(true),
    }, args => readDates(args).catch((error: unknown) => ({success: false, error: error instanceof Error ? error.message : String(error), issue_key: args.issue_key}))),
    jiraSlaTool(client, rest, env, issue_key => readDates({issue_key, include_status_changes: true, include_status_summary: true})),
    register("get_project_epic_hierarchy", "Group project epics by cross-project parent issue.", {
      project_key: projectKey, max_epics: cap,
    }, async args => {
      const issues = await projectIssues(args.project_key, args.max_epics, true);
      const groups = new Map<string, {parent: Row | null; epics: Row[]; group_name?: string}>();
      for (const issue of issues) {
        let parent = issue.fields.parent;
        if (!parent?.key || projectOf(parent.key).toUpperCase() === args.project_key.toUpperCase()) {
          parent = crossLinks(issue, args.project_key).find(link =>
            childLabels.has(link.name.toLowerCase()) || childLabels.has(link.label.toLowerCase()))?.target;
        }
        const key = parent?.key ?? "";
        const group = groups.get(key) ?? (key
          ? {parent: {key, summary: parent.fields?.summary ?? "", project: projectOf(key)}, epics: []}
          : {parent: null, group_name: "Unlinked", epics: []});
        group.epics.push({key: issue.key, summary: issue.fields.summary, status: issue.fields.status?.name});
        groups.set(key, group);
      }
      return {project_key: args.project_key, total_epics: issues.length, groups: [...groups.values()]};
    }),
    register("get_cross_project_dependencies", "Group cross-project issue links by project and link type.", {
      project_key: projectKey, max_issues: cap,
    }, async args => {
      const issues = await projectIssues(args.project_key, args.max_issues, false);
      const projects = new Map<string, {total_links: number; by_link_type: Record<string, Row[]>}>();
      let total = 0;
      for (const issue of issues) {
        for (const link of crossLinks(issue, args.project_key)) {
          const project = projectOf(link.target.key);
          const entry = projects.get(project) ?? {total_links: 0, by_link_type: Object.create(null)};
          (entry.by_link_type[link.name] ??= []).push({source: issue.key, target: link.target.key, direction: link.direction});
          entry.total_links++;
          total++;
          projects.set(project, entry);
        }
      }
      return {project_key: args.project_key, total_issues_scanned: issues.length,
        total_cross_project_links: total, by_project: Object.fromEntries(projects)};
    }),
  ];
  if (cloud) {
    result.push(register("batch_get_changelogs", "Get issue changelogs on Jira Cloud, optionally limited per issue.", {
      issue_ids_or_keys: z.string().min(1), fields: z.string().optional(), limit: z.number().int().min(-1).default(-1),
    }, async args => {
      const issues = z.array(z.string()).min(1).max(1000).parse(csv(args.issue_ids_or_keys));
      const fields = args.fields ? z.array(z.string()).max(10).parse(csv(args.fields)) : undefined;
      const { byIssue, truncated } = await cloudHistory(client, issues, fields, args.limit);
      const results: Row[] = [...byIssue].map(([issue_id, changelogs]) => ({issue_id, changelogs: changelogs.map(jiraChangelog)}));
      if (truncated) results.push({ truncated: true,
        message: "Stopped at the changelog read limit; some changelogs may be missing. Request fewer issues per call to see them all." });
      return results;
    }));
  }
  return result;
}
