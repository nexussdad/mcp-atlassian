import { strict as assert } from "node:assert";
import { test } from "node:test";
import { z } from "zod";
import { jiraTools } from "../dist/jira.js";

const url = "https://jira.example.test/context";
function client(t, deployment, replies, overrides = {}) {
  const requests = [];
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const next = replies.shift();
    if (!next) throw new Error("Unexpected fetch call");
    requests.push({
      url: new URL(input), method: init.method, auth: init.headers.get("authorization"),
      body: init.body === undefined ? undefined : JSON.parse(init.body),
    });
    const { status = 200, body = {} } = next;
    return new Response(status === 204 ? null : JSON.stringify(body), { status });
  });
  const env = { JIRA_URL: url, JIRA_DEPLOYMENT: deployment };
  if (deployment === "cloud") Object.assign(env, { JIRA_USERNAME: "agent", JIRA_API_TOKEN: "example" });
  else env.JIRA_PERSONAL_TOKEN = "test-pat";
  const tools = jiraTools({ ...env, ...overrides });
  return {
    requests,
    call(name, input) {
      const tool = tools.find(entry => entry.name === "jira_" + name);
      assert.ok(tool, name);
      return tool.run(z.object(tool.input).strict().parse(input));
    },
  };
}

test("Jira registration checks credentials and accepts scoped configuration", () => {
  assert.deepEqual(jiraTools({}), []);
  assert.throws(() => jiraTools({ JIRA_URL: url }), /credentials/);
  const env = { JIRA_URL: url, JIRA_PERSONAL_TOKEN: "token" };
  assert.ok(jiraTools({ ...env, JIRA_PROJECTS_FILTER: "ACME" }).length);
  assert.throws(() => jiraTools({ ...env, JIRA_INTERNAL_ONLY_PROJECTS: "abc/" }), /Invalid project/);
  assert.throws(() => jiraTools({ ...env, JIRA_DEPLOYMENT: "unknown" }), /DEPLOYMENT/);
});

test("Cloud search uses enhanced JQL, composes project and order, and returns the cursor", async t => {
  const jira = client(t, "cloud", [{ body: { issues: [], nextPageToken: "opaque" } }]);
  const result = await jira.call("search", {
    jql: 'status = Open OR summary ~ "ORDER BY" ORDER BY created DESC',
    projects_filter: "A,B", page_token: "prior", start_at: 5, expand: "names,schema", fields: "summary, status",
  });
  assert.equal(result.next_page_token, "opaque");
  assert.equal(jira.requests[0].url.pathname, "/context/rest/api/3/search/jql");
  assert.equal(jira.requests[0].auth, "Basic " + Buffer.from("agent:example").toString("base64"));
  assert.deepEqual(jira.requests[0].body, {
    jql: '(status = Open OR summary ~ "ORDER BY") AND (project in ("A", "B")) ORDER BY created DESC',
    fields: ["summary", "status"], nextPageToken: "prior", maxResults: 10, expand: "names,schema",
  });
  assert.equal(result.start_at, 0);
});

test("Data Center project search uses offset and preserves deployment context", async t => {
  const jira = client(t, "data-center", [{ body: { issues: [], startAt: 20, maxResults: 10, total: 35 } }]);
  const result = await jira.call("get_project_issues", { project_key: "OPS", start_at: 20 });
  assert.equal(result.start_at, 20);
  assert.equal(jira.requests[0].url.pathname, "/context/rest/api/2/search");
  assert.equal(jira.requests[0].auth, "Bearer test-pat");
  assert.equal(jira.requests[0].url.searchParams.get('startAt'), '20');
  assert.equal(jira.requests[0].url.searchParams.get('jql'), 'project = "OPS"');
});

test("a Jira Cloud issue creation uses ADF, additional fields, and account ID", async t => {
  const jira = client(t, "cloud", [{ body: [{ accountId: "account-id" }] }, { body: { key: "OPS-1" } }, { body: { key: "OPS-1", fields: {} } }]);
  const result = await jira.call("create_issue", {
    project_key: "OPS", issue_type: "Task", summary: "Check logs", description: "line 1\nline 2",
    assignee: "account-id", additional_fields: '{"parent":"OPS-42"}',
  });
  assert.equal(result.issue.key, "OPS-1");
  const fields = jira.requests[1].body.fields;
  assert.deepEqual(fields.parent, { key: "OPS-42" });
  assert.deepEqual(fields.assignee, { accountId: "account-id" });
  assert.equal(fields.description.type, "doc");
  assert.match(fields.description.content[0].content[0].text, /line 2/);
  await assert.rejects(jira.call("update_issue", { issue_key: "OPS-1", fields: "[]" }), /JSON object/);
});

