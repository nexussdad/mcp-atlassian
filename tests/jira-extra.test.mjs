import assert from "node:assert/strict";
import test from "node:test";
import { jiraFixture } from "./fixtures/jira-http.mjs";

const epic = {key: "OPS-1", fields: {summary: "Release", status: {name: "Open"},
  issuelinks: [{type: {name: "Hierarchy", inward: "is child of"}, inwardIssue: {key: "PM-4", fields: {summary: "Roadmap"}}}]}};
for (const cloud of [false, true]) {
  test(`Jira ${cloud ? "Cloud" : "DC"} analysis paginates, groups links and finds epic parents`, async t => {
    const {calls, call} = await jiraFixture(t, cloud, ({body}) => ({
      data: body.nextPageToken || body.startAt > 0
        ? {issues: [{key: "OPS-2", fields: {summary: "Follow-up"}}], total: 2}
        : {issues: [epic], total: 2, nextPageToken: cloud ? "continue" : undefined},
    }));
    const report = await call("get_cross_project_dependencies", {project_key: "OPS"});
    assert.equal(report.total_issues_scanned, 2);
    assert.deepEqual(report.by_project.PM.by_link_type.Hierarchy, [{source: "OPS-1", target: "PM-4", direction: "inward"}]);
    assert.equal(calls[1].body[cloud ? "nextPageToken" : "startAt"], cloud ? "continue" : 1);
    const hierarchy = await call("get_project_epic_hierarchy", {project_key: "OPS"});
    assert.equal(hierarchy.total_epics, 2);
    assert.deepEqual(hierarchy.groups[0].parent, {key: "PM-4", summary: "Roadmap", project: "PM"});
    assert.equal(hierarchy.groups[1].group_name, "Unlinked");
  });

  test(`Jira ${cloud ? "Cloud" : "DC"} creates bulk issues only after validation and links epics`, async t => {
    const {calls, call} = await jiraFixture(t, cloud, ({path, method}) => {
      if (path.endsWith('/bulk')) return {data: {issues: [{key: "OPS-1"}], errors: []}};
      if (path.endsWith('/OPS-99')) return {data: {key: "OPS-99", fields: {issuetype: {name: 'Epic'}}}};
      return method === "PUT" ? {status: 204} : {data: {key: "OPS-1", fields: {summary: 'Deliver'}}};
    });
    const input = {project_key: "OPS", issue_type: "Task", summary: "Deliver", description: "Test", assignee: "user"};
    const issues = JSON.stringify([input]);
    assert.deepEqual(await call("batch_create_issues", {issues, validate_only: true}), {message: "Issues validated successfully", issues: []});
    await assert.rejects(call("batch_create_issues", {issues: JSON.stringify([{...input, comment: "private"}])}), /dedicated Jira tool/);
    assert.equal(calls.length, 0);
    await call("batch_create_issues", {issues});
    const rest = "/jira/rest/api/" + (cloud ? "3" : "2");
    assert.equal(calls[0].path, rest + "/issue/bulk");
    const fields = calls[0].body.issueUpdates[0].fields;
    assert.deepEqual(fields.assignee, cloud ? {accountId: "user"} : {name: "user"});
    assert.equal(cloud ? fields.description.content[0].content[0].text : fields.description, "Test");
    const linked = await call("link_to_epic", {issue_key: "OPS-1", epic_key: "OPS-99"});
    assert.equal(linked.issue.key, "OPS-1");
    const update = calls.find(entry => entry.method === "PUT");
    assert.deepEqual([update.path, update.body], [rest + "/issue/OPS-1", {fields: {parent: {key: "OPS-99"}}}]);
  });

  test(`Jira ${cloud ? "Cloud" : "DC"} field metadata preserves cascading options`, async t => {
    const {call} = await jiraFixture(t, cloud, ({path,query}) => {
      if (path.endsWith("/context")) return {data: {values: [{id: "7", isGlobalContext: true}], total: 1}};
      if (path.endsWith("/option")) return {data: {total: 2, values: query.startAt === "0"
        ? [{id: "41", value: "West"}] : [{id: "42", optionId: "41", value: "California"}]}};
      if (path.endsWith("/issuetypes")) return {data: {values: [{id: "3", name: "Task"}], total: 1}};
      return {data: {values: [{fieldId: "customfield_9", name: "Region", required: true, schema: {type: "string", custom: "select"}, allowedValues: [
        {id: "41", value: "West", cascadingOptions: [{id: "42", value: "California"}]},
      ]}], total: 1}};
    });
    const fields = await call("get_project_fields", {project_key: "OPS"});
    assert.deepEqual(fields, [{field_id: "customfield_9", name: "Region", required: true, schema_type: "string", custom: true, issue_types: ["Task"]}]);
    const options = await call("get_field_options", {field_id: "customfield_9", contains: "cali", values_only: true,
      ...(cloud ? {} : {project_key: "OPS", issue_type: "task"})});
    assert.deepEqual(options, [{value: "West", children: ["California"]}]);
  });
}

