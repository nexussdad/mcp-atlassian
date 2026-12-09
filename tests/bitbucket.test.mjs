import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { z } from 'zod';
import { allTools } from '../dist/registry.js';
import { bitbucketTools } from '../dist/bitbucket.js';
import { requestConfig } from '../dist/http-auth.js';
import { connectStdio, httpEndpoint } from './fixtures/mcp-cli.mjs';

const dc = '/bitbucket/rest/api/1.0/projects/CORE/repos/infra';
const cloud = '/bitbucket/2.0/repositories/core/infra';
const dcRepo = { project_key: 'CORE', repo_slug: 'infra' };
const cloudRepo = { workspace: 'core', repo_slug: 'infra' };
const dcPr = { ...dcRepo, pull_request_id: 8 };
const cloudPr = { ...cloudRepo, pull_request_id: 8 };
const hash = '1a'.repeat(20);

function callTool(tools, name, input) {
  const tool = tools.find(tool => tool.name === 'bitbucket_' + name);
  assert.ok(tool, name);
  return tool.run(z.object(tool.input).strict().parse(input));
}

async function fixture(t, options = {}, respond = () => ({})) {
  const calls = [];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const source = Buffer.concat(chunks).toString('utf8');
    const call = { method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams),
      body: source ? JSON.parse(source) : undefined, authorization: req.headers.authorization };
    calls.push(call);
    const { status = 200, headers = {}, raw, data = {} } = respond(call);
    res.writeHead(status, { 'content-type': raw === undefined ? 'application/json' : 'text/plain', ...headers });
    res.end(raw ?? JSON.stringify(data));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const url = `http://127.0.0.1:${server.address().port}/bitbucket`;
  const env = { BITBUCKET_URL: url, BITBUCKET_PERSONAL_TOKEN: 'operator-bitbucket', NO_PROXY: '127.0.0.1',
    ATLASSIAN_RETRY_TOTAL: '0', ...options };
  const tools = bitbucketTools(env);
  return { env, url, calls, tools, run: async (name, args) => callTool(tools, name, args) };
}

test('Bitbucket discovery is opt-in and intersects read-only, toolsets and enabled tools', () => {
  assert.deepEqual(bitbucketTools({ BITBUCKET_PERSONAL_TOKEN: 'fixture' }), []);
  const env = { BITBUCKET_URL: 'https://bitbucket.example.test/scm', BITBUCKET_PERSONAL_TOKEN: 'fixture', READ_ONLY_MODE: 'false' };
  const tools = allTools(env);
  assert.equal(tools.length, 23);
  assert.equal(tools.filter(tool => tool.write).length, 5);
  assert.equal(allTools({ ...env, TOOLSETS: 'default' }).length, tools.length);
  assert.deepEqual(allTools({ ...env, READ_ONLY_MODE: 'true', TOOLSETS: 'bitbucket_pull_requests',
    ENABLED_TOOLS: 'bitbucket_get_pull_request,bitbucket_merge_pull_request,bitbucket_get_repository' }).map(tool => tool.name),
  ['bitbucket_get_pull_request']);
  assert.throws(() => bitbucketTools({ ...env, BITBUCKET_REPOSITORIES_FILTER: 'CORE' }), /BITBUCKET_REPOSITORIES_FILTER/);
  assert.throws(() => bitbucketTools({ ...env, BITBUCKET_PERSONAL_TOKEN: '', ATLASSIAN_OAUTH_ACCESS_TOKEN: 'jira-token' }), /credentials/);
  assert.deepEqual(bitbucketTools({ ...env, BITBUCKET_PERSONAL_TOKEN: '', TRANSPORT: 'streamable-http' }), []);
});

test('Bitbucket Cloud uses the canonical API origin and its own Basic and bearer credentials', async t => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push([url.href, options.headers.get('authorization')]);
    return new Response('{}');
  });
  const env = { BITBUCKET_URL: 'https://bitbucket.org', BITBUCKET_USERNAME: 'office@example.test', BITBUCKET_API_TOKEN: 'scoped-token',
    ATLASSIAN_OAUTH_ACCESS_TOKEN: 'jira-only' };
  const tools = bitbucketTools(env);
  assert.equal(tools.length, 24);
  await callTool(tools, 'get_repository', cloudRepo);
  await callTool(bitbucketTools({ BITBUCKET_URL: 'https://api.bitbucket.org/2.0', BITBUCKET_ACCESS_TOKEN: 'access-token' }), 'get_repository', cloudRepo);
  assert.deepEqual(requests, [
    ['https://api.bitbucket.org/2.0/repositories/core/infra', 'Basic ' + Buffer.from('office@example.test:scoped-token').toString('base64')],
    ['https://api.bitbucket.org/2.0/repositories/core/infra', 'Bearer access-token'],
  ]);
});

