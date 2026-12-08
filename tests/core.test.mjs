import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import test from "node:test";
import { Api, basic, segment } from "../dist/core.js";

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
