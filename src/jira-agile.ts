import { z } from "zod";
import { Api, segment, type Tool } from "./core.js";
import { register } from "./jira-tool.js";

const id = z.string().regex(/^\d+$/).describe("Numeric Jira ID.");
const projectKey = z.string().regex(/^[A-Za-z][A-Za-z0-9_]*$/);
const name = z.string().trim().min(1);
const date = z.string().date();
const sprintState = z.enum(["future", "active", "closed"]);
const pagination = {
  start_at: z.number().int().nonnegative().default(0),
  limit: z.number().int().min(1).max(50).default(10),
};
const issuePageInput = {
  ...pagination,
  fields: z.string().default("assignee,created,description,issuetype,labels,priority,reporter,status,summary,updated,versions"),
  page_token: z.string().min(1).optional().describe("Jira Cloud continuation token from next_page_token."),
};
const versionAttributes = {
  start_date: date.optional(), release_date: date.optional(), description: z.string().optional(),
};
const batchVersion = z.object({name, startDate: date.optional(), releaseDate: date.optional(), description: z.string().optional()});
const issueKeys = z.string().describe("Comma-separated issue keys, up to 50 per move.");

function parseIssueKeys(input: string): string[] {
  const keys = input.split(",").map(key => key.trim()).filter(Boolean);
  return z.array(z.string().regex(/^[A-Za-z][A-Za-z0-9_]*-\d+$/)).min(1).max(50).parse(keys);
}

interface IssuePage {
  start_at: number;
  limit: number;
  fields: string;
  page_token?: string;
  jql?: string;
  expand?: string;
}