test('Data Center repository and source tools use REST 1.0, context paths, and server page starts', async t => {
  const { run, calls } = await fixture(t, { ATLASSIAN_MAX_PAGINATION_LIMIT: '12' }, call => {
    if (call.path.endsWith('/repos')) return { data: { values: [{ slug: 'infra' }], isLastPage: Boolean(call.query.start), nextPageStart: 17 } };
    if (call.path.includes('/raw/')) return { raw: '{"example":"UTF-8 软件"}' };
    if (call.path.endsWith('/diff')) return { raw: 'diff --git a/docs/a b/docs/a\n' };
    return { data: { values: [], isLastPage: true } };
  });
  await run('list_projects', {});
  const first = await run('list_repositories', { project_key: 'CORE', limit: 25 });
  assert.deepEqual(first, { values: [{ slug: 'infra' }], next_cursor: '17' });
  const second = await run('list_repositories', { project_key: 'CORE', limit: 25, cursor: first.next_cursor });
  assert.equal(second.next_cursor, null);
  await run('get_repository', dcRepo);
  await run('list_branches', dcRepo);
  await run('list_tags', dcRepo);
  await run('list_commits', { ...dcRepo, ref: 'feature/a' });
  await run('get_commit', { ...dcRepo, commit: hash });
  await run('list_files', { ...dcRepo, ref: 'main' });
  await run('list_files', { ...dcRepo, ref: 'main', path: 'docs/' });
  assert.equal(await run('get_file_content', { ...dcRepo, ref: 'feature/a', path: 'docs/a #.json' }), '{"example":"UTF-8 软件"}');
  assert.match(await run('get_diff', { ...dcRepo, ref: 'latest', base_ref: 'main' }), /^diff --git/);
  assert.deepEqual(calls.map(call => call.path), [
    '/bitbucket/rest/api/1.0/projects', dc.slice(0, -'/infra'.length), dc.slice(0, -'/infra'.length), dc, dc + '/branches',
    dc + '/tags', dc + '/commits', dc + `/commits/${hash}`, dc + '/files', dc + '/files/docs', dc + '/raw/docs/a%20%23.json', dc + '/diff',
  ]);
  assert.deepEqual(calls[2].query, { limit: '12', start: '17' });
  assert.deepEqual(calls[6].query, { limit: '12', until: 'feature/a' });
  assert.deepEqual(calls[10].query, { at: 'feature/a' });
  assert.deepEqual(calls[11].query, { until: 'latest', since: 'main' });
  assert.ok(calls.every(call => call.authorization === 'Bearer operator-bitbucket'));
  await assert.rejects(run('list_repositories', { project_key: 'CORE', cursor: 'bad' }), /cursor/);
  await assert.rejects(run('get_file_content', { ...dcRepo, ref: 'main', path: '../notes' }), /path segment/);
  assert.equal(calls.length, 12);
});