test("explicit internal JSM comments use the service desk endpoint even on Cloud", async t => {
  const jira = client(t, "cloud", [{}, {}, {}]);
  await jira.call("add_comment", { issue_key: "OPS-2", body: "internal", public: false });
  assert.equal(jira.requests[1].url.pathname, "/context/rest/servicedeskapi/request/OPS-2/comment");
  assert.deepEqual(jira.requests[1].body, { body: "internal", public: false });
  await jira.call("add_comment", {
    issue_key: "OPS-2", body: "internal", public: false, visibility: { type: "group", value: "ops" },
  });
  assert.equal(jira.requests[2].url.pathname, "/context/rest/api/3/issue/OPS-2/comment");
  assert.deepEqual(jira.requests[2].body.visibility, { type: "group", value: "ops" });
});

test("DC named transitions resolve before writing and keep plain text comment bodies", async t => {
  const jira = client(t, "data-center", [{ body: { transitions: [{ id: "5", name: "Done" }] } }, { status: 204 }]);
  await jira.call("transition_issue", { issue_key: "OPS-2", transition_id: "done", comment: "Completed" });
  const write = jira.requests[1];
  assert.equal(write.method, "POST");
  assert.equal(write.url.pathname, "/context/rest/api/2/issue/OPS-2/transitions");
  assert.deepEqual(write.body.transition, { id: "5" });
  assert.deepEqual(write.body.update, { comment: [{ add: { body: "Completed" } }] });
});

test("project metadata traverses pages and get_issue honours a zero comment limit", async t => {
  const jira = client(t, "cloud", [
    { body: { fields: [{ fieldId: "a" }], total: 2 } },
    { body: { fields: [{ fieldId: "b" }], total: 2 } },
    { body: { key: "OPS-2", fields: { summary: "Done", comment: { total: 3 } } } },
  ]);
  const fields = await jira.call("get_create_fields", { project_key: "OPS", issue_type_id: "11" });
  assert.deepEqual(fields.map(field => field.field_id), ["a", "b"]);
  assert.equal(jira.requests[1].url.searchParams.get("startAt"), "1");
  const issue = await jira.call("get_issue", { issue_key: "OPS-2", comment_limit: 0 });
  assert.equal(issue.summary, "Done");
  assert.ok(!issue.comments);
  assert.equal(jira.requests.length, 3);
});

test("internal-only policy resolves moved issue aliases and rejects public comments", async t => {
  const resolved = { body: { id: "101", key: "HELP-1", fields: { project: { key: "HELP" } } } };
  const jira = client(t, "cloud", [resolved, resolved, {}, {}], { JIRA_INTERNAL_ONLY_PROJECTS: " help " });
  await assert.rejects(jira.call("add_comment", { issue_key: "OLD-1", body: "private" }), /public=false/);
  assert.equal(jira.requests.length, 1);
  await jira.call("add_comment", { issue_key: "OLD-1", body: "private", public: false });
  assert.equal(jira.requests[3].url.pathname, "/context/rest/servicedeskapi/request/HELP-1/comment");
  assert.equal(jira.requests[3].body.public, false);
  await assert.rejects(jira.call("update_issue", {
    issue_key: "OLD-1", fields: { comment: { body: "guarded" } },
  }), /jira_add_comment/);
});

test("internal-only policy verifies comment owner and visibility before edits", async t => {
  const resolved = { body: { id: "101", key: "HELP-1", fields: { project: { key: "HELP" } } } };
  const jira = client(t, "cloud", [
    resolved, { body: { self: url + "/rest/api/3/issue/102/comment/1" } },
    resolved, { body: { self: url + "/rest/api/3/issue/101/comment/1" } }, { body: { public: true } },
  ], { JIRA_INTERNAL_ONLY_PROJECTS: "HELP" });
  const edit = { issue_key: "HELP-1", comment_id: "1", body: "private" };
  await assert.rejects(jira.call("edit_comment", edit), /owner/);
  await assert.rejects(jira.call("edit_comment", edit), /verified internal/);
  assert.ok(jira.requests.every(request => request.method === "GET"));
});

test("Cloud comment and description edits preserve embedded file references", async t => {
  const media = { type: "mediaSingle", content: [{ type: "media", attrs: { id: "attached-file", type: "file" } }] };
  const original = { type: "doc", version: 1, content: [media] };
  const jira = client(t, "cloud", [
    { body: { body: original } }, {}, { body: { fields: { description: original } } }, { status: 204 },
  ]);
  await jira.call("edit_comment", { issue_key: "OPS-1", comment_id: "1", body: "updated" });
  assert.deepEqual(jira.requests[1].body.body.content.at(-1), media);
  await jira.call("update_issue", { issue_key: "OPS-1", fields: { description: "updated" } });
  assert.deepEqual(jira.requests[3].body.fields.description.content.at(-1), media);
});

test("JSM Data Center pages desks and queues with start and limit", async t => {
  const jira = client(t, "data-center", [
    { body: { isLastPage: false, values: [{ projectKey: "OTHER" }] } },
    { body: { isLastPage: true, values: [{ projectKey: "OPS", id: "2" }] } },
    { body: { id: 3, name: "Fixture queue" } }, { body: { start: 10, values: [] } },
  ]);
  const result = await jira.call("get_service_desk_for_project", { project_key: "ops" });
  assert.equal(result.service_desk.id, "2");
  assert.equal(jira.requests[1].url.searchParams.get("start"), "1");
  const page = await jira.call("get_queue_issues", { service_desk_id: "2", queue_id: "3", start_at: 10 });
  assert.equal(page.queue.name, "Fixture queue");
  assert.equal(jira.requests[2].url.searchParams.get("includeCount"), "true");
  assert.equal(jira.requests[3].url.pathname, "/context/rest/servicedeskapi/servicedesk/2/queue/3/issue");
  assert.equal(jira.requests[3].url.searchParams.get("start"), "10");
});

