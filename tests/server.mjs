import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { getDefaultEnvironment, StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { allTools } from '../dist/registry.js';
import { startHttpServer } from '../dist/server.js';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const readName = 'jira_get_project_versions';
const writeName = 'jira_create_issue';
const params = { project_key: 'TEAM' };
const newClient = () => new Client({ name: 'transport-test', version: '1' });
const close = server => new Promise(resolve => server.close(resolve));

async function mockService(t) {
  const calls = [];
  const server = createServer((req, res) => {
    calls.push({ path: req.url, authorization: req.headers.authorization });
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify([{ id: '2', name: 'release' }]));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => close(server));
  return { calls, env: {
    JIRA_URL: `http://127.0.0.1:${server.address().port}`,
    JIRA_PERSONAL_TOKEN: 'fixture-upstream',
    ENABLED_TOOLS: [readName, writeName].join(','),
  } };
}

async function assertReadOnlyWorkflow(client, calls) {
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(({ name }) => name), [readName]);
  assert.equal(tools[0].annotations.readOnlyHint, true);
  const success = await client.callTool({ name: readName, arguments: params });
  assert.equal(success.isError, undefined);
  assert.deepEqual(JSON.parse(success.content[0].text), [{ id: '2', name: 'release', released: false, archived: false }]);
  const extraArg = await client.callTool({ name: readName, arguments: { ...params, unsupported: true } });
  assert.equal(extraArg.isError, true);
  const hidden = await client.callTool({ name: writeName, arguments: {} });
  assert.equal(hidden.isError, true);
  assert.deepEqual(calls, [{ path: '/rest/api/2/project/TEAM/versions', authorization: 'Bearer fixture-upstream' }]);
}

test('stdio CLI loads an env file, gives explicit CLI flags precedence, discovers and calls only enabled tools', async t => {
  const { calls, env } = await mockService(t);
  const directory = await mkdtemp(join(tmpdir(), 'atlassian-mcp-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const envFile = join(directory, 'mcp.env');
  const settings = Object.entries({ ...env, READ_ONLY_MODE: 'false' }).map(([k, v]) => `${k}=${v}`);
  await writeFile(envFile, settings.join('\n'));
  const transport = new StdioClientTransport({
    command: process.execPath, args: [cli, '--env-file', envFile, '--read-only'], env: { READ_ONLY_MODE: 'true' },
  });
  const client = newClient();
  t.after(() => client.close());
  await client.connect(transport);
  await assertReadOnlyWorkflow(client, calls);
});

test('HTTP client negotiates, lists and calls tools, keeping its bearer separate from the service token', async t => {
  const { calls, env } = await mockService(t);
  const server = await startHttpServer(allTools({ ...env, READ_ONLY_MODE: 'true' }), {
    host: '127.0.0.1', port: 0, token: 'fixture-mcp',
  });
  t.after(() => close(server));
  const endpoint = new URL(`http://127.0.0.1:${server.address().port}/mcp`);
  const client = newClient();
  t.after(() => client.close());
  const headers = { Authorization: 'Bearer fixture-mcp' };
  await client.connect(new StreamableHTTPClientTransport(endpoint, { requestInit: { headers } }));
  await assertReadOnlyWorkflow(client, calls);
  assert.equal((await fetch(endpoint, { method: 'POST' })).status, 401);
  assert.equal((await fetch(endpoint, { headers: { Authorization: 'Bearer wrong' } })).status, 401);
  assert.equal((await fetch(endpoint, { headers })).status, 405);
  assert.equal((await fetch(new URL('/missing', endpoint), { headers })).status, 404);
  assert.equal((await fetch(endpoint, { headers: { ...headers, Origin: 'https://example.org' } })).status, 403);
  // Node's low-level client lets the test send a non-loopback Host on the local connection.
  const wrongHost = await new Promise((resolve, reject) => {
    request(endpoint, { headers: { ...headers, Host: 'example.org' } }, res => {
      res.resume();
      resolve(res.statusCode);
    }).on('error', reject).end();
  });
  assert.equal(wrongHost, 403);
});

test('the npm start entry point reads .env and starts read-only Streamable HTTP by default', async t => {
  const { calls, env } = await mockService(t);
  const directory = await mkdtemp(join(tmpdir(), 'atlassian-mcp-start-'));
  const settings = { ...env, MCP_ATLASSIAN_FILES_DIR: directory, MCP_HTTP_TOKEN: 'fixture-mcp', PORT: '0' };
  await writeFile(join(directory, '.env'), Object.entries(settings).map(([key, value]) => `${key}=${value}`).join('\n'));
  const entry = fileURLToPath(new URL('../dist/http-cli.js', import.meta.url));
  const child = spawn(process.execPath, [entry], { cwd: directory, env: getDefaultEnvironment(), stdio: ['ignore', 'ignore', 'pipe'] });
  const closed = once(child, 'close');
  const client = newClient();
  t.after(async () => {
    await client.close();
    child.kill();
    await closed;
    await rm(directory, { recursive: true, force: true });
  });
  const [message] = await once(child.stderr, 'data', { signal: AbortSignal.timeout(10_000) });
  const port = String(message).match(/MCP streamable-http listening on 0\.0\.0\.0:(\d+)\/mcp/)?.[1];
  assert.ok(port, String(message));
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
    requestInit: { headers: { Authorization: 'Bearer fixture-mcp' } },
  }));
  await assertReadOnlyWorkflow(client, calls);
});

test('public bind and browser origin require an MCP bearer token', async t => {
  await assert.rejects(startHttpServer([], { host: '0.0.0.0', port: 0 }), /MCP_HTTP_TOKEN/);
  const options = { host: '127.0.0.1', port: 0, publicOrigin: 'https://mcp.example.org' };
  await assert.rejects(startHttpServer([], options), /MCP_HTTP_TOKEN/);
  const server = await startHttpServer([], { ...options, token: 'fixture' });
  t.after(() => close(server));
  const endpoint = new URL(`http://127.0.0.1:${server.address().port}/mcp`);
  const response = await fetch(endpoint, { method: 'OPTIONS', headers: { Origin: options.publicOrigin } });
  assert.equal(response.status, 204);
  assert.equal(response.headers.get('Access-Control-Allow-Origin'), options.publicOrigin);
  const client = newClient();
  t.after(() => client.close());
  await client.connect(new StreamableHTTPClientTransport(endpoint, {
    requestInit: { headers: { Authorization: 'Bearer fixture', Origin: options.publicOrigin } },
  }));
  assert.deepEqual((await client.listTools()).tools, []);
});