test("Cloud changelogs retain per-issue limits and date reports use expanded status visits", async t => {
  const logs = [
    {id: "11", created: "2026-01-01T02:00:00Z", items: [{field: "status", fromString: "Open", toString: "Active"}]},
    {id: "12", created: "2026-01-01T03:00:00Z", items: [{field: "status", fromString: "Active", toString: "Done"}]},
  ];
  const {call} = await jiraFixture(t, true, ({path,body}) => {
    if (path.endsWith("OPS-1")) return {data: {id: "1", key: "OPS-1", changelog: { histories: logs },
      fields: {created: "2026-01-01T00:00:00Z", status: {name: "Done"}}}};
    const index = body.nextPageToken ? 1 : 0;
    return {data: {issueChangeLogs: [{issueId: "1", changeHistories: [logs[index]]}], nextPageToken: index ? undefined : "p2"}};
  });
  const history = await call("batch_get_changelogs", {issue_ids_or_keys: "OPS-1", fields: "status", limit: 1});
  assert.deepEqual(JSON.parse(JSON.stringify(history)), [{issue_id: "1", changelogs: [{
    items: [{field: "status", fieldtype: "", from_string: "Open", to_string: "Active"}], created: "2026-01-01T02:00:00+00:00",
  }]}]);
  const dates = await call("get_issue_dates", {issue_key: "OPS-1"});
  assert.deepEqual(dates.status_summary.map(({status,total_duration_minutes}) => [status,total_duration_minutes]), [
    ["Open", 120], ["Active", 60], ["Done", 0],
  ]);
  const noChanges = await call("get_issue_dates", {issue_key: "OPS-1", include_status_changes: false});
  assert.equal(noChanges.status_changes, undefined);
  assert.deepEqual(noChanges.status_summary, dates.status_summary);
});

test("Cloud move resolves matching type and verifies the issue's new project by stable ID", async t => {
  const {calls, call} = await jiraFixture(t, true, ({path}) => {
    if (path.endsWith("/OPS-1")) return {data: {id: "173", fields: {issuetype: {id: "3", name: "Task"}, project: {key: "OPS"}}}};
    if (path.endsWith("/issuetypes")) return {data: {values: [{id: "4", name: "Task"}], total: 1}};
    if (path.endsWith("/move")) return {data: {taskId: "894"}};
    if (path.endsWith("/894")) return {data: {status: "COMPLETE"}};
    return {data: {key: "PM-88", id: "173", fields: {project: {key: "PM"}}}};
  });
  const moved = await call("move_issue", {issue_key: "OPS-1", target_project_key: "PM"});
  assert.deepEqual(calls[2].body.targetToSourcesMapping["PM,4"].issueIdsOrKeys, ["OPS-1"]);
  assert.equal(calls[4].path, "/jira/rest/api/3/issue/173");
  assert.equal(moved.issue.key, "PM-88");
});

test("Data Center date reports omit absent status transitions and Cloud-only tools", async t => {
  const {tools,call} = await jiraFixture(t, false, () => ({data: {key: "OPS-1",
    fields: {created: "2026-01-01T00:00:00Z", status: {name: "Done"}}, changelog: {total: 100, histories: []}}}));
  assert.equal(tools.some(tool => tool.name === "jira_move_issue" || tool.name === "jira_batch_get_changelogs"), false);
  const dates = await call("get_issue_dates", {issue_key: "OPS-1"});
  assert.equal(dates.status_changes, undefined);
  assert.equal(dates.status_summary, undefined);
});
