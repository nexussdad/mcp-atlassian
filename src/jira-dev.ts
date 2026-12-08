import { z } from "zod";
import { Api, ApiError, segment, type Tool } from "./core.js";
import { register } from "./jira-tool.js";

const defaults = ["pullrequest", "branch", "repository"];
const commonApps = ["stash", "bitbucket", "GitHub", "GitLab"];
const canonicalAppNames = new Map([["github", "GitHub"], ["gitlab", "GitLab"]]);
const filters = {
  application_type: z.string().min(1).optional().describe("Case-sensitive Jira application type. Omit to discover connected systems."),
  data_type: z.string().min(1).optional().describe("Development data type, e.g. pullrequest, branch, repository."),
};

type Row = Record<string, any>;
function object(value: unknown): value is Row {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function rows(value: unknown): Row[] {
  return Array.isArray(value) ? value.filter(object) : [];
}
function pick(entity: Row, keys: string[]): Row {
  return Object.fromEntries(keys.map(key => [key, entity[key] ?? ""]));
}
function empty(issue_key: string) {
  return { issue_key, detail: [] as Row[], pullRequests: [] as Row[], branches: [] as Row[],
    commits: [] as Row[], repositories: [] as Row[] };
}

function appendDetails(result: ReturnType<typeof empty>, response: Row) {
  function pullRequests(records: unknown, context: Row) {
    for (const pr of rows(records)) {
      result.pullRequests.push({
        ...pick(pr, ["id", "name", "status", "url", "lastUpdate"]),
        source: pr.source?.branch ?? "", destination: pr.destination?.branch ?? "",
        author: pr.author?.name ?? "", reviewers: rows(pr.reviewers).map(r => r.name ?? ""),
        repository: pr.source?.repository?.name ?? "", repositoryUrl: pr.source?.repository?.url ?? "",
        ...context,
      });
    }
  }
  function branches(records: unknown, context: Row) {
    for (const branch of rows(records)) {
      result.branches.push({ ...pick(branch, ["name", "url", "createPullRequestUrl"]), ...context });
    }
  }
  for (const item of rows(response.detail)) {
    result.detail.push(item);
    const instance = { instance: item._instance?.name ?? "Unknown" };
    pullRequests(item.pullRequests, instance);
    branches(item.branches, instance);
    for (const repo of rows(item.repositories)) {
      const context = { repository: repo.name ?? "Unknown", repositoryUrl: repo.url ?? "" };
      pullRequests(repo.pullRequests, context);
      branches(repo.branches, context);
      for (const commit of rows(repo.commits)) {
        result.commits.push({
          ...pick(commit, ["id", "displayId", "message", "authorTimestamp", "url"]),
          author: commit.author?.name ?? "", ...context,
        });
      }
      const info = pick(repo, ["name", "url", "avatar"]);
      if (info.name && info.name !== "Unknown" && !result.repositories.some(r =>
        r.name === info.name && r.url === info.url && r.avatar === info.avatar)) result.repositories.push(info);
    }
  }
}

export function jiraDevTools(client: Api, cloud: boolean): Tool[] {
  const endpoint = "rest/dev-status/1.0/issue";
  async function applications(issueId: string, dataTypes: string[]): Promise<string[]> {
    let summary: unknown;
    try {
      const response = await client.request(`${endpoint}/summary`, { query: { issueId } });
      summary = response?.summary;
    } catch (err) {
      if (err instanceof ApiError && [403, 404, 500].includes(err.status)) return commonApps;
      throw err;
    }
    if (!object(summary)) return commonApps;
    const discovered = new Set<string>();
    for (const type of dataTypes) {
      const section = summary[type] ?? {};
      if (!object(section) || !object(section.byInstanceType ?? {})) return commonApps;
      for (const [name, instance] of Object.entries(section.byInstanceType ?? {})) {
        if (!object(instance) || !Number.isInteger(instance.count) || instance.count < 1) continue;
        discovered.add(canonicalAppNames.get(name.toLowerCase()) ?? name);
      }
    }
    return [...discovered].sort();
  }

  async function issueInfo(key: string, app?: string, type?: string) {
    const issue = await client.request(`rest/api/${cloud ? "3" : "2"}/issue/${segment(key)}`, { query: { fields: "id" } });
    if (issue?.id === undefined || issue.id === null || issue.id === "") throw new Error(`No issue ID for ${key}`);
    const issueId = String(issue.id);
    const dataTypes = type ? [type] : defaults;
    const apps = app ? [app] : await applications(issueId, dataTypes);
    const result = empty(key);
    let incomplete = false;
    for (const applicationType of apps) {
      // With an explicit application, an absent dataType is passed through to Jira.
      for (const dataType of app ? [type] : dataTypes) {
        try {
          const response = await client.request(`${endpoint}/detail`, { query: { issueId, applicationType, dataType } });
          if (!object(response)) throw new Error("Invalid Jira dev-status response");
          appendDetails(result, response);
        } catch (err) {
          if (err instanceof ApiError && err.status === 403) return { ...result, error: "Access denied to Jira development info." };
          if (err instanceof ApiError && err.status === 404) return { ...result, error: "Development info unavailable. Check the Jira dev-status plugin." };
          // Some connectors reject unsupported application/data type combinations.
          if (!app && err instanceof ApiError && [400, 500].includes(err.status)) {
            incomplete = true;
            continue;
          }
          throw err;
        }
      }
    }
    return incomplete ? { ...result, warning: "Jira could not supply all development data types." } : result;
  }

  return [
    register("get_issue_development_info", "Read linked pull requests, branches and commits from the Jira development panel.",
      { issue_key: z.string().min(1), ...filters }, a => issueInfo(a.issue_key, a.application_type, a.data_type)),
    register("get_issues_development_info", "Read Jira development panels for multiple issues in the requested order.",
      { issue_keys: z.string().min(1).describe("Comma-separated Jira issue keys."), ...filters }, async a => {
        const results = [];
        for (const key of a.issue_keys.split(",").map(s => s.trim()).filter(Boolean)) {
          try { results.push(await issueInfo(key, a.application_type, a.data_type)); }
          catch (err) { results.push({ ...empty(key), error: err instanceof Error ? err.message : String(err) }); }
        }
        return results;
      }),
  ];
}
