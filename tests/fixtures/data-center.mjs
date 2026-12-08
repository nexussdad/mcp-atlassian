import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export async function localDataCenter(t, cloud = false) {
const files = await mkdtemp(join(tmpdir(), 'mcp-atlassian-compat-'));
await writeFile(join(files, 'upload.txt'), 'Test');
let labels=['existing'];
const requests=[];
const user = { name: 'fixture', key: 'fixture-key', displayName: 'Fixture User', emailAddress: 'fixture@example.test', active: true };
const status = { id: '2', name: 'In Progress', statusCategory: { id: 4, key: 'indeterminate', name: 'In Progress' } };
const pages = new Map();
let newPageId = 43;
const project = { key: 'OPS', id: '123', name: 'Operations', description: 'Operations project', projectTypeKey: 'software', lead: user };
const makePage = (id, title, html) => ({ id, title, type: 'page', space: { key: 'OPS', name: 'Operations' },
  body: { storage: { value: html } }, version: { number: 1 }, _links: { webui: '/display/OPS/' + encodeURIComponent(title) } });
pages.set('10', makePage('10', 'Parent', '<p>Parent content</p><h2>Details</h2><p>Old detail</p>'));
pages.set('42', { id: '42', title: 'Fixture page', space: { key: 'OPS', name: 'Operations' },
  body: { storage: { value: '<p>Hello viewer</p>' } }, version: { number: 3 } });
pages.set('77', makePage('77', 'Rich storage', '<h2>Release</h2><table><tbody><tr><th>Service</th><th>Status</th></tr><tr><td>Jira</td><td><ac:structured-macro ac:name="status"><ac:parameter ac:name="title">Ready</ac:parameter><ac:parameter ac:name="colour">Green</ac:parameter></ac:structured-macro></td></tr></tbody></table>' +
  '<ac:structured-macro ac:name="code"><ac:parameter ac:name="language">javascript</ac:parameter><ac:plain-text-body><![CDATA[if (ready) {\n  console.log("go");\n}]]></ac:plain-text-body></ac:structured-macro>' +
  '<ac:structured-macro ac:name="info"><ac:parameter ac:name="title">Release note</ac:parameter><ac:rich-text-body><p>Tested on <strong>Data Center</strong>.</p></ac:rich-text-body></ac:structured-macro>' +
  '<p>Preview: <ac:image ac:alt="Preview"><ri:attachment ri:filename="fixture.png"/></ac:image></p>'));
const linkType = { id: '4', name: 'Blocks', inward: 'is blocked by', outward: 'blocks' };
const sprint = { id: 8, originBoardId: 2, state: 'future', name: 'Fixture sprint', goal: 'Verify release',
  startDate: '2090-12-08T00:00:00Z', endDate: '2090-12-20T00:00:00Z' };
const fixtureIssue = { id: '9', key: 'OPS-2', self: 'http://127.0.0.1:1/jira/rest/api/2/issue/9', fields: { summary: 'Fixture issue',
  description: 'Hello *friend*', issuetype: { id: '8', name: 'Task', subtask: false }, status: { id: '1', name: 'Open' },
  labels: ['fixture'], priority: { id: '1', name: 'High' } } };
const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a1uoAAAAASUVORK5CYII=', 'base64');
const notes = Buffer.from('Fixture attachment\n');
const attachment = { id: '55', type: 'attachment', title: 'fixture.png', container: { id: '42', type: 'page' },
  extensions: { fileSize: image.length, mediaType: 'image/png' }, metadata: { mediaType: 'image/png' },
  _links: { download: '/download/attachments/42/fixture.png' } };
const fixture=(method,url,body)=>{
  const p=url.pathname.replace('/rest/api/3/', '/rest/api/2/');
  if (p === '/wpad.dat') return [200,
    `function FindProxyForURL(url, host) { return "PROXY 127.0.0.1:${server.address().port}"; }`,
    'application/x-ns-proxy-autoconfig'];
  if (cloud && p.endsWith('/changelog/bulkfetch')) return [200, { issueChangeLogs: [{ issueId: '9', changeHistories: [{
    id: '81', author: user, created: '2026-11-23T10:30:00+0000', items: [{ field: 'status', fieldtype: 'jira', fromString: 'Open', toString: 'Done' }],
  }] }] }];
  if (cloud && p.endsWith('/createmeta/DEST/issuetypes')) return [200, { values: [{ id: '29', name: 'Task', subtask: false }], total: 1 }];
  if (cloud && p.endsWith('/bulk/issues/move')) return [201, { taskId: '84' }];
  if (cloud && p.endsWith('/bulk/queue/84')) return [200, { status: 'COMPLETE', invalidOrInaccessibleIssueCount: 0, processedAccessibleIssues: ['9'] }];
  if (cloud && p.endsWith('/issue/9')) return [200, { id: '9', key: 'DEST-1', fields: { ...fixtureIssue.fields, project: { key: 'DEST', name: 'Destination' } } }];
  if (cloud && p.endsWith('/rest/api/template/page')) return [200, { results: [{ templateId: '7', name: 'Fixture template', templateType: 'page', description: 'Fixture description' }] }];
  if (cloud && p.endsWith('/rest/api/template/7')) return [200, { templateId: '7', name: 'Fixture template', templateType: 'page', description: 'Fixture description',
    body: { storage: { value: '<p>Template content</p>' } } }];
  if (cloud && p.endsWith('/api/v2/spaces')) return [200, { results: [{ id: '123', key: 'OPS', name: 'Operations' }] }];
  if (cloud && p.endsWith('/api/v2/pages') && method === 'POST') {
    const page = makePage('43', body.title, body.body.value);
    pages.set('43', page);
    return [200, page];
  }
  if (cloud && /\/api\/v2\/pages\/(\d+)$/.test(p)) return [200, pages.get(p.split('/').at(-1))];
  if (cloud && p.endsWith('/properties')) return [200, { results: [] }];
  if (cloud && p.endsWith('/analytics/content/42/views')) return [200, { count: 7, lastSeen: '2026-11-23T16:00:00Z' }];
  if (cloud && p.endsWith('/content/42/permission/check')) return [200, { hasPermission: true }];
  if (cloud && p.endsWith('/api/v2/spaces/123/permissions')) return [200, { results: [
    { id: '1', principal: { type: 'group', id: 'team' }, operation: { key: 'read', targetType: 'space' } },
  ] }];
  if (cloud && p.endsWith('/search/jql')) return [200, (body?.nextPageToken ?? url.searchParams.get('nextPageToken')) ? { issues: [{ ...fixtureIssue, id: '10', key: 'OPS-3' }] }
    : { issues: [fixtureIssue], nextPageToken: 'second' }];
  if (p.endsWith('/download/attachments/42/fixture.png') || p.endsWith('/secure/attachment/7/fixture.png')) return [200, image, 'image/png'];
  if (p.endsWith('/secure/attachment/8/notes.txt')) return [200, notes, 'text/plain'];
  if (p.endsWith('/wiki/rest/api/content/55')) return method === 'DELETE' ? [204, null] : [200, attachment];
  if (p.endsWith('/content/42/child/attachment')) return method === 'POST' ? [200, { results: [{ id: '56', type: 'attachment', title: 'upload.txt' }] }]
    : [200, { results: url.searchParams.get('filename') ? [] : [attachment], size: 1 }];
  if (p.endsWith('/content/42/version')) return [200, { results: [{ number: 3 }] }];
  if (p.endsWith('/issue/OPS-2/assignee')) return [204, null];
  if (p.endsWith('/api/2/user') && method === 'GET') return [200, user];
  if (p.endsWith('/api/2/issue') && method === 'POST') return [201, { id: '9', key: 'OPS-2' }];
  if (p.endsWith('/api/2/issue/bulk') && method === 'POST') return [201, { issues: [{ id: '9', key: 'OPS-2' }], errors: [] }];
  if (p.includes('/epic/OPS-7/issue') && method === 'POST') return [204, null];
  if (p.endsWith('/api/2/field')) return [200, [{ id: 'summary', name: 'Summary', schema: { type: 'string', system: 'summary' } },
    { id: 'customfield_10000', name: 'Region', custom: true, schema: { type: 'option', custom: 'com.atlassian.jira.plugin.system.customfieldtypes:select' } }]];
  if (p.endsWith('/api/2/project')) return [200, [project]];
  if (p.endsWith('/api/2/project/OPS')) return [200, project];
  if (p.endsWith('/api/2/project/OPS/components')) return [200, [{ id: '12', name: 'Infrastructure', description: 'Fixture component' }]];
  if (p.endsWith('/api/2/projects/picker')) return [200, { projects: [project] }];
  if (p.endsWith('/api/2/version') && method === 'POST') return [201, { id: '7', ...body, archived: false, released: false }];
  if (p.endsWith('/api/2/version/7')) return [200, { id: '7', name: 'compat-fixture', ...body }];
  if (p.endsWith('/agile/1.0/board')) return [200, { values: [{ id: 2, name: 'Fixture board', type: 'scrum', location: { projectKey: 'OPS' } }] }];
  if (p.endsWith('/agile/1.0/board/2/sprint')) return [200, { values: [sprint] }];
  if (p.endsWith('/agile/1.0/sprint') && method === 'POST' || p.endsWith('/agile/1.0/sprint/8')) return [200, { ...sprint, ...body }];
  if (p.endsWith('/agile/1.0/board/2/issue') || p.endsWith('/agile/1.0/sprint/8/issue')) return method === 'POST' ? [204, null] :
    [200, { startAt: 0, maxResults: 10, total: 1, issues: [fixtureIssue] }];
  if (p.endsWith('/api/2/search')) return [200, { startAt: 0, maxResults: 10, total: 1, issues: [fixtureIssue] }];
  if (p.endsWith('/api/2/issueLinkType')) return [200, { issueLinkTypes: [linkType] }];
  if (p.endsWith('/dev-status/1.0/issue/summary')) return [200, { summary: {} }];
  if (p.endsWith('/dev-status/1.0/issue/detail')) return [200, { detail: [] }];
  if (p.endsWith('/issue/OPS-2/comment') && method === 'POST' || p.endsWith('/issue/OPS-2/comment/14')) return [201,
    { id: '14', body: body?.body ?? 'First comment', created: '2026-11-23T11:00:00+0000', updated: '2026-11-23T12:00:00+0000', author: user }];
  if (p.endsWith('/issue/OPS-2/remotelink')) return method === 'POST' ? [201, { id: 15, self: '/rest/api/2/issue/OPS-2/remotelink/15' }]
    : [200, [{ id: 15, self: '/rest/api/2/issue/OPS-2/remotelink/15', object: { url: 'https://example.test/notes', title: 'Notes' } }]];
  if (p.endsWith('/issueLink') && method === 'POST' || p.endsWith('/issueLink/7') && method === 'DELETE') return [204, null];
  if (p.endsWith('/project/OPS/versions')) return [200,[{id:'7',name:'compat-fixture',released:false}]];
  if (p.endsWith('/createmeta/OPS/issuetypes')) {
    const second=url.searchParams.get('startAt')==='1';
    return [200,{values:[{id:second?'8':'7',name:second?'Fixture bug':'Task'}],total:2,maxResults:1,startAt:+second}];
  }
  if (p.endsWith('/createmeta/OPS/issuetypes/7')) return [200, { values: [{ fieldId: 'customfield_10000', name: 'Region', required: false,
    schema: { type: 'option', custom: 'com.atlassian.jira.plugin.system.customfieldtypes:select' }, allowedValues: [{ id: '1', value: 'East' }] }], total: 1 }];
  if (p.endsWith('/createmeta/OPS/issuetypes/8')) return [200,{values:[{fieldId:'summary',name:'Fixture title',required:true,schema:{type:'string'}}],total:1}];
  if (p.endsWith('/wiki/rest/api/search')) return [200, { totalSize: 1, results: [{ content: makePage('42', 'Fixture page', '<p>Fixture page</p>'),
    excerpt: '<p>Hello <strong>world</strong></p>', title: 'Fixture page', url: '/display/OPS/Fixture+page' }] }];
  if (p.endsWith('/group/confluence-users/member')) {
    if (url.searchParams.get('start') === '0') return [200, { results: [{ username: 'unrelated', displayName: 'Unrelated' }],
      _links: { next: '/rest/api/group/confluence-users/member?start=1' } }];
    return [200, { results: [{ username: 'fixture', displayName: 'Fixture User', profilePicture: { path: '/images/avatar.png' } }] }];
  }
  if (p.endsWith('/content/42/child/page')) return [200, { results: [makePage('10', 'Parent', '<p>Parent content</p>')] }];
  if (p.endsWith('/content/42/history')) return [200, { lastUpdated: { number: pages.get('42').version.number } }];
  if (p.endsWith('/content/42/restriction/byOperation')) return [200, { read: { restrictions: { user: { results: [{ username: 'fixture' }] },
    group: { results: [{ name: 'confluence-users' }] } } } }];
  if (p.endsWith('/content/42/restriction') && method === 'PUT') return [200, {}];
  if (p.endsWith('/pages/movepage.action')) {
    const moved = pages.get(url.searchParams.get('pageId'));
    if (!moved) return [404, {}];
    const target = pages.get(url.searchParams.get('targetId'));
    moved.space.key = url.searchParams.get('spaceKey');
    moved.ancestors = target ? [{ id: target.id, title: target.title }] : [];
    return [200, {}];
  }
  if (p.endsWith('/content/14')) return [200, { id: '14', type: 'comment', container: { id: '42', type: 'page' } }];
  if (p.endsWith('/wiki/rest/api/content') && method === 'POST') {
    if (body.type === 'comment') return [200, { id: '14', body: { view: { value: '<p>Fixture comment</p>' } } }];
    const id = String(newPageId++);
    const page = makePage(id, body.title, body.body.storage.value);
    pages.set(id, page);
    return [200, page];
  }
  const pageId = /\/content\/(\d+)$/.exec(p)?.[1];
  if (pageId && pages.has(pageId)) {
    const page = pages.get(pageId);
    if (method === 'DELETE') return [204, null];
    if (method === 'PUT') {
      const updated = { ...page, title: body.title, body: body.body, version: body.version };
      pages.set(pageId, updated);
      return [200, updated];
    }
    if (url.searchParams.has('version')) {
      const number = Number(url.searchParams.get('version'));
      return [200, { ...page, version: { number }, body: { storage: { value: number === 1 ? '<p>Before</p>' : '<p>After</p>' } } }];
    }
    return [200, page];
  }
  if (p.endsWith('/content/42/child/comment')) return [200,{results:[
    {id:'12',body:{view:{value:'<p>Fixture footer</p>'}}},
    {id:'13',body:{view:{value:'<p>Fixture inline</p>'}},extensions:{location:'inline',inlineProperties:{originalSelection:'Fixture selection'}}}
  ]}];
  if (p.endsWith('/content/10/history')) return [200, { lastUpdated: { number: pages.get('10').version.number } }];
  if (p.endsWith('/backlog/issue')&&method==='POST') return [204,null];
  if (p.endsWith('/content/42/label')) {
    if (method==='POST') labels.push(...(Array.isArray(body)?body:[body]).map(r=>r.name));
    return [200,{results:labels.map((name,i)=>({id:String(i),prefix:'global',name}))}];
  }
  if (p.endsWith('/issue/OPS-2')) {
    if (method === 'DELETE') return [204, null];
    if (url.searchParams.get('fields')?.includes('attachment')) {
      const base = `http://127.0.0.1:${server.address().port}/jira/secure/attachment/`;
      return [200, { ...fixtureIssue, fields: { ...fixtureIssue.fields, attachment: [
        { id: '7', filename: 'fixture.png', size: image.length, mimeType: 'image/png', content: base + '7/fixture.png' },
        { id: '8', filename: 'notes.txt', size: notes.length, mimeType: 'text/plain', content: base + '8/notes.txt' },
      ] } }];
    }
    return [200, fixtureIssue];
  }
  if (p.endsWith('/issue/OPS-7')) return [200, { id: '7', key: 'OPS-7', fields: { summary: 'Fixture epic', issuetype: { id: '54', name: 'Epic' } } }];
  if (p.endsWith('/issue/OPS-8')) return [200, { id: '8', key: 'OPS-8', fields: {
    created: '2026-11-23T09:00:00.000+0000', updated: '2026-11-23T16:00:00.000+0000',
    duedate: '2026-11-23', resolutiondate: '2026-11-23T16:00:00.000+0000', status: { name: 'Done' },
  }, changelog: { histories: [
    { id: '81', author: user, created: '2026-11-23T10:30:00.000+0000', items: [{ field: 'status', fromString: 'Open', toString: 'In Progress' }] },
    { id: '82', author: user, created: '2026-11-23T16:00:00.000+0000', items: [{ field: 'status', fromString: 'In Progress', toString: 'Done' }] },
  ] } }];
  if (p.endsWith('/api/2/status')) return [200, [status]];
  if (p.endsWith('/issue/OPS-2/worklog')) {
    const startAt = Number(url.searchParams.get('startAt'));
    const worklog = { id: String(startAt + 1), comment: 'Worked', created: '2026-11-25T10:00:00.000+0000',
      updated: '2026-11-25T10:00:00.000+0000', started: '2026-11-25T09:00:00.000+0000', timeSpent: '30m',
      timeSpentSeconds: 1800, author: { displayName: 'Fixture User', name: 'fixture' } };
    return method === 'POST' ? [201, { ...worklog, timeSpent: '1h 30m', timeSpentSeconds: body.timeSpentSeconds }]
      : [200, { startAt, maxResults: 1, total: 2, worklogs: startAt < 2 ? [worklog] : [] }];
  }
  if (p.endsWith('/issue/OPS-2/watchers')) return method === 'GET'
    ? [200, { self: '/rest/api/2/issue/OPS-2/watchers', watchCount: 1, isWatching: true, watchers: [user] }] : [204, null];
  if (p.endsWith('/issue/OPS-2/transitions')) return [200, { transitions: [{ id: '3', name: 'Start', to: status,
    hasScreen: true, isConditional: false, fields: { customfield_123: { name: 'Priority', required: true, schema: { type: 'option' },
      allowedValues: [{ id: '7', value: 'High' }] }, labels: { name: 'Labels', required: false } }, isGlobal: true }] }];
  if (p.endsWith('/myself')) return [200, { ...user, groups: { size: 1, items: [{ name: 'jira-users' }] }, applicationRoles: { size: 0 } }];
  if (p.endsWith('/user/assignable/search')) return [200, [user]];
  const queue = { id: 47, name: 'Fixture queue', issueCount: 1, jql: 'project = OPS', fields: ['summary'] };
  if (p.endsWith('/servicedesk/4/queue/47')) return [200, queue];
  if (p.endsWith('/servicedesk/4/queue')) return [200, { start: 0, limit: 50, size: 1, isLastPage: true, values: [queue] }];
  if (p.endsWith('/servicedesk/4/queue/47/issue')) return [200, { start: 0, limit: 1, size: 1, isLastPage: true,
    values: [{ id: '9', key: 'OPS-2', fields: { summary: 'Fixture issue' } }] }];
  if (p.endsWith('/servicedeskapi/servicedesk')) return [200, { isLastPage: true,
    values: [{ id: 4, projectId: 123, projectKey: 'OPS', projectName: 'Operations' }] }];
  if (p.endsWith('/servicedesk/4/requesttype')) return [200, { start: 0, limit: 50, size: 1, isLastPage: true,
    values: [{ id: 23, name: 'Request help', issueTypeId: 8, groupIds: ['10'], description: 'Fixture request', helpText: 'Ask for help' }] }];
  if (p.endsWith('/servicedesk/4/requesttype/23/field')) return [200, { canRaiseOnBehalfOf: false, canAddRequestParticipants: true,
    requestTypeFields: [
      { fieldId: 'summary', name: 'Summary', visible: true, required: true, jiraSchema: { type: 'string' } },
      { fieldId: 'customfield_4', name: 'Region', required: false, jiraSchema: { type: 'option' }, validValues: [{ value: '23', label: 'East' }] },
    ] }];
  if (p.endsWith('/servicedeskapi/request') && method === 'POST') return [201, { issueId: 9, issueKey: 'OPS-2',
    _links: { web: '/servicedesk/customer/portal/4/OPS-2' }, requestFieldValues: body.requestFieldValues }];
  if (p.endsWith('/rest/api/content') && url.searchParams.get('spaceKey') === 'OPS') {
    if (!url.searchParams.has('start') || url.searchParams.get('start') === '0') return [200, {
      results: [{ id: '10', title: 'Parent', extensions: { position: '2' }, ancestors: [] }],
      _links: { next: '/rest/api/content?spaceKey=OPS&start=1' },
    }];
    return [200, { results: [{ id: '11', title: 'Child', extensions: { position: 4 }, ancestors: [{ id: '10' }] }] }];
  }
  return [404,{message:'Fixture not found'}];
};
const server=createServer(async(req,res)=>{
 const chunks=[];for await(const c of req)chunks.push(c);
 const body=chunks.length && !req.headers['content-type']?.startsWith('multipart/form-data') ? JSON.parse(Buffer.concat(chunks).toString()):null;
 const url=new URL(req.url,'http://127.0.0.1');
 const [status,result,contentType='application/json']=fixture(req.method,url,body);
 requests.push({method:req.method,path:req.url,body,status});
 res.writeHead(status,{'Content-Type':contentType}).end(contentType === 'application/json' && result ? JSON.stringify(result) : result ?? undefined);
});
server.listen(0,'127.0.0.1');
await once(server,'listening');
const port=server.address().port;
const env={JIRA_URL:`http://127.0.0.1:${port}/jira`,JIRA_PERSONAL_TOKEN:'fixture',CONFLUENCE_URL:`http://127.0.0.1:${port}/wiki`,CONFLUENCE_PERSONAL_TOKEN:'fixture',TOOLSETS:'all',NO_PROXY:'127.0.0.1',ATLASSIAN_RETRY_TOTAL:'0',MCP_ATLASSIAN_FILES_DIR:files,TZ:'UTC'};
if (cloud) {
  env.HTTP_PROXY = `http://127.0.0.1:${port}`;
  env.HTTPS_PROXY = env.HTTP_PROXY;
  for (const [product, context] of [['JIRA', 'jira'], ['CONFLUENCE', 'wiki']]) {
    env[product + '_URL'] = 'http://compat-fixture.atlassian.net/' + context;
    env[product + '_USERNAME'] = 'fixture';
    env[product + '_API_TOKEN'] = 'fixture';
    delete env[product + '_PERSONAL_TOKEN'];
  }
}
t.after(async () => { server.close(); server.closeAllConnections(); await rm(files, { recursive: true, force: true }); });
 return { env, requests, origin: "http://127.0.0.1:" + port, files };
}
export const probes=[
 ['jira_get_project_versions',{project_key:'OPS'}],
 ['jira_get_project_issue_types',{project_key:'OPS'}],
 ['jira_get_create_fields',{project_key:'OPS',issue_type_id:'8'}],
 ['jira_move_issues_to_backlog',{issue_keys:'OPS-2,OPS-3'}],
 ['confluence_get_labels',{page_id:'42'}],
 ['confluence_add_label',{page_id:'42',name:'reviewed'}],
 ['confluence_get_comments',{page_id:'42'}],
 ['confluence_get_inline_comments',{page_id:'42'}],
 ['confluence_get_labels',{page_id:'404'}],
 ['jira_get_project_versions',{project_key:'!'}],
 ['jira_get_issue',{issue_key:'OPS-2',comment_limit:0}],
 ['confluence_get_page',{page_id:'42'}],
 ['confluence_get_page',{ page_id: '77' }],
 ['jira_get_worklog', { issue_key: 'OPS-2' }],
 ['jira_add_worklog', { issue_key: 'OPS-2', time_spent: '1h 30m', original_estimate: '4h', remaining_estimate: '2h' }],
 ['jira_get_transitions', { issue_key: 'OPS-2', expand_fields: true }],
 ['jira_get_issue_watchers', { issue_key: 'OPS-2' }],
 ['jira_add_watcher', { issue_key: 'OPS-2', user_identifier: 'fixture' }],
 ['jira_remove_watcher', { issue_key: 'OPS-2', username: 'fixture' }],
 ['jira_search_assignable_users', { query: 'Fixture', project_key: 'OPS' }],
 ['jira_get_user_profile', { user_identifier: 'me', expand: 'groups,applicationRoles' }],
 ['jira_get_issue_dates', { issue_key: 'OPS-8' }],
 ['jira_get_issue_sla', { issue_key: 'OPS-8', include_raw_dates: true, metrics: 'cycle_time,lead_time,time_in_status,due_date_compliance,resolution_time,first_response_time' }],
 ['jira_get_service_desk_for_project', { project_key: 'OPS' }],
 ['jira_get_service_desk_queues', { service_desk_id: '4' }],
 ['jira_get_queue_issues', { service_desk_id: '4', queue_id: '47', limit: 1 }],
 ['jira_get_request_types', { service_desk_id: '4' }],
 ['jira_get_request_type_fields', { service_desk_id: '4', request_type_id: '23' }],
 ['jira_create_customer_request', { service_desk_id: '4', request_type_id: '23', request_field_values: '{"summary":"Test","customfield_4":"East"}' }],
 ['confluence_get_space_page_tree', { space_key: 'OPS', limit: 2 }],
 ['confluence_get_space_page_tree', { space_key: 'OPS', limit: 1 }],
 ['jira_search', { jql: 'project = OPS', fields: 'summary,status' }],
 ['jira_get_project_issues', { project_key: 'OPS' }],
 ['jira_search_fields', { keyword: 'Region' }],
 ['jira_get_project_components', { project_key: 'OPS' }],
 ['jira_get_all_projects', {}],
 ['jira_search_projects', { query: 'Operations' }],
 ['jira_get_link_types', {}],
 ['jira_add_comment', { issue_key: 'OPS-2', body: 'First comment' }],
 ['jira_edit_comment', { issue_key: 'OPS-2', comment_id: '14', body: 'Updated comment' }],
 ['jira_create_remote_issue_link', { issue_key: 'OPS-2', url: 'https://example.test/notes', title: 'Notes' }],
 ['jira_create_issue_link', { link_type: 'Blocks', inward_issue_key: 'OPS-2', outward_issue_key: 'OPS-3' }],
 ['jira_remove_issue_link', { link_id: '7' }],
 ['confluence_search', { query: 'Fixture page' }],
 ['confluence_search_user', { query: 'Fixture' }],
 ['confluence_get_page_children', { parent_id: '42', include_content: true }],
 ['confluence_get_page_history', { page_id: '42', version: 1 }],
 ['confluence_get_page_diff', { page_id: '42', from_version: 1, to_version: 2 }],
 ['confluence_get_page_views', { page_id: '42' }],
 ['confluence_get_page_restrictions', { page_id: '42' }],
 ['confluence_set_page_restrictions', { page_id: '42', read_users: ['fixture'] }],
 ['confluence_create_page', { space_key: 'OPS', title: 'New fixture page', content: '<p>New</p>', content_format: 'storage' }],
 ['confluence_update_page', { page_id: '42', title: 'Updated page', content: '<p>Updated</p>', content_format: 'storage' }],
 ['confluence_copy_page', { source_page_id: '42', destination_space_key: 'OPS', new_title: 'Fixture copy' }],
 ['confluence_move_page', { page_id: '42', target_parent_id: '10', target_space_key: 'OPS' }],
 ['confluence_add_comment', { page_id: '42', body: 'Fixture comment' }],
 ['confluence_delete_page', { page_id: '42' }],
 ['jira_get_agile_boards', { project_key: 'OPS' }],
 ['jira_get_sprints_from_board', { board_id: '2' }],
 ['jira_get_board_issues', { board_id: '2', jql: 'project = OPS', fields: 'summary,status' }],
 ['jira_get_sprint_issues', { sprint_id: '8', fields: 'summary,status' }],
 ['jira_create_sprint', { board_id: '2', name: 'Fixture sprint', start_date: '2090-12-08T00:00:00Z', end_date: '2090-12-20T00:00:00Z' }],
 ['jira_update_sprint', { sprint_id: '8', goal: 'Updated goal' }],
 ['jira_add_issues_to_sprint', { sprint_id: '8', issue_keys: 'OPS-2, OPS-3' }],
 ['jira_create_version', { project_key: 'OPS', name: 'v1' }],
 ['jira_batch_create_versions', { project_key: 'OPS', versions: '[{}, {"name":"v2"}]' }],
 ['jira_update_version', { version_id: '7', released: true }],
 ['jira_get_project_fields', { project_key: 'OPS' }],
 ['jira_get_field_options', { field_id: 'customfield_10000', project_key: 'OPS', issue_type: 'Task', values_only: true }],
 ['jira_create_issue', { project_key: 'OPS', summary: 'Fixture issue', issue_type: 'Task' }],
 ['jira_batch_create_issues', { issues: '[{"project_key":"OPS","summary":"Fixture issue","issue_type":"Task"}]' }],
 ['jira_update_issue', { issue_key: 'OPS-2', fields: '{"summary":"Fixture issue"}' }],
 ['jira_assign_issue', { issue_key: 'OPS-2', assignee: 'fixture' }],
 ['jira_transition_issue', { issue_key: 'OPS-2', transition_id: '3' }],
 ['jira_link_to_epic', { issue_key: 'OPS-2', epic_key: 'OPS-7' }],
 ['jira_get_issue_proforma_forms', { issue_key: 'OPS-2' }],
 ['jira_get_proforma_form_details', { issue_key: 'OPS-2', form_id: '00c0ffee-a457-4e2b-baa5-acde00887766' }],
 ['jira_update_proforma_form_answers', { issue_key: 'OPS-2', form_id: '00c0ffee-a457-4e2b-baa5-acde00887766', answers: [{ questionId: '1', value: 'test' }] }],
 ['jira_get_project_epic_hierarchy', { project_key: 'OPS' }],
 ['jira_get_cross_project_dependencies', { project_key: 'OPS' }],
 ['jira_get_issue_development_info', { issue_key: 'OPS-2' }],
 ['jira_get_issues_development_info', { issue_keys: 'OPS-2' }],
 ['jira_download_attachments', { issue_key: 'OPS-2' }],
 ['jira_get_issue_images', { issue_key: 'OPS-2' }],
 ['jira_delete_issue', { issue_key: 'OPS-2' }],
 ['confluence_get_attachments', { content_id: '42' }],
 ['confluence_download_attachment', { attachment_id: '55' }],
 ['confluence_download_content_attachments', { content_id: '42' }],
 ['confluence_get_page_images', { content_id: '42' }],
 ['confluence_upload_attachment', { content_id: '42', filename: 'upload.txt', content_base64: 'VGVzdA==' }],
 ['confluence_delete_attachment', { attachment_id: '55' }],
 ['confluence_upload_attachments', { content_id: '42', file_paths: 'upload.txt' }],
 ['confluence_reply_to_comment', { comment_id: '14', body: 'Fixture reply' }],
 ['confluence_add_inline_comment', { page_id: '42', body: 'Fixture inline', text_selection: 'Updated' }],
 ['confluence_update_page_section', { page_id: '10', heading_text: 'Details', new_content: '<p>New detail</p>', content_format: 'storage' }],
 ['confluence_list_page_templates', {}],
 ['confluence_get_page_template', { template_id: '7' }],
 ['confluence_create_page_from_template', { space_key: 'OPS', title: 'Fixture template', template_id: '7' }],
 ['confluence_check_content_permissions', { content_id: '42', user_identifier: 'fixture', operation: 'read' }],
 ['confluence_get_space_permissions', { space_id: '123' }],
 ['confluence_create_page', { space_key: 'OPS', title: 'Rich Markdown', enable_heading_anchors: true, table_layout: 'wide',
   content: '## Release\n\n- [x] **Prepare**\n- [ ] Publish\n\n![Preview](fixture.png)\n\n```javascript\nconst ready = true;\n```\n\n| A |\n| --- |\n| B |' }],
];