test("JSM creation sends participants and on-behalf identity in a single request", async t => {
  const jira = client(t, "cloud", [{ body: { requestTypeFields: [{ fieldId: "summary", required: true }] } }, { body: { issueKey: "HELP-2" } }]);
  const result = await jira.call("create_customer_request", {
    request_type_id: "2", service_desk_id: "1", request_field_values: '{"summary":"Test"}',
    raise_on_behalf_of: "customer", request_participants: '["first","second"]',
  });
  assert.equal(result.request_key, "HELP-2");
  assert.deepEqual(jira.requests[1].body, {
    serviceDeskId: "1", requestTypeId: "2", requestFieldValues: { summary: "Test" },
    raiseOnBehalfOf: "customer", requestParticipants: ["first", "second"],
  });
});

test("Forms sends typed answers only to the published Atlassian API and the configured cloud site", async t => {
  const id = "00c0ffee-a457-4e2b-baa5-acde00887766";
  const jira = client(t, "cloud", [{ body: { id } }], { JIRA_FORMS_CLOUD_ID: id });
  await jira.call("update_proforma_form_answers", { issue_key: "OPS-1", form_id: id, answers: [
    { questionId: "1", type: "SELECT", value: "choice-4" }, { questionId: "2", type: "DATE", value: "2026-12-31" },
  ] });
  assert.equal(jira.requests[0].url.href, 'https://api.atlassian.com/jira/forms/cloud/' + id + '/issue/OPS-1/form/' + id);
  assert.deepEqual(jira.requests[0].body, { answers: { "1": { choices: ["choice-4"] }, "2": { date: Date.UTC(2026, 11, 31) } } });
});

test("Jira project policy resolves moved issue aliases and restricts search results", async t => {
  const denied = { body: { id: "3", key: "SECRET-1", fields: { project: { key: "SECRET" } } } };
  const allowed = { body: { id: "4", key: "OPS-2", fields: { project: { key: "OPS" } } } };
  const jira = client(t, "data-center", [
    denied,
    { body: { total: 2, issues: [
      { id: "4", key: "OPS-2", fields: { summary: "visible" } },
      { id: "3", key: "SECRET-1", fields: { summary: "restricted" } },
    ] } },
    allowed, denied,
  ], { JIRA_PROJECTS_FILTER: "OPS" });
  await assert.rejects(jira.call("delete_issue", { issue_key: "OPS-1" }), /JIRA_PROJECTS_FILTER/);
  const result = await jira.call("search", { jql: "status = Open OR status = Done ORDER BY created", fields: "summary" });
  assert.equal(jira.requests[1].url.searchParams.get('jql'), '(status = Open OR status = Done) AND (project IN ("OPS")) ORDER BY created');
  assert.deepEqual(result.issues.map(issue => issue.key), ["OPS-2"]);
  assert.ok(jira.requests.every(call => call.method !== "DELETE"));
});

test("Jira project policy removes restricted attributes from rendered issues and comments", async t => {
  const safe = '<a class="issue-link" href="/context/browse/OPS-3">related</a>';
  const external = '<a href="https://tracker.example.test/browse/TEAM-1">reference</a>';
  const privateLink = '<a title="Fixture summary" href="/context/browse/TEAM-1"><strong>TEAM-1</strong></a>';
  const issue = { id: '4', key: 'OPS-2', fields: { project: { key: 'OPS' }, comment: { comments: [{ id: '1', body: 'Comment' }] } },
    renderedFields: { description: `<p>${privateLink} ${safe} ${external}</p>`, comment: {
      comments: [{ id: '1', body: `<p>${privateLink}</p>` }],
    } } };
  const jira = client(t, 'data-center', [{ body: issue }, { body: issue }], { JIRA_PROJECTS_FILTER: 'OPS' });
  const result = await jira.call('get_issue', { issue_key: 'OPS-2', fields: 'description,comment', expand: 'renderedFields' });
  assert.deepEqual(JSON.parse(JSON.stringify(result.rendered_fields)), {
    description: `<p>TEAM-1 ${safe} ${external}</p>`, comment: [{ id: '1', body: '<p>TEAM-1</p>' }],
  });
});

test("non-request internal notes carry the Jira Service Management property only after a definite 404", async t => {
  const jira = client(t, "cloud", [{status:404}, {}, {status:403}]);
  const args = {issue_key:"OPS-1",body:"note",public:false};
  await jira.call("add_comment",args);
  assert.deepEqual(jira.requests[1].body.properties,[{key:"sd.public.comment",value:{internal:true}}]);
  await assert.rejects(jira.call("add_comment",args));
  assert.equal(jira.requests.length,3);
});
