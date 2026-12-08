import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:net';
import { once } from 'node:events';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { oauthProxy } from '../dist/oauth-proxy.js';
import { startHttpServer } from '../dist/server.js';
import { allTools } from '../dist/registry.js';

test('HTTP OAuth proxy registers a local client, binds authorization to PKCE and refreshes the Atlassian grant', async t => {
  const socket = createServer().listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const {port} = socket.address();
  await new Promise(resolve => socket.close(resolve));
  const origin = 'http://127.0.0.1:' + port;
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
    return originalFetch(input, init);
  });
  const env = {
    JIRA_URL: 'https://test.atlassian.net', ATLASSIAN_OAUTH_CLIENT_ID: 'test-id',
    ATLASSIAN_OAUTH_CLIENT_SECRET: 'test-secret', ATLASSIAN_OAUTH_SCOPE: 'read:jira-work offline_access',
    ATLASSIAN_OAUTH_REDIRECT_URI: origin + '/callback', PUBLIC_BASE_URL: origin, ATLASSIAN_OAUTH_CLOUD_ID: 'site-fixture',
    ATLASSIAN_OAUTH_ALLOWED_CLIENT_REDIRECT_URIS: 'http://127.0.0.1:9191/callback',
    ENABLED_TOOLS: 'jira_get_project_versions',
  };
  const oauth = oauthProxy(env, '/mcp');
  const server = await startHttpServer([], { host:'127.0.0.1', port, oauth,
    async authenticate(req) {
      const authorized = await oauth.authorize(req);
      return authorized && { ...authorized, tools: () => allTools(authorized.env) };
    },
  });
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
  const auth = await fetch(endpoints.authorization_endpoint + '?' + params, {redirect: 'manual'});
  assert.equal(auth.status, 302);
  const upstream = new URL(auth.headers.get('location'));
  assert.equal(upstream.origin, 'https://auth.atlassian.com');
  const callback = origin + '/callback?state=' + upstream.searchParams.get('state') + '&code=atlassian-code';
  assert.equal((await fetch(callback, { redirect: 'manual' })).status, 400);
  const accepted = await fetch(callback, { redirect: 'manual', headers: { cookie: auth.headers.get('set-cookie').split(';')[0] } });
  assert.equal(accepted.status, 302);
  const redirected = new URL(accepted.headers.get('location'));
  assert.equal(redirected.searchParams.get('state'), 'mcp-state');
  const send = body => fetch(endpoints.token_endpoint, { method: 'POST',
    body: new URLSearchParams({ ...body, client_id: client.client_id }),
  });
  const grant = { grant_type: 'authorization_code', code: redirected.searchParams.get('code'), redirect_uri: client.redirect_uris[0] };
  assert.equal((await send({ ...grant, code_verifier: 'a'.repeat(64) })).status, 400);
  const exchanged = await send({ ...grant, code_verifier: verifier });
  assert.equal(exchanged.status, 200, await exchanged.clone().text());
  const issued = await exchanged.json();
  assert.notEqual(issued.access_token, 'atlassian-access');
  assert.equal(tokenRequests[0].code, 'atlassian-code');
  assert.equal((await send({ ...grant, code_verifier: verifier })).status, 400);
  const session = new Client({ name: 'oauth-fixture', version: '1' });
  try {
    await session.connect(new StreamableHTTPClientTransport(new URL(origin + '/mcp'), {
      requestInit: { headers: { Authorization: 'Bearer ' + issued.access_token } },
    }));
    const call = await session.callTool({ name: 'jira_get_project_versions', arguments: { project_key: 'OPS' } });
    assert.equal(call.isError, undefined, call.content[0]?.text);
    assert.equal(JSON.parse(call.content[0].text)[0].name, 'release');
  } finally { await session.close(); }
  const renewal = await send({ grant_type: 'refresh_token', refresh_token: issued.refresh_token });
  assert.equal(renewal.status, 200);
  assert.equal(tokenRequests[1].refresh_token, 'atlassian-refresh');
  assert.equal((await send({ grant_type: 'refresh_token', refresh_token: issued.refresh_token })).status, 400);
});
