import assert from "node:assert/strict";
import test from "node:test";
import { allTools } from "../dist/registry.js";

const env = { JIRA_URL: "https://jira.example.invalid", JIRA_PERSONAL_TOKEN: "fixture" };
test("only advertises configured products and intersects read-only and name filters", () => {
  assert.deepEqual(allTools({}), []);
  const tools = allTools({ ...env, READ_ONLY_MODE: 'false' });
  assert.equal(tools.length, 61);
  assert.ok(tools.every(t => t.name.startsWith("jira_")));
  const selected = { ...env, ENABLED_TOOLS: "jira_get_issue,jira_create_issue" };
  assert.deepEqual(allTools(selected).map(t => t.name), ["jira_get_issue"]);
  assert.deepEqual(allTools({ ...selected, READ_ONLY_MODE: "" }).map(t => t.name), ["jira_get_issue"]);
  assert.deepEqual(allTools({ ...selected, TOOLSETS: "confluence_pages" }), []);
  assert.deepEqual(allTools({ ...selected, TOOLSETS: "jira_issues" }).map(t => t.name), ["jira_get_issue"]);
  assert.throws(() => allTools({ ...env, READ_ONLY_MODE: "tru" }), /READ_ONLY_MODE/);
});
