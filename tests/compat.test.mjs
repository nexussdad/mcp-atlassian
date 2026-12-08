import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { getDefaultEnvironment, StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import responses from './fixtures/upstream-dc-calls.json' with { type: 'json' };
import cloudResponses from './fixtures/upstream-cloud-calls.json' with { type: 'json' };
import { cloudProbes, localDataCenter, probeKey, probes, resultBlocks } from './fixtures/data-center.mjs';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
// Captured using tools/list from the pinned upstream v0.24.8 service.
const manifests = {
  cloud: [98, '81d71dc377267fbb9ef9aebe60fbe91d3c2d546fb326446583180e35ff4a9cee'],
  dc: [96, 'de9ea7b1acbad085ee5975bb9b852d43aa661a8db0650038bf890b3d639464cc'],
  readonly: [57, '023bf235cdee61bd3603e426b27192836c65a2089f95414fb7eeb3f0b07dbcac'],
};

function canonical(v) {
  if (Array.isArray(v)) return v.map(canonical);
  if (v && typeof v === 'object') return Object.fromEntries(Object.keys(v).sort().map(k => [k, canonical(v[k])]));
  return v;
}

async function manifest(client, kind) {
  const { tools } = await client.listTools();
  const [count, hash] = manifests[kind];
  assert.equal(tools.length, count);
  const actual = createHash('sha256').update(JSON.stringify(canonical(tools.toSorted((a, b) => a.name.localeCompare(b.name))))).digest('hex');
  assert.equal(actual, hash);
}

async function calls(client, fixture, scenarios = probes, expected = responses) {
  for (const [name, args] of scenarios) {
    const key = probeKey(name, args);
    const wanted = expected[key];
    const start = fixture.requests.length;
    const out = await client.callTool({ name, arguments: args });
    assert.equal(Boolean(out.isError), wanted.error, name + ': ' + out.content[0]?.text);
    if (wanted.blocks) {
      assert.deepEqual(resultBlocks(out), JSON.parse(JSON.stringify(wanted.blocks)
        .replaceAll('{fixture_origin}', fixture.origin).replaceAll('{fixture_files}', fixture.files)), key);
    } else if (!wanted.error) {
      assert.deepEqual(JSON.parse(out.content[0].text), JSON.parse(JSON.stringify(wanted.data)
        .replaceAll('{fixture_origin}', fixture.origin).replaceAll('{fixture_files}', fixture.files)), name);
      assert.deepEqual(out.structuredContent, { result: out.content[0].text });
    }
    if (wanted.requests) {
      const normalize = ({ method, path, body }) => {
        const url = new URL(path, fixture.origin);
        url.searchParams.sort();
        return { method, path: url.pathname + url.search, body };
      };
      assert.deepEqual(fixture.requests.slice(start).filter(request => request.path !== '/wpad.dat').map(normalize), wanted.requests.map(normalize), key);
    }
  }
  if (scenarios === probes) assert.ok(fixture.requests.some(({ method, path }) => method === 'POST' && path.endsWith('/backlog/issue')));
}

const command = process.env.MCP_TEST_EXECUTABLE || process.execPath;
const commandArgs = process.env.MCP_TEST_EXECUTABLE ? [] : [cli];
const connectStdio = (client, env) => client.connect(new StdioClientTransport({ command, args: commandArgs, env }));

async function httpEndpoint(t, env, mode) {
  const child = spawn(command, [...commandArgs, '--transport', mode === 'sse' ? 'sse' : 'streamable-http',
    '--host', '127.0.0.1', '--port', '0', '--path', '/atlassian', ...(mode === 'stateless' ? ['--stateless'] : [])], {
    env: { ...getDefaultEnvironment(), ...env, MCP_HTTP_TOKEN: 'mcp-fixture' }, stdio: ['ignore', 'ignore', 'pipe'],
  });
  const closed = once(child, 'close').catch(() => {});
  t.after(async () => { child.kill(); await closed; });
  let diagnostic = '';
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('HTTP CLI did not start: ' + diagnostic)), 15_000);
    child.stderr.on('data', data => {
      diagnostic = (diagnostic + data).slice(-4096);
      const port = diagnostic.match(/listening on 127\.0\.0\.1:(\d+)\/atlassian/)?.[1];
      if (port) { clearTimeout(timer); resolve(new URL(`http://127.0.0.1:${port}/atlassian`)); }
    });
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('close', code => { clearTimeout(timer); reject(new Error(`HTTP CLI exited (${code}): ${diagnostic}`)); });
  });
}

test('stdio matches the upstream Cloud/DC/read-only contracts and Data Center tool replies', async t => {
  const fixture = await localDataCenter(t);
  for (const profile of ['dc', 'cloud', 'readonly']) {
    const env = { ...fixture.env };
    if (profile === 'readonly') env.READ_ONLY_MODE = 'true';
    if (profile === 'cloud') {
      for (const service of ['JIRA', 'CONFLUENCE']) {
        env[service + '_DEPLOYMENT'] = 'cloud';
        env[service + '_USERNAME'] = 'fixture';
        env[service + '_API_TOKEN'] = 'fixture';
        delete env[service + '_PERSONAL_TOKEN'];
      }
    }
    const client = new Client({ name: 'compat', version: '1' });
    try {
      await connectStdio(client, env);
      await manifest(client, profile);
      if (profile === 'dc') await calls(client, fixture);
    } finally { await client.close(); }
  }
});

test('stdio routes Cloud calls through a PAC file and preserves the upstream results', async t => {
  const fixture = await localDataCenter(t, true);
  const env = { ...fixture.env, ATLASSIAN_PROXY_WPAD_ENABLE: 'true', ATLASSIAN_PROXY_WPAD_URL: fixture.origin + '/wpad.dat' };
  for (const service of ['JIRA', 'CONFLUENCE']) {
    env[service + '_HTTP_PROXY'] = '';
    env[service + '_HTTPS_PROXY'] = '';
    env[service + '_SOCKS_PROXY'] = '';
  }
  const client = new Client({ name: 'compat', version: '1' });
  try {
    await connectStdio(client, env);
    await manifest(client, 'cloud');
    await calls(client, fixture, cloudProbes, cloudResponses);
    assert.ok(fixture.requests.some(({ path }) => path === '/wpad.dat'));
  } finally { await client.close(); }
});

for (const mode of ['stateful', 'stateless', 'sse']) {
  test(mode + ' HTTP CLI preserves tool schemas and Data Center results', async t => {
    const fixture = await localDataCenter(t);
    const endpoint = await httpEndpoint(t, fixture.env, mode);
    const credentials = { Authorization: 'Bearer mcp-fixture' };
    const transport = mode === 'sse' ? new SSEClientTransport(endpoint, {
      requestInit: { headers: credentials },
      eventSourceInit: { fetch: (input, init) => fetch(input, { ...init, headers: credentials }) },
    }) : new StreamableHTTPClientTransport(endpoint, { requestInit: { headers: credentials } });
    const client = new Client({ name: 'compat', version: '1' });
    try {
      await client.connect(transport);
      await manifest(client, 'dc');
      if (mode !== 'sse') assert.equal(Boolean(transport.sessionId), mode === 'stateful');
      await calls(client, fixture);
    } finally { await client.close(); }
  });
}