test('Data Center pull requests use file comments, raw diffs and optimistic versions', async t => {
  const pr = dc + '/pull-requests/8';
  const { run, calls } = await fixture(t, {}, call => {
    if (call.path.endsWith('.diff')) return { raw: 'diff --git a/a b/a\n' };
    if (call.method === 'POST' && call.path.endsWith('/merge') && call.query.version === '2') return { status: 409 };
    return { data: { id: 8, version: 3, values: [], isLastPage: true } };
  });
  await run('list_pull_requests', dcRepo);
  await run('get_pull_request', dcPr);
  assert.match(await run('get_pull_request_diff', dcPr), /^diff --git/);
  await run('list_pull_request_changes', dcPr);
  await run('list_pull_request_commits', dcPr);
  await run('list_pull_request_activity', dcPr);
  await run('list_pull_request_comments', { ...dcPr, path: 'docs/a #.md' });
  await run('check_pull_request_merge', dcPr);
  assert.deepEqual(calls.map(call => call.path), [dc + '/pull-requests', pr, pr + '.diff', pr + '/changes', pr + '/commits',
    pr + '/activities', pr + '/comments', pr + '/merge']);
  assert.deepEqual(calls[0].query, { state: 'OPEN', direction: 'INCOMING', limit: '25' });
  assert.equal(calls[6].query.path, 'docs/a #.md');
  await run('create_pull_request', { ...dcRepo, source_branch: 'feature/a', target_branch: 'refs/heads/main', title: 'Update' });
  await run('add_pull_request_comment', { ...dcPr, text: 'Acknowledged', parent_id: 7 });
  await run('approve_pull_request', { ...dcPr, user_slug: 'reviewer', last_reviewed_commit: hash });
  await run('decline_pull_request', { ...dcPr, version: 3 });
  await run('merge_pull_request', { ...dcPr, version: 3 });
  await assert.rejects(run('merge_pull_request', { ...dcPr, version: 2 }), /HTTP 409/);
  const repository = { slug: 'infra', project: { key: 'CORE' } };
  assert.deepEqual(calls.slice(8).map(({ method, path, query, body }) => [method, path, query, body]), [
    ['POST', dc + '/pull-requests', {}, { title: 'Update', fromRef: { id: 'refs/heads/feature/a', repository }, toRef: { id: 'refs/heads/main', repository } }],
    ['POST', pr + '/comments', {}, { text: 'Acknowledged', parent: { id: 7 } }],
    ['PUT', pr + '/participants/reviewer', {}, { status: 'APPROVED', lastReviewedCommit: hash }],
    ['POST', pr + '/decline', { version: '3' }, undefined], ['POST', pr + '/merge', { version: '3' }, undefined],
    ['POST', pr + '/merge', { version: '2' }, undefined],
  ]);
});

test('repository scope filters discovery and blocks PRs whose source is outside scope', async t => {
  const repo = (key, slug) => ({ slug, project: { key } });
  const allowed = { id: 7, fromRef: { repository: repo('CORE', 'infra') }, toRef: { repository: repo('CORE', 'infra') } };
  const outside = { ...allowed, id: 8, fromRef: { repository: repo('OTHER', 'infra') } };
  const { run, calls } = await fixture(t, { BITBUCKET_PROJECTS_FILTER: 'CORE', BITBUCKET_REPOSITORIES_FILTER: 'core/infra' }, call => {
    if (call.path.endsWith('/projects')) return { data: { values: [{ key: 'CORE' }, { key: 'OTHER' }] } };
    if (call.path.endsWith('/repos')) return { data: { values: [repo('CORE', 'infra'), repo('CORE', 'private')] } };
    if (call.path.endsWith('/pull-requests')) return { data: { values: [allowed, outside] } };
    return { data: outside };
  });
  assert.deepEqual((await run('list_projects', {})).values, [{ key: 'CORE' }]);
  assert.deepEqual((await run('list_repositories', { project_key: 'CORE' })).values, [repo('CORE', 'infra')]);
  assert.deepEqual((await run('list_pull_requests', dcRepo)).values, [allowed]);
  await assert.rejects(run('get_repository', { ...dcRepo, repo_slug: 'private' }), /scope/);
  await assert.rejects(run('get_pull_request_diff', dcPr), /scope/);
  await assert.rejects(run('merge_pull_request', { ...dcPr, version: 3 }), /scope/);
  assert.deepEqual(calls.slice(3).map(call => [call.method, call.path]), [
    ['GET', dc + '/pull-requests/8'], ['GET', dc + '/pull-requests/8'],
  ]);
});

