import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import { z } from 'zod';
import { confluenceTools } from '../dist/confluence.js';
import { queryLiteral, withScope } from '../dist/query-scope.js';

async function fixture(t, options, responses) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const url = new URL(req.url, 'http://localhost');
    requests.push({
      path: url.pathname, query: Object.fromEntries(url.searchParams),
      method: req.method, auth: req.headers.authorization,
      body: chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined,
    });
    const data = responses[requests.length - 1];
    res.writeHead(data === undefined ? 500 : 200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(data));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const tools = confluenceTools({
    CONFLUENCE_URL: 'http://127.0.0.1:' + server.address().port + (options.CONFLUENCE_DEPLOYMENT === 'cloud' ? '' : '/confluence'),
    CONFLUENCE_PERSONAL_TOKEN: 'pat', ATLASSIAN_RETRY_TOTAL: "0", ...options,
  });
  async function call(name, args) {
    const tool = tools.find(tool => tool.name === 'confluence_' + name);
    assert.ok(tool, name);
    return tool.run(z.object(tool.input).strict().parse(args));
  }
  return { call, requests, tools };
}

const cloud = { CONFLUENCE_DEPLOYMENT: 'cloud', CONFLUENCE_USERNAME: 'email', CONFLUENCE_API_TOKEN: 'token' };

test('Confluence Cloud reads via v2 and renders markdown or preserves storage', async t => {
  const page = { id: '123', version: { number: 10 }, body: { storage: { value: '<h1>Intro</h1>' } } };
  const { call, requests } = await fixture(t, cloud, [page, { results: [] }, page, { results: [] }]);
  const first = await call('get_page', { page_id: 'https://example.atlassian.net/wiki/spaces/TEAM/pages/123/title' });
  assert.deepEqual(first.metadata.content, { value: 'Intro\n=====', format: 'markdown' });
  assert.equal(requests[0].path, '/wiki/api/v2/pages/123');
  assert.deepEqual(requests[0].query, { 'body-format': 'storage' });
  assert.equal(requests[0].auth, 'Basic ' + Buffer.from('email:token').toString('base64'));
  const second = await call('get_page', { page_id: '123', include_metadata: false, convert_to_markdown: false });
  assert.deepEqual(second.content, { value: '<h1>Intro</h1>' });
});

test('Confluence Cloud resolves space IDs by exact key before creating a page', async t => {
  const { call, requests } = await fixture(t, cloud, [
    { results: [{ id: '1', key: 'OTHER' }, { id: '2', key: 'DOC' }] },
    { id: '3', title: 'Intro' },
  ]);
  await call('create_page', { space_key: 'DOC', title: 'Intro', content: '# Test', parent_id: '12' });
  assert.deepEqual(requests[0].query, { keys: 'DOC' });
  assert.equal(requests[0].path, '/wiki/api/v2/spaces');
  assert.equal(requests[1].method, 'POST');
  assert.equal(requests[1].path, '/wiki/api/v2/pages');
  assert.deepEqual(requests[1].body, {
    title: 'Intro', status: 'current', spaceId: '2', parentId: '12',
    body: { representation: 'storage', value: '<h1>Test</h1>' },
  });
});

