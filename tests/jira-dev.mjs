import assert from "node:assert/strict";
import test from "node:test";
import { ApiError } from "../dist/core.js";
import { jiraDevTools } from "../dist/jira-dev.js";

function panel(cloud, request) {
  const tools = jiraDevTools({ request }, cloud);
  return Object.fromEntries(tools.map(t => [t.name, t.run]));
}

test("Jira Cloud discovers the case-sensitive connector and preserves normalized development data", async () => {
  const detail = {
    _instance: { name: "GitHub Cloud" },
    pullRequests: [{ name: "Update", author: { name: "Jane" }, reviewers: [{ name: "Kim" }], source: { branch: "feat", repository: { name: "app" } } }],
    branches: [{ name: "feat" }],
    repositories: [{ name: "app", url: "https://example.org/app", commits: [{ id: "ab", author: { name: "Jane" } }] }],
  };
  const calls = [];
  const { jira_get_issue_development_info: get } = panel(true, async (path, { query }) => {
    calls.push([path, query]);
    if (path === "rest/api/3/issue/APP-1") return { id: "10" };
    if (path.endsWith("/summary")) return { summary: { repository: { byInstanceType: { github: { count: 2 }, stash: { count: 0 } } } } };
    if (path.endsWith("/detail")) return { detail: [null, detail] };
    assert.fail(path);
  });
  const result = await get({ issue_key: "APP-1", data_type: "repository" });
  assert.deepEqual(calls.at(-1), ["rest/dev-status/1.0/issue/detail", { issueId: "10", applicationType: "GitHub", dataType: "repository" }]);
  assert.equal(result.issue_key, "APP-1");
  assert.deepEqual(result.detail, [detail]);
  assert.deepEqual(result.pullRequests[0].reviewers, ["Kim"]);
  assert.equal(result.pullRequests[0].source, "feat");
  assert.equal(result.branches[0].instance, "GitHub Cloud");
  assert.equal(result.commits[0].repository, "app");
  assert.equal(result.commits[0].author, "Jane");
  assert.equal(result.repositories[0].url, "https://example.org/app");
});

test("Data Center batch isolates unavailable plugins and issues, explicit connector skips discovery", async () => {
  const calls = [];
  const { jira_get_issues_development_info: get } = panel(false, async (path, { query }) => {
    calls.push(path);
    if (path.startsWith("rest/api/2/issue/")) {
      if (path.endsWith("APP-3")) throw new ApiError(404, "GET");
      return { id: path.endsWith("APP-1") ? 4 : 5 };
    }
    assert.equal(path, "rest/dev-status/1.0/issue/detail");
    assert.equal(query.applicationType, "stash");
    assert.equal(query.dataType, undefined);
    if (query.issueId === "5") throw new ApiError(403, "GET");
    return { detail: [{ repositories: [{ name: "repo", branches: [{ name: "main" }], pullRequests: [{ name: "PR" }] }] }] };
  });
  const results = await get({ issue_keys: "APP-1, APP-2, APP-3", application_type: "stash" });
  assert.deepEqual(results.map(r => r.issue_key), ["APP-1", "APP-2", "APP-3"]);
  assert.equal(results[0].branches[0].repository, "repo");
  assert.equal(results[0].pullRequests[0].repository, "repo");
  assert.match(results[1].error, /Access denied/);
  assert.match(results[2].error, /404/);
  assert.equal(calls.length, 5);
});

test("Jira dev-status uses fallback connector discovery on older instances", async () => {
  const apps = [];
  const { jira_get_issue_development_info: get } = panel(false, async (path, { query }) => {
    if (path.includes("api/2/issue")) return { id: 11 };
    if (path.endsWith("/summary")) throw new ApiError(404, "GET");
    apps.push(query.applicationType);
    if (query.applicationType === "stash") throw new ApiError(500, "GET");
    return { detail: [{ branches: [{ name: "dev" }] }] };
  });
  const result = await get({ issue_key: "EX-1", data_type: "branch" });
  assert.deepEqual(apps, ["stash", "bitbucket", "GitHub", "GitLab"]);
  assert.equal(result.branches.length, 3);
  assert.match(result.warning, /all development data/);
});
