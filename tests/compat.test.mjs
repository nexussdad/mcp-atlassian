import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { allTools } from '../dist/registry.js';
import { startHttpServer } from '../dist/server.js';
import responses from './fixtures/upstream-dc-calls.json' with { type: 'json' };
import { localDataCenter, probes } from './fixtures/data-center.mjs';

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

async function calls(client, fixture) {
  for (const [name, args] of probes) {
    const key = name + (args.project_key === '!' ? ' invalid' : args.page_id === '404' ? ' 404' : '');
    const wanted = responses[key];
    const out = await client.callTool({ name, arguments: args });
    assert.equal(Boolean(out.isError), wanted.error, name + ': ' + out.content[0]?.text);
    if (!wanted.error) {
      assert.deepEqual(JSON.parse(out.content[0].text), JSON.parse(JSON.stringify(wanted.data)
        .replaceAll('{fixture_origin}', fixture.origin)), name);
      assert.deepEqual(out.structuredContent, { result: out.content[0].text });
    }
  }
  assert.ok(fixture.requests.some(({ method, path }) => method === 'POST' && path.endsWith('/backlog/issue')));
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
      await client.connect(new StdioClientTransport({
        command: process.env.MCP_TEST_EXECUTABLE || process.execPath,
        args: process.env.MCP_TEST_EXECUTABLE ? [] : [cli], env,
      }));
      await manifest(client, profile);
      if (profile === 'dc') await calls(client, fixture);
    } finally { await client.close(); }
  }
});

for (const mode of ['stateful', 'stateless', 'sse']) {
  test(mode + ' HTTP preserves tool schemas and representative DC results', async t => {
    const fixture = await localDataCenter(t);
    const server = await startHttpServer(allTools(fixture.env), {
      host: '127.0.0.1', port: 0, token: 'mcp-fixture', transport: mode === 'sse' ? 'sse' : 'streamable-http',
      stateless: mode === 'stateless', path: '/atlassian',
    });
    const endpoint = new URL('http://127.0.0.1:' + server.address().port + '/atlassian');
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
    } finally {
      await client.close();
      server.close();
      server.closeAllConnections();
    }
  });
}