test('Cloud resolves slash-containing refs and applies pagination to the selected repository', async t => {
  const { run, calls } = await fixture(t, { BITBUCKET_DEPLOYMENT: 'cloud', BITBUCKET_ACCESS_TOKEN: 'cloud-token' }, call => {
    if (call.path.endsWith('/commits')) return { data: { values: [{ hash }], next: call.query.page ? undefined :
      'https://api.bitbucket.org/2.0/repositories/core/infra/commits?pagelen=25&include=bad&page=2&ctx=opaque%2Btoken' } };
    if (call.path.includes('/src/') && call.path.endsWith('.txt')) return { raw: 'Bitbucket Cloud\n' };
    if (call.path.includes('/diff/')) return { raw: 'diff --git a/file b/file\n' };
    return { data: { values: [] } };
  });
  await run('list_workspaces', {});
  await run('list_projects', { workspace: 'core' });
  await run('list_repositories', { workspace: 'core' });
  await run('list_branches', cloudRepo);
  await run('list_tags', cloudRepo);
  const input = { ...cloudRepo, ref: 'main', limit: 10 };
  const first = await run('list_commits', input);
  assert.equal(first.next_cursor, 'page=2&ctx=opaque%2Btoken');
  const second = await run('list_commits', { ...input, cursor: first.next_cursor + '&include=other&pagelen=100' });
  assert.equal(second.next_cursor, null);
  await run('get_commit', { ...cloudRepo, commit: hash });
  await run('list_files', { ...cloudRepo, ref: 'main' });
  assert.equal(await run('get_file_content', { ...cloudRepo, ref: 'feature/docs', path: 'docs/a #.txt' }), 'Bitbucket Cloud\n');
  assert.match(await run('get_diff', { ...cloudRepo, ref: 'feature/docs', base_ref: 'main' }), /^diff --git/);
  assert.deepEqual(calls.map(call => call.path), [
    '/bitbucket/2.0/user/workspaces', '/bitbucket/2.0/workspaces/core/projects', '/bitbucket/2.0/repositories/core', cloud + '/refs/branches',
    cloud + '/refs/tags', cloud + '/commits', cloud + '/commits', cloud + '/commit/' + hash, cloud + '/src/main/', cloud + '/commits',
    cloud + `/src/${hash}/docs/a%20%23.txt`, cloud + '/commits', cloud + `/diff/${hash}..main`,
  ]);
  assert.deepEqual(calls[6].query, { include: 'main', pagelen: '10', page: '2', ctx: 'opaque+token' });
  assert.deepEqual(calls[9].query, { include: 'feature/docs', pagelen: '1' });
  assert.ok(calls.every(call => call.authorization === 'Bearer cloud-token'));
});

test('Cloud pull requests keep diff redirects confined and expose queued merge status', async t => {
  const pr = cloud + '/pullrequests/8';
  const { run, calls } = await fixture(t, { BITBUCKET_DEPLOYMENT: 'cloud', BITBUCKET_ACCESS_TOKEN: 'cloud-token' }, call => {
    if (call.path === pr + '/diff') return { status: 302, headers: { location: cloud + '/diff/abc..def' } };
    if (call.path.endsWith('/9/diff')) return { status: 302, headers: { location: cloud.replace('/infra', '/other') + '/diff/abc..def' } };
    if (call.path.startsWith(cloud + '/diff/')) return { raw: 'diff --git a/a b/a\n' };
    if (call.path === pr + '/diffstat') return { status: 302, headers: { location: cloud + '/diffstat/abc..def?from_pullrequest_id=8' } };
    if (call.path === pr + '/merge') return { status: 202, headers: { location: pr + '/merge/task-status/task-8' } };
    if (call.path.endsWith('/task-8')) return { data: { task_status: 'SUCCESS' } };
    return { data: { values: [] } };
  });
  await run('list_pull_requests', { ...cloudRepo, state: 'MERGED' });
  await run('get_pull_request', cloudPr);
  await run('list_pull_request_activity', cloudPr);
  await run('list_pull_request_commits', cloudPr);
  await run('list_pull_request_comments', cloudPr);
  assert.match(await run('get_pull_request_diff', cloudPr), /^diff --git/);
  await run('list_pull_request_changes', { ...cloudPr, cursor: 'page=2', limit: 10 });
  assert.deepEqual(calls.at(-1).query, { from_pullrequest_id: '8', page: '2', pagelen: '10' });
  await assert.rejects(run('get_pull_request_diff', { ...cloudPr, pull_request_id: 9 }), /leave the selected repository/);
  assert.equal(calls.at(-1).path, cloud + '/pullrequests/9/diff');
  const offset = calls.length;
  await run('create_pull_request', { ...cloudRepo, source_branch: 'feature/a', target_branch: 'main', title: 'Update' });
  await run('add_pull_request_comment', { ...cloudPr, text: 'Reviewed' });
  await run('approve_pull_request', cloudPr);
  await run('decline_pull_request', cloudPr);
  assert.deepEqual(await run('merge_pull_request', cloudPr), { status: 'accepted', task_id: 'task-8' });
  assert.deepEqual(await run('get_merge_status', { ...cloudPr, task_id: 'task-8' }), { task_status: 'SUCCESS' });
  assert.deepEqual(calls.slice(offset).map(({ method, path, body }) => [method, path, body]), [
    ['POST', cloud + '/pullrequests', { title: 'Update', source: { branch: { name: 'feature/a' } }, destination: { branch: { name: 'main' } } }],
    ['POST', pr + '/comments', { content: { raw: 'Reviewed' } }], ['POST', pr + '/approve', undefined],
    ['POST', pr + '/decline', undefined], ['POST', pr + '/merge', undefined], ['GET', pr + '/merge/task-status/task-8', undefined],
  ]);
});