export function probeKey(name, args) {
  if (args.project_key === '!') return name + ' invalid';
  if (args.page_id === '404') return name + ' 404';
  if (args.page_id === '77') return name + ' rich storage';
  if (args.title === 'Rich Markdown') return name + ' rich Markdown';
  if (args.limit === 1 && name === 'confluence_get_space_page_tree') return name + ' truncated';
  return name;
}

export function resultBlocks(result) {
  return result.content.map(block => {
    if (block.type !== 'text') return block;
    try { return { ...block, text: JSON.parse(block.text) }; } catch { return block; }
  });
}

export const cloudProbes = [
  ['jira_get_issue', { issue_key: 'OPS-2', fields: 'summary,description,status' }],
  ['jira_search', { jql: 'project = OPS', fields: 'summary,status' }],
  ['jira_batch_get_changelogs', { issue_ids_or_keys: 'OPS-2', fields: 'status' }],
  ['jira_move_issue', { issue_key: 'OPS-2', target_project_key: 'DEST' }],
  ['confluence_get_page', { page_id: '42' }],
  ['confluence_list_page_templates', {}],
  ['confluence_get_page_template', { template_id: '7' }],
  ['confluence_create_page_from_template', { template_id: '7', space_key: 'OPS', title: 'From template' }],
  ['confluence_get_page_views', { page_id: '42', include_title: false }],
  ['confluence_check_content_permissions', { content_id: '42', user_identifier: 'fixture', operation: 'read' }],
  ['confluence_get_space_permissions', { space_id: '123' }],
];
