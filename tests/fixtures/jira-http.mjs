import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { z } from "zod";
import { jiraTools } from "../../dist/jira.js";

export async function jiraFixture(t, cloud, respond) {
  const calls = [];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const call = { path: url.pathname, method: req.method, query: Object.fromEntries(url.searchParams), body: raw && JSON.parse(raw) };
    calls.push(call);
    const { status = 200, data = {} } = respond(call);
    res.writeHead(status, {"Content-Type": "application/json"});
    res.end(status === 204 ? undefined : JSON.stringify(data));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => server.close(resolve)));
  const env = {
    JIRA_DEPLOYMENT: cloud ? "cloud" : "data-center",
    JIRA_URL: `http://127.0.0.1:${server.address().port}/jira`,
    ...(cloud ? { JIRA_USERNAME: "fixture", JIRA_API_TOKEN: "fixture" } : { JIRA_PERSONAL_TOKEN: "fixture" }),
  };
  const tools = jiraTools(env);
  function call(name, args) {
    const tool = tools.find(tool => tool.name === "jira_" + name);
    assert.ok(tool, name + " is registered");
    return tool.run(z.object(tool.input).parse(args));
  }
  return { env, calls, tools, call };
}