test('the stdio CLI exposes scoped Bitbucket reads and rejects writes in read-only mode', async t => {
  const { url, env, calls } = await fixture(t, {}, () => ({ data: { slug: 'infra' } }));
  const client = new Client({ name: 'bitbucket-stdio', version: '1' });
  try {
    await connectStdio(client, { ...env, TOOLSETS: 'bitbucket_repositories,bitbucket_pull_requests' },
      ['--bitbucket-url', url, '--bitbucket-projects-filter', 'CORE']);
    const { tools } = await client.listTools();
    assert.equal(tools.length, 11);
    assert.ok(tools.every(tool => tool.name.startsWith('bitbucket_') && tool.annotations.readOnlyHint));
    const tool = tools.find(tool => tool.name === 'bitbucket_get_repository');
    assert.deepEqual(tool.inputSchema.required, ['project_key', 'repo_slug']);
    const result = await client.callTool({ name: 'bitbucket_get_repository', arguments: dcRepo });
    assert.equal(result.isError, undefined, result.content[0]?.text);
    assert.equal(JSON.parse(result.content[0].text).slug, 'infra');
    const denied = await client.callTool({ name: 'bitbucket_merge_pull_request', arguments: { ...dcPr, version: 3 } });
    assert.equal(denied.isError, true);
    assert.deepEqual(calls.map(call => call.method), ['GET']);
  } finally { await client.close(); }
});

test('the HTTP CLI isolates Bitbucket request credentials from Jira and operator credentials', async t => {
  const { env, url, calls } = await fixture(t, {}, () => ({ data: { slug: 'infra' } }));
  const files = await mkdtemp(join(tmpdir(), 'mcp-bitbucket-'));
  t.after(() => rm(files, { recursive: true, force: true }));
  const operator = { ...env, READ_ONLY_MODE: 'false', JIRA_URL: url, JIRA_PERSONAL_TOKEN: 'operator-jira', MCP_ATLASSIAN_FILES_DIR: files };
  const endpoint = await httpEndpoint(t, operator, 'stateful');
  const bitbucket = new Client({ name: 'bitbucket-http', version: '1' });
  const jira = new Client({ name: 'jira-http', version: '1' });
  try {
    await bitbucket.connect(new StreamableHTTPClientTransport(endpoint, { requestInit: { headers: {
      'X-Atlassian-Bitbucket-Personal-Token': 'per-user-bitbucket',
    } } }));
    const visible = (await bitbucket.listTools()).tools;
    assert.equal(visible.length, 23);
    assert.ok(visible.every(tool => tool.name.startsWith('bitbucket_')));
    assert.equal(visible.find(tool => tool.name === 'bitbucket_merge_pull_request').annotations.readOnlyHint, false);
    const output = await bitbucket.callTool({ name: 'bitbucket_get_repository', arguments: dcRepo });
    assert.equal(output.isError, undefined, output.content[0]?.text);
    assert.equal(JSON.parse(output.content[0].text).slug, 'infra');
    assert.equal(calls[0].authorization, 'Bearer per-user-bitbucket');
    await jira.connect(new StreamableHTTPClientTransport(endpoint, { requestInit: { headers: { Authorization: 'Token per-user-jira' } } }));
    const jiraTools = (await jira.listTools()).tools;
    assert.equal(jiraTools.length, 61);
    assert.ok(jiraTools.every(tool => tool.name.startsWith('jira_')));
  } finally { await Promise.all([bitbucket.close(), jira.close()]); }
  const header = { 'x-atlassian-bitbucket-access-token': 'cloud-token', 'x-atlassian-bitbucket-url': 'https://bitbucket.org' };
  assert.equal(requestConfig({}, header).env.BITBUCKET_ACCESS_TOKEN, 'cloud-token');
  assert.throws(() => requestConfig({ MCP_ALLOWED_URL_DOMAINS: 'example.test' }, header), /outside MCP_ALLOWED_URL_DOMAINS/);
});