test('Data Center page writes retain editable Confluence tasks, attachments, anchors and tables', async t => {
  const { call, requests } = await fixture(t, {}, [{ id: '5', title: 'Release' }]);
  const content = [
    '## Release', '- [x] **Prepare**\n- [ ] Publish', '![Preview](fixture.png)',
    '```javascript\nconst ready = true;\n```', '| A |\n| --- |\n| B |',
  ].join('\n\n');
  await call('create_page', { space_key: 'DOC', title: 'Release', content, enable_heading_anchors: true, table_layout: 'wide' });
  const storage = requests[0].body.body.storage.value.replace(/<ac:task-uuid>[a-f0-9-]{36}<\/ac:task-uuid>/g, '');
  assert.equal(storage, '<h2><ac:structured-macro ac:name="anchor" ac:schema-version="1"><ac:parameter ac:name="">release</ac:parameter></ac:structured-macro>Release</h2>' +
    '<ac:task-list><ac:task><ac:task-id>1</ac:task-id><ac:task-status>complete</ac:task-status><ac:task-body><strong>Prepare</strong></ac:task-body></ac:task>' +
    '<ac:task><ac:task-id>2</ac:task-id><ac:task-status>incomplete</ac:task-status><ac:task-body>Publish</ac:task-body></ac:task></ac:task-list>' +
    '<p><ac:image ac:alt="Preview"><ri:attachment ri:filename="fixture.png"/></ac:image></p>' +
    '<ac:structured-macro ac:name="code" ac:schema-version="1"><ac:parameter ac:name="language">js</ac:parameter>' +
    '<ac:plain-text-body><![CDATA[const ready = true;]]></ac:plain-text-body></ac:structured-macro>' +
    '<table data-table-width="960" data-layout="wide"><thead><tr><th><p>A</p></th></tr></thead><tbody><tr><td><p>B</p></td></tr></tbody></table>');
});

test('Data Center updates use v1 storage and optimistic concurrency', async t => {
  const page = { id: '2', title: 'old', version: { number: 4 } };
  const { call, requests } = await fixture(t, {}, [page, page, { id: '2' }]);
  await assert.rejects(call('update_page', { page_id: '2', title: 'new', content: '', expected_version: 3 }), /changed/);
  await call('update_page', { page_id: '2', title: 'new', content: '<ac:macro />', content_format: 'storage', expected_version: 4 });
  assert.deepEqual(requests.map(r => [r.method, r.path, r.auth]), [
    ['GET', '/confluence/rest/api/content/2', 'Bearer pat'],
    ['GET', '/confluence/rest/api/content/2', 'Bearer pat'],
    ['PUT', '/confluence/rest/api/content/2', 'Bearer pat'],
  ]);
  assert.deepEqual(requests.at(-1).body, {
    title: 'new', version: { number: 5 }, type: 'page', body: { storage: { representation: 'storage', value: '<ac:macro />' } },
  });
});

test('Space allowlist applies to search, direct IDs, parent IDs and space writes', async t => {
  const { call, requests } = await fixture(t, { CONFLUENCE_SPACES_FILTER: 'DOC,TEAM' }, [
    { results: [{ title: 'allowed', content: { id: '2', space: { key: 'DOC' } } },
      { title: 'other', content: { id: '3', space: { key: 'PRIVATE' } } }] },
    { id: '3', space: { key: 'PRIVATE' } }, { id: '3', space: { key: 'PRIVATE' } },
  ]);
  const search = await call('search', { query: 'type=page OR type=blogpost ORDER BY title', spaces_filter: '' });
  assert.equal(search.length, 1);
  assert.equal(search[0].id, '2');
  assert.equal(requests[0].query.cql, '(type=page OR type=blogpost) AND (space IN ("DOC", "TEAM")) ORDER BY title');
  await assert.rejects(call('delete_page', { page_id: '3' }), /CONFLUENCE_SPACES_FILTER/);
  await assert.rejects(call('create_page', { space_key: 'DOC', title: 't', content: '', parent_id: '3' }), /CONFLUENCE_SPACES_FILTER/);
  await assert.rejects(call('create_page', { space_key: 'PRIVATE', title: 't', content: '' }), /CONFLUENCE_SPACES_FILTER/);
  assert.ok(requests.every(r => r.method === 'GET'));
});

