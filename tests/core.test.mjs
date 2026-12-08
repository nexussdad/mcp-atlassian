import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import test from "node:test";
import { Api, basic, segment } from "../dist/core.js";
import { productService } from "../dist/auth.js";
import { requestConfig } from "../dist/http-auth.js";

async function fixture(t, handler) {
  const server = createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  return `http://127.0.0.1:${server.address().port}`;
}

test("request preserves the instance context, encodes queries and reads text after redirects", async t => {
  const seen = [];
  const root = await fixture(t, (req, res) => {
    seen.push([req.url, req.headers.authorization]);
    if (seen.length === 1) res.writeHead(302, { location: "diff" }).end();
    else res.end("commit text");
  });
  const auth = basic("alice", "test-token");
  const api = new Api(root + "/bitbucket", auth);
  assert.equal(await api.request("pullrequests/4", { query: { q: "a & b", unused: undefined }, text: true }), "commit text");
  assert.deepEqual(seen, [["/bitbucket/pullrequests/4?q=a+%26+b", auth], ["/bitbucket/pullrequests/diff", auth]]);
});

test("only follows redirects under the configured origin and base path", async t => {
  const urls = [];
  const root = await fixture(t, (req, res) => {
    urls.push(req.url);
    res.writeHead(302, { location: "/other/login" }).end();
  });
  const api = new Api(root + "/jira", "Bearer test-token");
  await assert.rejects(api.request("issue"), /configured Atlassian service URL/);
  await assert.rejects(api.request("../other"), /configured Atlassian service URL/);
  await assert.rejects(api.request("https://example.invalid/test"), /relative Atlassian API path/);
  assert.deepEqual(urls, ["/jira/issue"]);
});

test("API errors omit credentials and upstream bodies, and empty mutation responses succeed", async t => {
  const root = await fixture(t, (req, res) => {
    if (req.method === "PUT") res.writeHead(204).end();
    else res.writeHead(403).end("private upstream message");
  });
  const api = new Api(root, "Bearer secret");
  await assert.rejects(api.request("repo"), { message: "Atlassian API returned HTTP 403 for GET" });
  assert.equal(await api.request("issue", { method: "PUT", body: { fields: {} } }), null);
  assert.equal(segment("feature/abc"), "feature%2Fabc");
  assert.throws(() => segment(".."));
});

test("read retries honor response status without replaying mutations", async t => {
  const calls = [];
  const root = await fixture(t, (req, res) => {
    calls.push(req.method);
    if (calls.length === 2) res.writeHead(200).end('{"version":2}');
    else res.writeHead(503, { "Retry-After": "0" }).end();
  });
  const api = new Api(root, "Bearer test", { retryTotal: 2 });
  assert.deepEqual(await api.request("rest/api/content/2"), { version: 2 });
  await assert.rejects(api.request("rest/api/content/2", { method: "PUT", body: { title: "test" } }), /503/);
  assert.deepEqual(calls, ["GET", "GET", "PUT"]);
});

test("PAC routes Atlassian requests through the configured proxy and preserves explicit bypasses", async t => {
  const calls = [];
  const proxy = await fixture(t, (req, res) => {
    calls.push([req.url, req.headers.authorization]);
    res.end('{"proxied":true}');
  });
  let fetched = 0;
  const pac = await fixture(t, (req, res) => {
    assert.equal(req.headers.authorization, undefined);
    assert.equal(req.url, "/wpad.dat");
    fetched++;
    res.writeHead(200, { "content-type": "application/x-ns-proxy-autoconfig" });
    res.end(`function FindProxyForURL(url, host) {
      if (dnsDomainIs(host, ".example.invalid")) return "PROXY ${new URL(proxy).host}";
      return "DIRECT";
    }`);
  });
  const env = { JIRA_URL: "http://jira.example.invalid/ctx", JIRA_PERSONAL_TOKEN: "fixture", ATLASSIAN_PROXY_WPAD_ENABLE: "true",
    JIRA_PROXY_WPAD_URL: pac + "/wpad.dat", JIRA_HTTP_PROXY: "", JIRA_HTTPS_PROXY: "" };
  const service = productService(env, "JIRA");
  assert.deepEqual(await service.api.request("rest/api/2/myself"), { proxied: true });
  assert.deepEqual(await service.api.request("rest/api/2/status"), { proxied: true });
  assert.deepEqual(calls, [["http://jira.example.invalid/ctx/rest/api/2/myself", "Bearer fixture"],
    ["http://jira.example.invalid/ctx/rest/api/2/status", "Bearer fixture"]]);
  const bypass = await fixture(t, (_req, res) => res.end('{"direct":true}'));
  const direct = productService({ ...env, JIRA_URL: bypass, JIRA_NO_PROXY: "127.0.0.1" }, "JIRA");
  assert.deepEqual(await direct.api.request("rest/api/2/status"), { direct: true });
  assert.equal(fetched, 1);
});

test("HTTP request credentials and allowlisted URLs stay associated with the intended service", async t => {
  const calls = [];
  const root = await fixture(t, (req, res) => {
    calls.push([req.headers.authorization, req.headers["x-atlassian-session"]]);
    res.end("{}");
  });
  const operator = { JIRA_URL: root, JIRA_PERSONAL_TOKEN: "operator", CONFLUENCE_URL: root,
    CONFLUENCE_PERSONAL_TOKEN: "operator-wiki", JIRA_PASSTHROUGH_HEADERS: "x-atlassian-session", NO_PROXY: "127.0.0.1" };
  const password = requestConfig(operator, { authorization: basic("person", "fixture"), "x-atlassian-session": "left,right" });
  assert.equal(password.explicit, true);
  await productService(password.env, "JIRA").api.request("rest/api/2/myself");
  const token = requestConfig(operator, { authorization: "Token fixture-pat" });
  await productService(token.env, "JIRA").api.request("rest/api/2/myself");
  assert.deepEqual(calls, [[basic("person", "fixture"), "left,right"], ["Bearer fixture-pat", undefined]]);
  assert.notEqual(password.identity, token.identity);
  const header = { "x-atlassian-jira-url": "https://jira.example.test/context", "x-atlassian-jira-personal-token": "fixture" };
  const tenant = requestConfig({ ...operator, MCP_ALLOWED_URL_DOMAINS: "example.test" }, header);
  assert.equal(tenant.env.JIRA_URL, header["x-atlassian-jira-url"]);
  assert.equal(tenant.env.CONFLUENCE_URL, undefined);
  assert.throws(() => requestConfig({ MCP_ALLOWED_URL_DOMAINS: "other.test" }, header), /outside MCP_ALLOWED_URL_DOMAINS/);
  assert.throws(() => requestConfig({}, { ...header, "x-atlassian-jira-url": root }), /Invalid client Atlassian destination/);
});
