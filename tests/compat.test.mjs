import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import responses from './fixtures/upstream-dc-calls.json' with { type: 'json' };
import cloudResponses from './fixtures/upstream-cloud-calls.json' with { type: 'json' };
import { cloudProbes, localDataCenter, probeKey, probes, resultBlocks } from './fixtures/data-center.mjs';
import { connectStdio, httpEndpoint } from './fixtures/mcp-cli.mjs';

// Upstream v0.24.8 discovery plus the upstream decode_text extension.
const manifests = {
  cloud: [98, '9b516ffb0e776e07baebeebd3a7343d0cb9398e6a7e2c883549f8363128bc200'],
  dc: [96, 'd47c81979d711afdce4ba538121544c575e043bae98f74f76213c2cfde8ba032'],
  readonly: [57, '1403452620a98b4b77b8df546f8039a0abfa94888ef081d114a6de2b0aa13608'],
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

test('stdio matches the upstream Cloud/DC/read-only contracts and Data Center tool replies', async t => {
  const fixture = await localDataCenter(t);
  for (const profile of ['dc', 'cloud', 'readonly']) {
    const env = profile === 'readonly' ? { ...fixture.env } : { ...fixture.env, READ_ONLY_MODE: 'false' };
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
  const env = { ...fixture.env, READ_ONLY_MODE: 'false', ATLASSIAN_PROXY_WPAD_ENABLE: 'true', ATLASSIAN_PROXY_WPAD_URL: fixture.origin + '/wpad.dat' };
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
    const endpoint = await httpEndpoint(t, { ...fixture.env, READ_ONLY_MODE: 'false', MCP_HTTP_TOKEN: 'mcp-fixture' }, mode);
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
