import { jiraSlaTool } from "./jira-sla.js";
import { z } from "zod";
import { Api, segment, type Tool } from "./core.js";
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
  do {
    const page = await client.request("rest/api/3/changelog/bulkfetch", {method: "POST", body: {
      issueIdsOrKeys: ids, fieldIds: fields, maxResults: 100, nextPageToken,
    }});
    for (const log of page.issueChangeLogs) {
      const key = String(log.issueId);
      const histories = byIssue.get(key) ?? [];
      const more = limit < 0 ? log.changeHistories : log.changeHistories.slice(0, Math.max(0, limit - histories.length));
      histories.push(...more);
      byIssue.set(key, histories);
    }
    nextPageToken = page.nextPageToken;
    if (nextPageToken) {
      if (seen.has(nextPageToken)) throw new Error("Jira returned a repeated changelog page token.");
      seen.add(nextPageToken);
    }
  } while (nextPageToken);
  return byIssue;
}

function statusTimeline(histories: Row[], created: string, current?: string, complete = true) {
  const transitions = histories.flatMap(log => log.items
    .filter((item: Row) => (item.fieldId ?? item.field)?.toLowerCase() === "status" && typeof item.toString === "string")
    .map((item: Row) => ({
      from: item.fromString, status: item.toString, entered_at: log.created, transitioned_by: log.author?.displayName,
    }))).sort((a, b) => Date.parse(a.entered_at) - Date.parse(b.entered_at));
  const first = transitions[0]?.from ?? current;
  // A truncated DC changelog cannot establish the status at creation.
  if (first && complete && created) transitions.unshift({status: first, entered_at: created});
  const changes: Row[] = [];
  const summary = new Map<string, {status: string; total_duration_minutes: number; visit_count: number}>();
  for (let i = 0; i < transitions.length; i++) {
    const {status, entered_at, transitioned_by} = transitions[i];
    const exited_at = transitions[i + 1]?.entered_at;
    const entry: Row = {status, entered_at, transitioned_by, exited_at};
    if (exited_at) entry.duration_minutes = Math.max(0, Math.floor((Date.parse(exited_at) - Date.parse(entered_at)) / 60000));
    const row = summary.get(status) ?? {status, total_duration_minutes: 0, visit_count: 0};
    row.visit_count++;
    row.total_duration_minutes += entry.duration_minutes ?? 0;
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

  async function readDates(args: {issue_key: string; include_status_changes: boolean; include_status_summary: boolean}) {
      const history = args.include_status_changes || args.include_status_summary;
      const issue = await client.request(`${rest}/issue/${segment(args.issue_key)}`, {query: {
        fields: "created,updated,duedate,resolutiondate,status", expand: history && !cloud ? "changelog" : undefined,
      }});
      const {created, updated, duedate, resolutiondate, status} = issue.fields;
      const data: Row = {issue_key: issue.key, created, updated, due_date: duedate, resolution_date: resolutiondate, current_status: status?.name};
      if (history) {
        const logs = cloud ? (await cloudHistory(client, [args.issue_key], ["status"])).get(String(issue.id)) ?? []
          : issue.changelog?.histories ?? [];
        const complete = cloud || (issue.changelog !== undefined && logs.length >= (issue.changelog.total ?? logs.length));
        const timeline = statusTimeline(logs, created, status?.name, complete);
        if (args.include_status_changes) data.status_changes = timeline.changes;
        if (args.include_status_summary) data.status_summary = timeline.summary;
        if (!complete) data.status_history_truncated = true;
      }
      return data;
  }

  const result = [
    register("get_issue_dates", "Get issue dates, time spent in each status and status transitions.", {
      issue_key: z.string().regex(/^[A-Za-z][A-Za-z0-9_]*-\d+$/),
      include_status_changes: z.boolean().default(true), include_status_summary: z.boolean().default(true),
    }, readDates),
    jiraSlaTool(client, rest, env, issue_key => readDates({issue_key, include_status_changes: true, include_status_summary: false})),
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
      const byIssue = await cloudHistory(client, issues, fields, args.limit);
      return [...byIssue].map(([issue_id, changelogs]) => ({issue_id, changelogs}));
    }));
  }
  return result;
}