test('Confluence Cloud verifies the space owning a page before writing a v1 label', async t => {
  const { call, requests } = await fixture(t, { ...cloud, CONFLUENCE_SPACES_FILTER: 'DOC' }, [
    { id: '15', spaceId: '7' }, { id: '7', key: 'DOC' }, {}, { results: [] },
  ]);
  await call('add_label', { page_id: '15', name: 'tested' });
  assert.deepEqual(requests.map(r => r.path), [
    '/wiki/api/v2/pages/15', '/wiki/api/v2/spaces/7', '/wiki/rest/api/content/15/label', '/wiki/rest/api/content/15/label',
  ]);
  assert.deepEqual(requests.at(-2).body, { prefix: 'global', name: 'tested' });
});

test('Confluence Cloud and DC paginate children using their respective APIs', async t => {
  const response = { results: [{ id: '2' }], _links: { next: '/next' } };
  const dc = await fixture(t, {}, [response]);
  const children = await dc.call('get_page_children', { parent_id: '1', start: 3, limit: 5 });
  assert.equal(children.start_requested, 3);
  assert.deepEqual(children.results.map(row => row.id), ['2']);
  assert.deepEqual(dc.requests[0].query, { limit: '5', start: '3' });
  assert.equal(dc.requests[0].path, '/confluence/rest/api/content/1/child/page');
  const hosted = await fixture(t, cloud, [response]);
  await hosted.call('get_page_children', { parent_id: '1', cursor: 'next token' });
  assert.deepEqual(hosted.requests[0].query, { limit: '25', cursor: 'next token' });
  assert.equal(hosted.requests[0].path, '/wiki/api/v2/pages/1/direct-children');
});

test('Confluence registers write annotations and omits unconfigured instances', () => {
  assert.deepEqual(confluenceTools({}), []);
  const tools = confluenceTools({ ...cloud, CONFLUENCE_URL: 'https://example.atlassian.net/wiki' });
  const writes = tools.filter(t => t.write).map(t => t.name.replace('confluence_', '')).sort();
  for (const write of ['add_comment', 'add_inline_comment', 'add_label', 'create_page', 'delete_page', 'delete_attachment',
    'reply_to_comment', 'update_page', 'move_page', 'copy_page', 'create_page_from_template', 'set_page_restrictions']) {
    assert.ok(writes.includes(write), write);
  }
  assert.equal(writes.includes('check_content_permissions'), false);
  assert.throws(() => confluenceTools({ CONFLUENCE_URL: 'https://example.test' }), /credentials/);
});

test('Scoped queries retain quoted operators, reject malformed structure and escape values', () => {
  assert.equal(withScope('title ~ "(order by)" ORDER BY id', 'space="DOC"'), '(title ~ "(order by)") AND (space="DOC") ORDER BY id');
  assert.throws(() => withScope('type=page)', 'space="DOC"'), /parentheses/);
  assert.throws(() => withScope('title ~ "unterminated', 'space="DOC"'), /Unbalanced/);
  assert.equal(queryLiteral('a"b'), '"a\\"b"');
});

test('Cloud template creation refuses an unverified template', async t => {
  const { call, requests } = await fixture(t, { ...cloud, CONFLUENCE_SPACES_FILTER: 'DOC' }, [
    { templateId: '7', body: { storage: { value: '<p>private</p>' } } }, { results: [] },
  ]);
  await assert.rejects(call('create_page_from_template', { template_id: '7', title: 'new', space_key: 'DOC' }), /verify template/);
  assert.deepEqual(requests.map(r => [r.method, r.path]), [
    ['GET', '/wiki/rest/api/template/7'], ['GET', '/wiki/rest/api/template/page'],
  ]);
});

