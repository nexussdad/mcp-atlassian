import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { oauthProxy } from '../dist/oauth-proxy.js';
import { startHttpServer } from '../dist/server.js';
import { allTools } from '../dist/registry.js';
import { productService } from '../dist/auth.js';

test('HTTP OAuth proxy registers a local client, binds authorization to PKCE and refreshes the Atlassian grant', async t => {
  const socket = createServer().listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const {port} = socket.address();
  await new Promise(resolve => socket.close(resolve));
  const origin = 'http://127.0.0.1:' + port;
  const directory = await mkdtemp(join(tmpdir(), 'mcp-atlassian-oauth-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const tokenRequests = [];
  const originalFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.href === 'https://auth.atlassian.com/oauth/token') {
      const body = JSON.parse(init.body);
      tokenRequests.push(body);
      return Response.json({ access_token: 'atlassian-access', refresh_token: 'atlassian-refresh', expires_in: 3600 });
    }
    if (url.origin === 'https://api.atlassian.com') {
      assert.equal(new Headers(init.headers).get('authorization'), 'Bearer atlassian-access');
      assert.equal(url.pathname, '/ex/jira/site-fixture/rest/api/3/project/OPS/versions');
      return Response.json([{id: '7', name: 'release'}]);
    }
    const headers = new Headers(init?.headers);
    if (url.origin === origin) headers.set('Connection', 'close');
    return originalFetch(input, { ...init, headers });
  });
  const env = {
    JIRA_URL: 'https://test.atlassian.net', ATLASSIAN_OAUTH_CLIENT_ID: 'test-id',
    ATLASSIAN_OAUTH_CLIENT_SECRET: 'test-secret', ATLASSIAN_OAUTH_SCOPE: 'read:jira-work offline_access',
    ATLASSIAN_OAUTH_REDIRECT_URI: origin + '/callback', PUBLIC_BASE_URL: origin, ATLASSIAN_OAUTH_CLOUD_ID: 'site-fixture',
    ATLASSIAN_OAUTH_ALLOWED_CLIENT_REDIRECT_URIS: 'http://127.0.0.1:9191/callback',
    ATLASSIAN_OAUTH_CLIENT_STORAGE_DIR: directory,
    BITBUCKET_URL: 'https://bitbucket.example.test', BITBUCKET_PERSONAL_TOKEN: 'operator-bitbucket',
    ENABLED_TOOLS: 'jira_get_project_versions,bitbucket_get_repository',
  };
  async function start() {
    const oauth = await oauthProxy(env, '/mcp');
    return startHttpServer([], { host:'127.0.0.1', port, oauth,
      async authenticate(req) {
        const authorized = await oauth.authorize(req);
        return authorized && { ...authorized, tools: () => allTools(authorized.env) };
      },
    });
  }
  let server = await start();
  t.after(() => {server.close();server.closeAllConnections();});
  const endpoints = (await (await fetch(origin + '/.well-known/oauth-authorization-server')).json());
  assert.equal(endpoints.issuer, origin + '/');
  const anonymous = await fetch(origin + '/mcp', { method: 'POST' });
  assert.equal(anonymous.status, 401);
  assert.match(anonymous.headers.get('www-authenticate'), /oauth-protected-resource\/mcp/);
  const register = redirect => fetch(endpoints.registration_endpoint, { method: 'POST',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify({
      redirect_uris: [redirect], token_endpoint_auth_method: 'none',
      response_types: ['code'], grant_types: ['authorization_code', 'refresh_token'],
    }),
  });
  assert.equal((await register('http://127.0.0.1:9191/else')).status, 400);
  const registered = await register('http://127.0.0.1:9191/callback');
  assert.equal(registered.status, 201, await registered.clone().text());
  const client = await registered.json();
  const verifier = 't'.repeat(64);
  const params = new URLSearchParams({
    response_type: 'code', client_id: client.client_id, redirect_uri: client.redirect_uris[0], state: 'mcp-state',
    code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url'),
  });
  const prompt = await fetch(endpoints.authorization_endpoint + '?' + params, {redirect: 'manual'});
  assert.equal(prompt.status, 200);
  const consentState = (await prompt.text()).match(/name="state" value="([\w-]+)"/)[1];
  const decision = new URLSearchParams({ state: consentState, decision: 'approve' });
  assert.equal((await fetch(origin + '/consent', { method: 'POST', body: decision })).status, 400);
  const auth = await fetch(origin + '/consent', { method: 'POST', body: decision, redirect: 'manual',
    headers: { cookie: prompt.headers.getSetCookie()[0].split(';')[0] } });
  assert.equal(auth.status, 302);
  const upstream = new URL(auth.headers.get('location'));
  assert.equal(upstream.origin, 'https://auth.atlassian.com');
  const callback = origin + '/callback?state=' + upstream.searchParams.get('state') + '&code=atlassian-code';
  assert.equal((await fetch(callback, { redirect: 'manual' })).status, 400);
  const accepted = await fetch(callback, { redirect: 'manual', headers: {
    cookie: auth.headers.getSetCookie().find(value => value.startsWith('mcp-atlassian-oauth=')).split(';')[0],
  } });
  assert.equal(accepted.status, 302);
  const redirected = new URL(accepted.headers.get('location'));
  assert.equal(redirected.searchParams.get('state'), 'mcp-state');
  await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
  server = await start();
  const send = body => fetch(endpoints.token_endpoint, { method: 'POST',
    body: new URLSearchParams({ ...body, client_id: client.client_id }),
  });
  const grant = { grant_type: 'authorization_code', code: redirected.searchParams.get('code'), redirect_uri: client.redirect_uris[0] };
  assert.equal((await send({ ...grant, code_verifier: 'a'.repeat(64) })).status, 400);
  const exchanged = await send({ ...grant, code_verifier: verifier });
  assert.equal(exchanged.status, 200, await exchanged.clone().text());
  const issued = await exchanged.json();
  assert.notEqual(issued.access_token, 'atlassian-access');
  const access = (await readdir(directory)).find(name => name.endsWith('-access'));
  const record = (await readdir(join(directory, access)))[0];
  assert.doesNotMatch(await readFile(join(directory, access, record), 'utf8'), /atlassian-access|atlassian-refresh/);
  assert.equal(tokenRequests[0].code, 'atlassian-code');
  assert.equal((await send({ ...grant, code_verifier: verifier })).status, 400);
  const session = new Client({ name: 'oauth-fixture', version: '1' });
  try {
    await session.connect(new StreamableHTTPClientTransport(new URL(origin + '/mcp'), {
      requestInit: { headers: { Authorization: 'Bearer ' + issued.access_token } },
    }));
    assert.deepEqual((await session.listTools()).tools.map(tool => tool.name), ['jira_get_project_versions']);
    const call = await session.callTool({ name: 'jira_get_project_versions', arguments: { project_key: 'OPS' } });
    assert.equal(call.isError, undefined, call.content[0]?.text);
    assert.equal(JSON.parse(call.content[0].text)[0].name, 'release');
  } finally { await session.close(); }
  const [firstRefresh, secondRefresh] = await Promise.all([1, 2].map(() => send({ grant_type: 'refresh_token', refresh_token: issued.refresh_token })));
  assert.deepEqual([firstRefresh.status, secondRefresh.status].sort(), [200, 400]);
  assert.equal(tokenRequests[1].refresh_token, 'atlassian-refresh');
  assert.equal((await send({ grant_type: 'refresh_token', refresh_token: issued.refresh_token })).status, 400);
});

