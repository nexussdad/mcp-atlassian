import assert from "node:assert/strict";
import test from "node:test";
import { jiraTools } from "../dist/jira.js";
import { jiraFixture as fixture } from "./fixtures/jira-http.mjs";

for (const cloud of [true, false]) {
  test(`Jira ${cloud ? "Cloud" : "Data Center"} reads boards, sprints and paginates issues`, async t => {
    const { calls, call } = await fixture(t, cloud, ({path}) => ({
      data: path.endsWith("issue")
        ? (cloud ? { issues: [], nextPageToken: "second" } : { issues: [], total: 27, startAt: 10, maxResults: 5 })
        : { values: [{ id: 32 }] },
    }));
    assert.deepEqual(await call("get_agile_boards", {project_key: "OP", board_name: "team", board_type: "scrum"}),
      [{id: "32", name: "Unknown", type: "Unknown"}]);
    assert.equal(calls[0].path, "/jira/rest/agile/1.0/board");
    assert.deepEqual(calls[0].query, {projectKeyOrId: "OP", name: "team", type: "scrum", startAt: "0", maxResults: "10"});
    await call("get_sprints_from_board", {board_id: "32", state: "active,future", start_at: 3});
    assert.equal(calls[1].path, "/jira/rest/agile/1.0/board/32/sprint");
    assert.deepEqual(calls[1].query, {state: "active,future", startAt: "3", maxResults: "10"});
    const pagination = cloud ? {page_token: "first"} : {start_at: 10};
    const expectedQuery = cloud ? {nextPageToken: "first"} : {startAt: "10"};
    const prefix = cloud ? "/jira/rest/software/1.0" : "/jira/rest/agile/1.0";
    const result = await call("get_board_issues", {board_id: "32", ...pagination, limit: 5, jql: "project=OP", fields: "key,summary"});
    assert.deepEqual(result, cloud ? {issues: [], total: -1, start_at: -1, max_results: 5, next_page_token: "second"}
      : {issues: [], total: 27, start_at: 10, max_results: 5});
    assert.equal(calls[2].path, prefix + "/board/32/issue");
    assert.deepEqual(calls[2].query, {...expectedQuery, maxResults: "5", fields: "key,summary", jql: "project=OP"});
    await call("get_sprint_issues", {sprint_id: "19", ...pagination, fields: "summary"});
    assert.equal(calls[3].path, prefix + "/sprint/19/issue");
    assert.deepEqual(calls[3].query, {...expectedQuery, maxResults: "10", fields: "summary"});
    await assert.rejects(call("get_sprint_issues", {sprint_id: "19", ...(cloud ? {start_at: 1} : {page_token: "first"})}), /Use (page_token|start_at)/);
    assert.equal(calls.length, 4);
  });

  test(`Jira ${cloud ? "Cloud" : "Data Center"} sprint and project version writes`, async t => {
    const rest = "/jira/rest/api/2";
    const { calls, tools, call, env } = await fixture(t, cloud, ({path, body}) => {
      if (path === rest + "/project/OP") return {data: {id: "102"}};
      if (body?.name === "exists") return {status: 409};
      if (path.endsWith("/issue")) return {status: 204};
      return {data: body};
    });
    const create = {board_id: "11", name: "Iteration 1", start_date: "2090-12-08T00:00:00Z", end_date: "2090-12-20T00:00:00Z"};
    await call("create_sprint", create);
    await call("update_sprint", {sprint_id: "19", goal: "Verify release"});
    await call("add_issues_to_sprint", {sprint_id: "19", issue_keys: "OP-1, OP-2"});
    await call("move_issues_to_backlog", {issue_keys: "OP-2"});
    assert.deepEqual(calls.slice(0, 4).map(c => [c.method, c.path, c.body]), [
      ["POST", "/jira/rest/agile/1.0/sprint", {name: create.name, originBoardId: "11", startDate: create.start_date, endDate: create.end_date}],
      ["POST", "/jira/rest/agile/1.0/sprint/19", {goal: "Verify release"}],
      ["POST", "/jira/rest/agile/1.0/sprint/19/issue", {issues: ["OP-1", "OP-2"]}],
      ["POST", "/jira/rest/agile/1.0/backlog/issue", {issues: ["OP-2"]}],
    ]);
    await call("create_version", {project_key: "OP", name: "v1", release_date: "2026-12-08"});
    assert.deepEqual(calls[4].body, {project: "OP", name: "v1", releaseDate: "2026-12-08"});
    await call("update_version", {version_id: "9", released: true, archived: false});
    assert.deepEqual(calls[5], {path: rest + "/version/9", method: "PUT", body: {released: true, archived: false}, query: {}});
    const results = await call("batch_create_versions", {project_key: "OP", versions: JSON.stringify([{}, {name: "exists"}, {name: "v3"}])});
    assert.deepEqual(results.map(item => item.success), [false, false, true]);
    assert.deepEqual(calls.slice(6).map(c => [c.method, c.path]), [
      ["POST", rest + "/version"], ["POST", rest + "/version"],
    ]);
    for (const name of ["create_sprint", "update_sprint", "add_issues_to_sprint", "move_issues_to_backlog", "create_version", "batch_create_versions", "update_version"]) {
      assert.equal(tools.find(tool => tool.name === "jira_" + name).write, true);
    }
    assert.ok(jiraTools({...env, JIRA_PROJECTS_FILTER: "OP"}).length);
  });
}