test('Cloud copying uses a destination space and Cloud move uses the position API', async t => {
  const { call, requests } = await fixture(t, cloud, [{ id: '3' }, { id: '3', title: 'Copy' }, { results: [] }, {},
    { id: '1', title: 'Moved' }, { results: [] }]);
  const copied = await call('copy_page', { source_page_id: '1', destination_space_key: 'ABC', new_title: 'Copy' });
  assert.equal(copied.page.title, 'Copy');
  assert.equal(requests[0].path, '/wiki/rest/api/content/1/copy');
  assert.deepEqual(requests[0].body, { pageTitle: 'Copy', destination: { type: 'space', value: 'ABC' },
    copyAttachments: true, copyPermissions: false, copyProperties: false, copyLabels: false });
  const moved = await call('move_page', { page_id: '1', target_parent_id: '2', position: 'above' });
  assert.equal(moved.page.title, 'Moved');
  assert.equal(requests[3].path, '/wiki/rest/api/content/1/move/before/2');
  assert.equal(requests[3].method, 'PUT');
});

test('Data Center page moves use the legacy action and verify the parent and space', async t => {
  const page = { id: '1', title: 'A', ancestors: [{ id: '2' }], space: { key: 'DOC' } };
  const { call, requests } = await fixture(t, {}, [{ space: { key: 'DOC' } }, {}, page, page, { results: [] }]);
  const moved = await call('move_page', { page_id: '1', target_parent_id: '2' });
  assert.equal(moved.page.space.key, 'DOC');
  assert.equal(requests[1].method, 'POST');
  assert.equal(requests[1].path, '/confluence/pages/movepage.action');
  assert.deepEqual(requests[1].query, { spaceKey: 'DOC', pageId: '1', targetId: '2', position: 'append' });
  assert.deepEqual(requests[2].query, { expand: 'space,ancestors' });
});

test('Cloud permission checks and analytics use read operations', async t => {
  const { call, requests } = await fixture(t, cloud, [{ hasPermission: true }, { count: 3 }]);
  assert.deepEqual(await call('check_content_permissions', { content_id: '9', user_identifier: 'abc', operation: 'read' }), { hasPermission: true });
  assert.equal(requests[0].path, '/wiki/rest/api/content/9/permission/check');
  assert.deepEqual(requests[0].body, { operation: 'read', subject: { type: 'user', identifier: 'abc' } });
  assert.equal((await call('get_page_views', { page_id: '9', include_title: false })).total_views, 3);
  assert.equal(requests[1].path, '/wiki/rest/api/analytics/content/9/views');
});

test('Data Center deletes attachments only after confirming the content type', async t => {
  const { call, requests } = await fixture(t, {}, [{ type: 'page' }, { type: 'attachment' }, {}]);
  await assert.rejects(call('delete_attachment', { attachment_id: '9' }), /not an attachment/);
  await call('delete_attachment', { attachment_id: '9' });
  assert.deepEqual(requests.map(r => r.method), ['GET', 'GET', 'DELETE']);
});

test('Section writes retain markup and use the version of the original storage read', async t => {
  const page = { id: '3', title: 'Title', version: { number: 4 }, body: { storage: {
    value: '<h2>One</h2><p>a</p><h2>Two</h2><ac:structured-macro ac:name="drawio"/>',
  } } };
  const { call, requests } = await fixture(t, cloud, [page, { id: '3', title: 'Title' }]);
  await call('update_page_section', { page_id: '3', heading_text: 'One', new_content: '<p>b</p>', content_format: 'storage' });
  assert.equal(requests[1].body.body.value, '<h2>One</h2><p>b</p><h2>Two</h2><ac:structured-macro ac:name="drawio"/>');
  assert.equal(requests[1].body.version.number, 5);
  assert.equal(requests[1].method, 'PUT');
});

test('Page diff checks the requested revisions and yields a unified Markdown diff', async t => {
  const version = (n, text) => ({ id: '3', title: 'Title', version: { number: n }, body: { storage: { value: '<p>' + text + '</p>' } } });
  const { call, requests } = await fixture(t, {}, [version(1, 'Before'), version(2, 'After')]);
  const result = await call('get_page_diff', { page_id: '3', from_version: 1, to_version: 2 });
  assert.match(result.diff, /-Before\n\+After/);
  assert.deepEqual(requests.map(r => r.query.version), ['1', '2']);
});