test('legacy OAuth token files refresh once across Jira and Confluence and retain their format', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'mcp-atlassian-legacy-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, 'oauth-fixture.json');
  await writeFile(file, JSON.stringify({ access_token: 'expired', refresh_token: 'fixture-refresh', expires_at: 1, cloud_id: 'fixture-site' }), { mode: 0o600 });
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    assert.equal(input, 'https://auth.atlassian.com/oauth/token');
    assert.equal(JSON.parse(init.body).refresh_token, 'fixture-refresh');
    calls++;
    return Response.json({ access_token: 'renewed', refresh_token: 'renewed-refresh', expires_in: 3600 });
  });
  const env = { JIRA_URL: 'https://fixture.atlassian.net', CONFLUENCE_URL: 'https://fixture.atlassian.net/wiki',
    ATLASSIAN_OAUTH_CLIENT_ID: 'fixture', ATLASSIAN_OAUTH_CLIENT_SECRET: 'fixture-secret', ATLASSIAN_OAUTH_TOKEN_FILE: file };
  const results = await Promise.all(['JIRA', 'CONFLUENCE'].map(product => productService(env, product).requestAuthorization()));
  assert.deepEqual(results, ['Bearer renewed', 'Bearer renewed']);
  assert.equal(calls, 1);
  const saved = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(saved.client_id, undefined);
  assert.ok(saved.expires_at > Date.now() / 1000 && saved.expires_at < Date.now() / 1000 + 3650);
});