export function jiraAgileTools(client: Api, cloud: boolean): Tool[] {
  const agile = "rest/agile/1.0";
  const platform = `rest/api/${cloud ? "3" : "2"}`;

  async function getIssues(resource: string, args: IssuePage) {
    if (cloud && args.start_at) throw new Error("Use page_token to fetch subsequent Jira Cloud pages.");
    if (!cloud && args.page_token) throw new Error("Use start_at to fetch subsequent Data Center pages.");
    const path = `${cloud ? "rest/software/1.0" : agile}/${resource}/issue`;
    const page = await client.request(path, {query: {
      startAt: cloud ? undefined : args.start_at, nextPageToken: args.page_token,
      maxResults: args.limit, fields: args.fields, jql: args.jql, expand: args.expand,
    }});
    return {
      issues: page.issues, total: page.total ?? -1, start_at: page.startAt ?? -1,
      max_results: page.maxResults ?? args.limit,
      ...(page.nextPageToken ? {next_page_token: page.nextPageToken} : {}),
    };
  }

  async function getProjectId(key: string): Promise<number> {
    const project = await client.request(`${platform}/project/${segment(key)}`);
    const value = Number(project.id);
    if (!Number.isSafeInteger(value) || value < 1) throw new Error("Jira returned an invalid project ID.");
    return value;
  }

  return [
    register("get_agile_boards", "List accessible Jira Software boards by project, type or name.", {
      project_key: projectKey.optional(), board_name: z.string().optional(),
      board_type: z.string().optional(), ...pagination,
    }, async args => (await client.request(`${agile}/board`, {query: {
      projectKeyOrId: args.project_key, name: args.board_name, type: args.board_type,
      startAt: args.start_at, maxResults: args.limit,
    }})).values),
    register("get_board_issues", "Get a page of issues from a Jira Software board, filtered by JQL.", {
      board_id: id, jql: z.string(), expand: z.string().optional(), ...issuePageInput,
    }, args => getIssues(`board/${segment(args.board_id)}`, args)),
    register("get_sprints_from_board", "Get a page of sprints on a board.", {
      board_id: id, state: z.string().optional().describe("Comma-separated sprint states: future, active or closed."),
      ...pagination,
    }, async args => (await client.request(`${agile}/board/${segment(args.board_id)}/sprint`, {
      query: {state: args.state, startAt: args.start_at, maxResults: args.limit},
    })).values),
    register("get_sprint_issues", "Get a page of issues in a sprint.", {
      sprint_id: id, jql: z.string().optional(), ...issuePageInput,
    }, args => getIssues(`sprint/${segment(args.sprint_id)}`, args)),
    register("create_sprint", "Create a sprint on a Jira Software board.", {
      board_id: id, name, start_date: z.string().min(1), end_date: z.string().min(1), goal: z.string().optional(),
    }, args => {
      const originBoardId = Number(args.board_id);
      if (!Number.isSafeInteger(originBoardId)) throw new Error("Invalid Jira board ID.");
      return client.request(`${agile}/sprint`, {method: "POST", body: {
        name: args.name, originBoardId, startDate: args.start_date, endDate: args.end_date, goal: args.goal,
      }});
    }, true),
    register("update_sprint", "Update selected fields of a sprint.", {
      sprint_id: id, name: name.optional(), state: sprintState.optional(), goal: z.string().optional(),
      start_date: z.string().optional(), end_date: z.string().optional(),
    }, args => {
      const body = {name: args.name, state: args.state, goal: args.goal, startDate: args.start_date, endDate: args.end_date};
      if (Object.values(body).every(value => value === undefined)) throw new Error("Provide a sprint field to update.");
      return client.request(`${agile}/sprint/${segment(args.sprint_id)}`, {method: "POST", body});
    }, true),
    register("add_issues_to_sprint", "Move up to 50 issues to a sprint.", {
      sprint_id: id, issue_keys: issueKeys,
    }, async args => {
      const issues = parseIssueKeys(args.issue_keys);
      await client.request(`${agile}/sprint/${segment(args.sprint_id)}/issue`, {method: "POST", body: {issues}});
      return {message: `Successfully added ${issues.length} issue(s) to sprint`, sprint_id: args.sprint_id, issue_keys: issues};
    }, true),
    register("move_issues_to_backlog", "Move up to 50 issues from sprints to the backlog.", {
      issue_keys: issueKeys,
    }, async args => {
      const issues = parseIssueKeys(args.issue_keys);
      await client.request(`${agile}/backlog/issue`, {method: "POST", body: {issues}});
      return {message: `Successfully moved ${issues.length} issue(s) to backlog`, issue_keys: issues};
    }, true),
    register("create_version", "Create a fix version in a Jira project.", {
      project_key: projectKey, name, ...versionAttributes,
    }, async args => client.request(`${platform}/version`, {method: "POST", body: {
      projectId: await getProjectId(args.project_key), name: args.name, description: args.description,
      startDate: args.start_date, releaseDate: args.release_date,
    }}), true),
    register("batch_create_versions", "Create multiple fix versions and return the outcome for each item.", {
      project_key: projectKey,
      versions: z.string().describe("JSON array of objects with name and optional startDate, releaseDate and description."),
    }, async args => {
      const entries = z.array(z.unknown()).parse(JSON.parse(args.versions));
      if (!entries.length) return [];
      const projectId = await getProjectId(args.project_key);
      const results = [];
      for (const [index, item] of entries.entries()) {
        const parsed = batchVersion.safeParse(item);
        if (!parsed.success) {
          results.push({success: false, error: `Invalid version at index ${index}: ${parsed.error.message}`});
          continue;
        }
        try {
          const version = await client.request(`${platform}/version`, {method: "POST", body: {...parsed.data, projectId}});
          results.push({success: true, version});
        } catch (err) {
          results.push({success: false, error: err instanceof Error ? err.message : "Version creation failed", input: parsed.data});
        }
      }
      return results;
    }, true),
    register("update_version", "Rename, schedule, archive or release a Jira fix version.", {
      version_id: id, name: name.optional(), ...versionAttributes,
      archived: z.boolean().optional(), released: z.boolean().optional(),
    }, args => {
      const body = {
        name: args.name, description: args.description, startDate: args.start_date,
        releaseDate: args.release_date, archived: args.archived, released: args.released,
      };
      if (Object.values(body).every(value => value === undefined)) throw new Error("Provide a version field to update.");
      return client.request(`${platform}/version/${segment(args.version_id)}`, {method: "PUT", body});
    }, true),
  ];
}
