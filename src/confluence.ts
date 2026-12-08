import { productService } from "./auth.js";
import { confluenceMediaTools, readConfinedFile } from "./media.js";
import { marked } from 'marked';
import TurndownService from 'turndown';
import { timestamp } from './jira-models.js';
import { z } from 'zod';
import { ApiError, segment, type Tool } from './core.js';
import { replaceSection, pageDiff } from './confluence-content.js';
import { queryLiteral, withScope } from './query-scope.js';

const name = z.string().min(1);
const id = z.string().regex(/^[0-9]+$/, 'Expected a numeric Confluence ID');
const limit = z.number().int().min(1).max(100).default(25);
const cursor = z.string().min(1).optional().describe('Cloud pagination cursor');
const start = z.number().int().nonnegative().default(0).describe('Data Center starting offset');
const format = z.enum(['markdown', 'wiki', 'storage', 'xhtml']).default('markdown');
const markdown = new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced' });
type Query = Record<string, string | number | boolean | undefined>;
type Item = Record<string, any>;

const escapeXml = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function storageBody(value: string, format: string, anchors = false, tableLayout?: string) {
  if (format !== 'markdown') {
    if (!['wiki', 'storage', 'xhtml'].includes(format)) throw new Error('Unsupported Confluence content_format.');
    return { representation: format === 'wiki' ? 'wiki' : 'storage', value };
  }
  let html = marked.parse(value, { async: false })
    .replace(/<input\s+([^>]*?)\s*\/?\s*>/gi, (_, input) => /\bchecked\b/.test(input) ? '☑' : '☐')
    .replace(/<(br|hr|img)(\b[^>]*?)(?<!\/)\s*>/gi, '<$1$2 />')
    .replace(/&(?!#\d+;|#x[\da-f]+;|[a-z][a-z\d]+;)/gi, '&amp;');
  if (anchors) {
    const counters = new Map<string, number>();
    html = html.replace(/<(h[1-6])>([\s\S]+?)<\/\1>/g, (heading, _tag, title) => {
      const anchor = markdown.turndown(title).toLowerCase().trim().replace(/[^\p{L}\p{N}\s-]/gu, '').replace(/\s+/g, '-');
      const counter = counters.get(anchor) ?? 0;
      counters.set(anchor, counter + 1);
      return '<ac:structured-macro ac:name="anchor"><ac:parameter ac:name="">' +
        escapeXml(anchor + (counter ? '-' + counter : '')) + '</ac:parameter></ac:structured-macro>' + heading;
    });
  }
  if (tableLayout) {
    if (!['full-width', 'wide', 'default', 'center'].includes(tableLayout)) throw new Error('Invalid Confluence table_layout.');
    html = html.replace(/<table>/g, '<table data-layout="' + tableLayout + '">');
  }
  return { representation: 'storage', value: html };
}

function pageId(reference: string): string {
  if (/^\d+$/.test(reference)) return reference;
  const url = new URL(reference, 'https://confluence.invalid');
  const numeric = url.pathname.match(/\/pages\/(\d+)(?:\/|$)/)?.[1] ?? url.searchParams.get('pageId');
  if (numeric && /^\d+$/.test(numeric)) return numeric;
  const tiny = url.pathname.match(/\/x\/([\w-]{1,11})\/?$/)?.[1];
  if (tiny) {
    const b64 = tiny.replaceAll('-', '/').replaceAll('_', '+').padEnd(11, 'A');
    const bytes = Buffer.from(b64, 'base64');
    const value = bytes.readBigUInt64LE();
    const canonical = bytes.toString('base64').replace(/=+$/, '').replace(/A+$/, '')
      .replaceAll('/', '-').replaceAll('+', '_');
    if (value > 0n && tiny === canonical) return value.toString();
  }
  throw new Error('Expected a numeric Confluence page ID or page URL');
}

function results(data: Item): Item[] {
  if (!Array.isArray(data?.results)) throw new Error('Invalid Confluence collection response');
  return data.results;
}

function pageModel(page: Item, url: string, asMarkdown: boolean, includeContent: boolean) {
  const storage = page.body?.storage?.value ?? page.body?.view?.value;
  const base = url.replace(/\/$/, '');
  let link = base + '/pages/viewpage.action?pageId=' + encodeURIComponent(page.id ?? '');
  if (page._links?.webui) link = /^https?:\/\//i.test(page._links.webui) ? page._links.webui
    : base.endsWith('/wiki') && page._links.webui.startsWith('/wiki/') ? new URL(page._links.webui, url).href
    : base + '/' + page._links.webui.replace(/^\/+/, '');
  return {
    id: String(page.id ?? ''), title: page.title ?? '', type: page.type ?? 'page',
    created: timestamp(page.createdAt ?? page.history?.createdDate), updated: timestamp(page.version?.createdAt ?? page.version?.when),
    url: link, subtype: page.subtype,
    space: page.space && { key: page.space.key, name: page.space.name },
    author: page.history?.createdBy?.displayName,
    version: page.version?.number, version_author: page.version?.by?.displayName, version_date: page.version?.when ?? page.version?.createdAt,
    attachments: (page.children?.attachment?.results ?? []).map((a: Item) => ({
      id: String(a.id), title: a.title, media_type: a.metadata?.mediaType ?? a.extensions?.mediaType,
      file_size: a.extensions?.fileSize, download_url: a._links?.download,
    })),
    ancestors: page.ancestors?.length ? page.ancestors.map((a: Item) => ({ id: a.id, title: a.title })) : undefined,
    emoji: page.emoji, page_width: page.page_width,
    ...(includeContent && typeof storage === 'string' && storage ? {
      content: { format: asMarkdown ? 'markdown' : 'storage', value: asMarkdown ? markdown.turndown(storage) : storage },
    } : {}),
  };
}

function commentModel(c: Item) {
  const html = c.body?.view?.value ?? c.body?.storage?.value ?? '';
  return {
    id: String(c.id ?? ''), body: markdown.turndown(html),
    created: timestamp(c.history?.createdDate ?? c.createdAt),
    updated: timestamp(c.version?.when ?? c.version?.createdAt),
    title: c.title, author: c.history?.createdBy?.displayName ?? c.version?.by?.displayName,
    parent_comment_id: c.parentCommentId ?? c.ancestors?.at(-1)?.id,
    location: c.extensions?.location, marker_ref: c.extensions?.inlineProperties?.markerRef,
    original_selection: c.extensions?.inlineProperties?.originalSelection ?? c.inlineCommentProperties?.textSelection,
    resolution_status: c.extensions?.resolution?.status ?? c.resolutionStatus,
  };
}

export function confluenceTools(env: NodeJS.ProcessEnv): Tool[] {
  const service = productService(env, "CONFLUENCE");
  if (!service) return [];
  const { cloud, api } = service;
  const describePage = (page: Item, asMarkdown = true, includeContent = true) =>
    pageModel(page, service.url, asMarkdown, includeContent);
  const content = 'rest/api/content';
  const pages = cloud ? 'api/v2/pages' : content;
  const byId = (value: string) => pages + '/' + segment(value);
  const keys = (raw?: string) => (raw ?? '').split(',').map(k => k.trim()).filter(Boolean);
  const allowed = new Set(keys(env.CONFLUENCE_SPACES_FILTER).map(k => k.toUpperCase()));
  const pageQuery = cloud ? { 'body-format': 'storage' } : { expand: 'body.storage,version,space,children.attachment,history' };
  const get = (path: string, query?: Query) => api.request(path, { query });
  const post = (path: string, body: unknown) => api.request(path, { method: 'POST', body });

  function assertSpace(key: unknown): void {
    if (allowed.size && (typeof key !== 'string' || !allowed.has(key.toUpperCase()))) {
      throw new Error('Content is outside CONFLUENCE_SPACES_FILTER or its space could not be verified');
    }
  }

  async function spaceId(key: string): Promise<string> {
    assertSpace(key);
    const data = await get('api/v2/spaces', { keys: key });
    const found = results(data).find(s => s.key === key);
    if (!found?.id) throw new Error('Confluence space was not found');
    return String(found.id);
  }

  async function checkPage(page: Item): Promise<void> {
    if (!allowed.size) return;
    const space = cloud && page.spaceId ? await get('api/v2/spaces/' + segment(String(page.spaceId))) : page.space;
    assertSpace(space?.key);
  }

  async function ensurePage(value: string): Promise<void> {
    if (!allowed.size) return;
    if (cloud && value.startsWith('att')) {
      const attachment = await get('api/v2/attachments/' + segment(value));
      const container = attachment.pageId ?? attachment.blogPostId;
      if (!container) throw new Error('Cannot resolve attachment space.');
      await checkPage(await get((attachment.blogPostId ? 'api/v2/blogposts/' : pages + '/') + segment(container)));
    } else await checkPage(await get(byId(value), cloud ? {} : { expand: 'space' }));
  }

  async function collection(path: string, args: Item, query: Query = {}) {
    if (cloud && args.start) throw new Error('Use cursor to paginate Confluence Cloud');
    if (!cloud && args.cursor) throw new Error('Use start to paginate Confluence Data Center');
    return get(path, { ...query, limit: args.limit, ...(cloud ? { cursor: args.cursor } : { start: args.start }) });
  }

  const tools: Tool[] = [];
  function tool(action: string, description: string, input: z.ZodRawShape, run: Tool['run'], write = false) {
    tools.push({ name: 'confluence_' + action, description, input, write, run });
  }

  tool('search', 'Search Confluence content by CQL or plain text.', {
    query: name, limit: z.number().int().min(1).max(50).default(10), spaces_filter: z.string().optional(), start,
  }, async a => {
    let cql = /[=~<>]|\bIN\s*\(|\bIS\s+(?:NOT\s+)?EMPTY\b|\bORDER\s+BY\b/i.test(a.query) ? a.query : 'text ~ ' + queryLiteral(a.query);
    for (const scope of [[...allowed], keys(a.spaces_filter)]) {
      if (scope.length) cql = withScope(cql, 'space IN (' + scope.map(queryLiteral).join(', ') + ')');
    }
    const data = await get('rest/api/search', { cql, limit: a.limit, start: a.start, expand: 'content.space,content.version' });
    return results(data).filter(row => !allowed.size || allowed.has(String(row.content?.space?.key ?? row.space?.key ?? '').toUpperCase()))
      .map(row => ({ id: row.content?.id ?? row.space?.id, title: row.title, type: row.content?.type ?? row.entityType,
        url: row.url, excerpt: row.excerpt, space: row.content?.space?.key ?? row.space?.key }));
  });

  tool('search_user', cloud ? 'Search Cloud users by display name or a user CQL expression.'
    : 'Find matching users within a Data Center group by display name or username.', {
    query: name, limit, group_name: name.default('confluence-users'), start,
  }, async a => {
    if (cloud) {
      const cql = /\buser\./i.test(a.query) ? a.query : 'user.fullname ~ ' + queryLiteral(a.query);
      return get('rest/api/search/user', { cql, limit: a.limit, start: a.start });
    }
    const term = (a.query.match(/^user\.fullname\s*~\s*"([^"]+)"$/i)?.[1] ?? a.query).toLowerCase();
    const matches: Item[] = [];
    let offset = a.start;
    let more = false;
    for (let batch = 0; batch < 20; batch++) {
      const response = await get('rest/api/group/' + segment(a.group_name) + '/member', { start: offset, limit: 100 });
      const members = results(response);
      for (let i = 0; i < members.length; i++) {
        const user = members[i];
        if ([user.username, user.displayName].some(text => typeof text === 'string' && text.toLowerCase().includes(term))) {
          matches.push(user);
        }
        if (matches.length === a.limit) {
          return { results: matches, next_start: i + 1 < members.length || response._links?.next ? offset + i + 1 : null };
        }
      }
      offset += members.length;
      more = members.length > 0 && Boolean(response._links?.next);
      if (!more) break;
    }
    return { results: matches, next_start: more ? offset : null };
  });

  tool('get_page', 'Read a page by ID, URL, tiny link, or exact title and space key.', {
    page_id: name.optional(), space_key: name.optional(), title: name.optional(),
    include_metadata: z.boolean().default(true), convert_to_markdown: z.boolean().default(true),
  }, async a => {
    let page: Item;
    if (a.page_id) page = await get(byId(pageId(a.page_id)), pageQuery);
    else {
      if (!a.title || !a.space_key) throw new Error('Provide page_id or both title and space_key');
      assertSpace(a.space_key);
      const q: Query = cloud ? { 'space-id': await spaceId(a.space_key) } : { spaceKey: a.space_key, type: 'page' };
      const found = results(await get(pages, { ...pageQuery, ...q, title: a.title }))
        .find(item => item.title === a.title && (!cloud || String(item.spaceId) === q['space-id']));
      if (!found) throw new Error('Page not found');
      page = found;
    }
    await checkPage(page);
    const metadata = describePage(await withPageProperties(page), a.convert_to_markdown);
    return a.include_metadata ? { metadata } : { content: { value: metadata.content?.value ?? '' } };
  });

  tool('get_page_children', 'List one page of immediate children, including folders on Cloud.', {
    parent_id: id, limit, start, cursor, include_content: z.boolean().default(false),
    include_folders: z.boolean().default(true), convert_to_markdown: z.boolean().default(true),
    expand: name.optional().describe('Data Center content expansions'),
  }, async a => {
    await ensurePage(a.parent_id);
    const expand = [a.expand, a.include_content ? 'body.storage' : ''].filter(Boolean).join(',') || undefined;
    const data = await collection(byId(a.parent_id) + (cloud ? '/direct-children' : '/child/page'), a,
      cloud ? {} : { expand });
    const children = results(data).filter(c => a.include_folders || !c.type || c.type === 'page');
    const items = [];
    for (const child of children) {
      if (!a.include_content || (child.type && child.type !== 'page')) {
        items.push(describePage(child, a.convert_to_markdown, false));
        continue;
      }
      const page = cloud ? await get(byId(String(child.id)), pageQuery) : child;
      if (cloud) await checkPage(page);
      items.push(describePage(page, a.convert_to_markdown));
    }
    return { parent_id: a.parent_id, count: items.length, limit_requested: a.limit, start_requested: a.start, results: items };
  });

  tool('get_space_page_tree', 'List pages and parent IDs in a space, one batch at a time.', {
    space_key: name, limit, start, cursor,
  }, async a => {
    assertSpace(a.space_key);
    const path = cloud ? 'api/v2/spaces/' + segment(await spaceId(a.space_key)) + '/pages' : pages;
    const query: Query = cloud ? {} : { spaceKey: a.space_key, type: 'page', expand: 'ancestors' };
    const data = await collection(path, a, query);
    return { space_key: a.space_key, pages: results(data).map(p => ({
      id: p.id, title: p.title, parent_id: p.parentId ?? p.ancestors?.at(-1)?.id ?? null, position: p.position,
    })), next: data._links?.next ?? null };
  });

  async function createPage(key: string, title: string, html: string, parent?: string, subtype?: string) {
    assertSpace(key);
    if (parent) await ensurePage(parent);
    if (subtype && (!cloud || subtype !== 'live')) throw new Error('Page subtype live requires Confluence Cloud.');
    const storage = { representation: 'storage', value: html };
    const body = cloud
      ? { title, status: 'current', spaceId: await spaceId(key), parentId: parent, body: storage, subtype }
      : { title, type: 'page', space: { key }, ancestors: parent ? [{ id: parent }] : undefined, body: { storage } };
    return post(pages, body);
  }

  const propertyPath = (value: string) => cloud
    ? byId(value) + '/properties'
    : content + '/' + segment(value) + '/property';

  async function withPageProperties(page: Item) {
    const data = await get(propertyPath(String(page.id))).catch(() => null);
    if (!Array.isArray(data?.results)) return page;
    const properties = new Map<string, string>(data.results.map((p: Item) => [p.key, p.value]));
    return { ...page,
      emoji: properties.get('emoji-title-published') ?? properties.get('emoji-title-draft'),
      page_width: properties.get('content-appearance-published') ?? properties.get('content-appearance-draft'),
    };
  }

  async function updateAppearance(page: Item, args: Item) {
    if (args.emoji === undefined && args.page_width === undefined) return page;
    const properties = propertyPath(String(page.id));
    const bound = (await get(properties)).results as Item[];
    const emoji = args.emoji && Array.from(String(args.emoji)).map(c => c.codePointAt(0)!.toString(16)).join('-');
    const attempted = [];
    for (const [key, value] of [['emoji-title', emoji], ['content-appearance', args.page_width]]) {
      if (value === undefined) continue;
      for (const version of ['published', 'draft']) {
        const name = `${key}-${version}`;
        const current = bound.find(p => p.key === name);
        const address = properties + '/' + segment(cloud ? current?.id ?? name : name);
        try {
          if (!value && current) await api.request(address, { method: 'DELETE' });
          else if (value && current) await api.request(address, { method: 'PUT', body: {
            key: name, value, version: { number: Number(current.version?.number ?? 0) + 1 },
          } });
          else if (value) await post(properties, { key: name, value });
        } catch {
          attempted.push(name);
        }
      }
    }
    return { ...page, emoji: args.emoji || undefined, page_width: args.page_width || undefined,
      ...(attempted.length ? { warning: 'Page saved. Some appearance properties could not be updated.', properties_failed: attempted } : {}) };
  }

  async function contentXhtml(args: Item, field = 'content') {
    const plain = args.content_file ? (await readConfinedFile(args.content_file, env)).toString('utf8') : args[field];
    if (typeof plain !== 'string') throw new Error('Provide content or content_file.');
    const storage = storageBody(plain, args.content_format, args.enable_heading_anchors, args.table_layout);
    if (storage.representation === 'storage') return storage.value;
    const converted = await post('rest/api/contentbody/convert/storage', storage);
    if (typeof converted?.value !== 'string') throw new Error('Confluence could not convert wiki markup.');
    return converted.value;
  }

  function nextVersion(current: Item, expected?: number): number {
    const previous = current.version?.number;
    if (!Number.isSafeInteger(previous) || (expected !== undefined && previous !== expected)) {
      throw new Error('Page version is missing or has changed');
    }
    return previous + 1;
  }

  async function updatePage(current: Item, args: Item, html: string) {
    const storage = { representation: 'storage', value: html };
    if (args.parent_id) await ensurePage(args.parent_id);
    const version = { number: nextVersion(current, args.expected_version), message: args.version_comment,
      ...(args.is_minor_edit !== undefined ? { minorEdit: args.is_minor_edit } : {}) };
    const common = { title: args.title, version };
    const body = cloud ? { ...common, id: args.page_id, status: 'current', body: storage, parentId: args.parent_id }
      : { ...common, type: 'page', body: { storage }, ancestors: args.parent_id ? [{ id: args.parent_id }] : undefined };
    return api.request(byId(args.page_id), { method: 'PUT', body });
  }

  tool('create_page', 'Create a published page using Markdown or Confluence storage XHTML.', {
    space_key: name, title: name, content: z.string().optional(), parent_id: id.optional(),
    content_format: format, include_content: z.boolean().default(false),
    content_file: name.optional(), emoji: z.string().optional(), page_width: z.string().optional(),
    table_layout: z.string().optional(), enable_heading_anchors: z.boolean().default(false), subtype: name.optional(),
  }, async a => {
    const page = await createPage(a.space_key, a.title, await contentXhtml(a), a.parent_id, a.subtype);
    const updated = await updateAppearance(page, a).catch(() => ({ ...page, warning: 'Page created. Appearance update failed.' }));
    return { message: 'Page created successfully', page: describePage(updated, true, a.include_content), warning: updated.warning };
  }, true);

  tool('update_page', 'Replace page content. Supply expected_version to reject an edit based on stale content.', {
    page_id: id, title: name, content: z.string().optional(), content_format: format, expected_version: z.number().int().positive().optional(),
    version_comment: z.string().optional(), is_minor_edit: z.boolean().optional(), include_content: z.boolean().default(false),
    parent_id: id.optional(), content_file: name.optional(), emoji: z.string().optional(), page_width: z.string().optional(),
    table_layout: z.string().optional(), enable_heading_anchors: z.boolean().default(false),
  }, async a => {
    const current = await get(byId(a.page_id), cloud ? {} : { expand: 'version,space' });
    await checkPage(current);
    const page = await updatePage(current, a, await contentXhtml(a));
    const updated = await updateAppearance(page, a).catch(() => ({ ...page, warning: 'Page updated. Appearance update failed.' }));
    return { message: 'Page updated successfully', page: describePage(updated, true, a.include_content), warning: updated.warning };
  }, true);

  tool('update_page_section', 'Replace the body under an exact, unique heading while retaining the surrounding page storage.', {
    page_id: id, heading_text: name, new_content: z.string(), content_format: format,
    is_minor_edit: z.boolean().optional(), version_comment: z.string().optional(),
  }, async a => {
    const current = await get(byId(a.page_id), pageQuery);
    await checkPage(current);
    const html = current.body?.storage?.value;
    if (typeof html !== 'string' || typeof current.title !== 'string') throw new Error('Missing page storage body or title');
    const replacement = await contentXhtml(a, 'new_content');
    const updated = replaceSection(html, current.title, a.heading_text, replacement);
    return describePage(await updatePage(current, { ...a, title: current.title }, updated), false, false);
  }, true);

  tool('move_page', cloud
    ? 'Move a page below or next to an existing target page.'
    : 'Move a page below an existing parent in the same space.', {
    page_id: id, target_parent_id: id, target_space_key: name.optional(),
    position: (cloud ? z.enum(['append', 'above', 'before', 'below', 'after']) : z.enum(['append'])).default('append'),
  }, async a => {
    if (a.target_space_key) assertSpace(a.target_space_key);
    if (!a.target_parent_id && a.target_space_key) {
      const space = cloud ? await get('api/v2/spaces/' + segment(await spaceId(a.target_space_key)))
        : await get('rest/api/space/' + segment(a.target_space_key), { expand: 'homepage' });
      a.target_parent_id = space.homepageId ?? space.homepage?.id;
    }
    if (!a.target_parent_id) throw new Error('Specify a target parent or a space with a home page.');
    if (a.page_id === a.target_parent_id) throw new Error('Choose a different target page');
    if (cloud) {
      await ensurePage(a.page_id);
      if (a.target_space_key) {
        const target = await get(byId(a.target_parent_id));
        if (String(target.spaceId) !== await spaceId(a.target_space_key)) throw new Error('Target page belongs to a different space');
      } else await ensurePage(a.target_parent_id);
      const position = a.position === 'above' ? 'before' : a.position === 'below' ? 'after' : a.position;
      await api.request(content + '/' + segment(a.page_id) + '/move/' + segment(position) + '/' + segment(a.target_parent_id),
        { method: 'PUT' });
      return { page_id: a.page_id, target_parent_id: a.target_parent_id, position };
    }
    const page = await get(byId(a.page_id), pageQuery);
    await checkPage(page);
    const target = await get(byId(a.target_parent_id), { expand: 'space' });
    await checkPage(target);
    if (!target.space?.key || target.space.key !== page.space?.key || (a.target_space_key && a.target_space_key !== target.space.key)) {
      throw new Error('Data Center move requires a target page in the same space');
    }
    if (typeof page.body?.storage?.value !== 'string') throw new Error('Cannot move a page without its current storage content');
    const body = { type: 'page', title: page.title, version: { number: nextVersion(page) },
      ancestors: [{ id: a.target_parent_id }], body: { storage: { representation: 'storage', value: page.body.storage.value } } };
    return describePage(await api.request(byId(a.page_id), { method: 'PUT', body }), false, false);
  }, true);

  tool('copy_page', cloud ? 'Copy a page into a space or below a parent page.' : 'Copy a page body to another space or parent.', {
    source_page_id: id, destination_space_key: name, new_title: name, destination_parent_id: id.optional(),
    copy_attachments: z.boolean().default(cloud),
  }, async a => {
    assertSpace(a.destination_space_key);
    if (cloud) {
      await ensurePage(a.source_page_id);
      if (a.destination_parent_id) {
        const target = await get(byId(a.destination_parent_id));
        if (String(target.spaceId) !== await spaceId(a.destination_space_key)) throw new Error('Target page belongs to a different space');
      }
      return post(content + '/' + segment(a.source_page_id) + '/copy', {
        copyAttachments: a.copy_attachments, copyPermissions: false, copyProperties: false, copyLabels: false,
        pageTitle: a.new_title, destination: { type: a.destination_parent_id ? 'parent_page' : 'space',
          value: a.destination_parent_id ?? a.destination_space_key },
      });
    }
    const page = await get(byId(a.source_page_id), pageQuery);
    await checkPage(page);
    if (typeof page.body?.storage?.value !== 'string') throw new Error('Missing source page storage body');
    return describePage(await createPage(a.destination_space_key, a.new_title, page.body.storage.value, a.destination_parent_id), false, false);
  }, true);

  tool('delete_page', 'Move a page to the trash.', { page_id: id }, async a => {
    await ensurePage(a.page_id);
    await api.request(byId(a.page_id), { method: 'DELETE' });
    return { success: true, page_id: a.page_id };
  }, true);

  async function readComments(page: string, inline: boolean): Promise<Item[]> {
    const access = await get(byId(page), cloud ? {} : { expand: 'space' });
    await checkPage(access);
    const rows: Item[] = [];
    if (cloud) {
      for (const kind of inline ? ['inline-comments'] : ['footer-comments', 'inline-comments']) {
        let route = byId(page) + '/' + kind + '?body-format=storage&limit=25';
        const seen = new Set<string>();
        while (route && !seen.has(route) && seen.size < 20 && rows.length < 250) {
          seen.add(route);
          const page = await get(route);
          for (const entry of results(page)) rows.push({ ...entry,
            extensions: { ...entry.extensions, location: kind === 'inline-comments' ? 'inline' : 'footer' } });
          route = page._links?.next ? api.relativeLink(page._links.next) : '';
        }
      }
    } else {
      const route = byId(page) + '/child/comment';
      for (let start = 0; rows.length < 250;) {
        const response = await get(route, {
          id: page, start, limit: 25, expand: 'body.view.value,version,container,ancestors,extensions.inlineProperties,extensions.resolution', depth: 'all',
        });
        const batch = results(response);
        rows.push(...batch);
        start += batch.length;
        if ((batch.length < 25 && !response._links?.next) || !batch.length) break;
      }
    }
    return rows.slice(0, 250).filter(row => !inline || row.extensions?.location === 'inline');
  }

  tool('get_comments', 'List page comments.', { page_id: id }, async a =>
    (await readComments(a.page_id, false)).map(commentModel));

  tool('add_comment', 'Add a footer comment to a page.', { page_id: id, body: name, content_format: format }, async a => {
    await ensurePage(a.page_id);
    const storage = { representation: 'storage', value: await contentXhtml(a, 'body') };
    return cloud ? post('api/v2/footer-comments', { pageId: a.page_id, body: storage })
      : post(content, { type: 'comment', container: { type: 'page', id: a.page_id }, body: { storage } });
  }, true);

  tool('get_inline_comments', 'Read inline comments on a page.', { page_id: id }, async a => {
    const comments = (await readComments(a.page_id, true)).map(commentModel);
    return { success: true, page_id: a.page_id, count: comments.length, comments };
  });

  tool('add_inline_comment', 'Anchor a comment to a selected occurrence of text on a page.', {
    page_id: id, body: name, content_format: format, text_selection: name,
    text_selection_match_count: z.number().int().positive().default(1),
    text_selection_match_index: z.number().int().nonnegative().default(0),
  }, async a => {
    if (a.text_selection_match_index >= a.text_selection_match_count) throw new Error('Selection index exceeds match count');
    await ensurePage(a.page_id);
    const storage = { representation: 'storage', value: await contentXhtml(a, 'body') };
    if (cloud) return post('api/v2/inline-comments', {
      pageId: a.page_id, body: storage, inlineCommentProperties: { textSelection: a.text_selection,
        textSelectionMatchCount: a.text_selection_match_count, textSelectionMatchIndex: a.text_selection_match_index },
    });
    return post(content, {
      type: 'comment', container: { type: 'page', id: a.page_id }, body: { storage },
      extensions: { location: 'inline', inlineProperties: { originalSelection: a.text_selection,
        numMatches: a.text_selection_match_count, matchIndex: a.text_selection_match_index, lastFetchTime: String(Date.now()),
        serializedHighlights: JSON.stringify([[a.text_selection]]) } },
    });
  }, true);

  tool('reply_to_comment', 'Reply to a footer comment.', { comment_id: id, body: name, content_format: format }, async a => {
    const storage = { representation: 'storage', value: await contentXhtml(a, 'body') };
    if (cloud) {
      if (allowed.size) {
        const parent = await get('api/v2/footer-comments/' + segment(a.comment_id));
        if (!parent.pageId) throw new Error('Cannot resolve the page containing the comment');
        await ensurePage(String(parent.pageId));
      }
      return post('api/v2/footer-comments', { parentCommentId: a.comment_id, body: storage });
    }
    const parent = await get(content + '/' + segment(a.comment_id), { expand: 'container,ancestors' });
    const page = parent.container?.type === 'page' ? parent.container
      : parent.ancestors?.slice().reverse().find((entry: Item) => entry.type === 'page');
    if (!page?.id) throw new Error('Cannot resolve the page containing the comment');
    await ensurePage(String(page.id));
    return post(content, { type: 'comment', container: { type: 'page', id: page.id },
      ancestors: [{ id: a.comment_id }], body: { storage } });
  }, true);

  const labelPath = (value: string) => content + '/' + segment(value) + '/label';
  async function labels(value: string) {
    const data = await get(labelPath(value));
    return results(data).map(l => ({ id: String(l.id ?? ''), name: l.name, prefix: l.prefix ?? '', label: l.label ?? '' }));
  }
  const labeled = z.string().regex(/^(?:att)?\d+$/);
  tool('get_labels', 'List labels on a page.', { page_id: labeled }, async a => {
    await ensurePage(a.page_id);
    return labels(a.page_id);
  });

  tool('add_label', 'Add a global label to a page.', { page_id: labeled, name }, async a => {
    await ensurePage(a.page_id);
    await post(labelPath(a.page_id), { prefix: 'global', name: a.name });
    return labels(a.page_id);
  }, true);

  tool('get_attachments', 'List page attachment metadata.', {
    content_id: id, limit, start, cursor, filename: name.optional(), media_type: name.optional(),
  }, async a => {
    await ensurePage(a.content_id);
    return collection(byId(a.content_id) + (cloud ? '/attachments' : '/child/attachment'), a, {
      filename: a.filename, [cloud ? 'media-type' : 'mediaType']: a.media_type,
    });
  });

  tool('delete_attachment', 'Move a Confluence attachment to the trash.', {
    attachment_id: z.string().regex(/^(?:att)?[0-9]+$/),
  }, async a => {
    const path = (cloud ? 'api/v2/attachments/' : content + '/') + segment(a.attachment_id);
    if (cloud) {
      if (allowed.size) {
        const metadata = await get(path);
        if (!metadata.pageId) throw new Error('Cannot resolve the attachment to a page');
        await ensurePage(String(metadata.pageId));
      }
    } else {
      const metadata = await get(path, { expand: 'space' });
      if (metadata.type !== 'attachment') throw new Error('Content is not an attachment');
      await checkPage(metadata);
    }
    await api.request(path, { method: 'DELETE' });
    return { success: true, attachment_id: a.attachment_id };
  }, true);

  async function historicalPage(page: string, version: number) {
    const q: Query = cloud ? { version } : { status: 'historical', version };
    const data = await get(byId(page), { ...q, ...pageQuery });
    if (Number(data.version?.number) !== version) throw new Error('Requested page version was not returned');
    await checkPage(data);
    return data;
  }

  tool('get_page_history', 'Read a particular historical page version.', {
    page_id: id, version: z.number().int().positive(), convert_to_markdown: z.boolean().default(true),
  }, async a => {
    await ensurePage(a.page_id);
    return describePage(await historicalPage(a.page_id, a.version), a.convert_to_markdown);
  });

  tool('get_page_diff', 'Get a unified Markdown diff between two versions of a page.', {
    page_id: id, from_version: z.number().int().positive(), to_version: z.number().int().positive(),
  }, async a => {
    await ensurePage(a.page_id);
    const [before, after] = await Promise.all([
      historicalPage(a.page_id, a.from_version), historicalPage(a.page_id, a.to_version),
    ]);
    if (typeof before.body?.storage?.value !== 'string' || typeof after.body?.storage?.value !== 'string') {
      throw new Error('Version response lacks its storage body');
    }
    return { page_id: a.page_id, title: after.title, from_version: a.from_version, to_version: a.to_version,
      diff: pageDiff(markdown.turndown(before.body.storage.value), markdown.turndown(after.body.storage.value), a.from_version, a.to_version) };
  });

  tool('get_page_restrictions', 'Get page view and edit restrictions.', { page_id: id }, async a => {
    await ensurePage(a.page_id);
    return get(content + '/' + segment(a.page_id) + '/restriction/byOperation');
  });

  const identities = z.array(name).default([]);
  tool('set_page_restrictions', 'Replace all page view and edit restrictions. An empty list removes restrictions for that operation.', {
    page_id: id, read_users: identities, read_groups: identities, edit_users: identities, edit_groups: identities,
  }, async a => {
    await ensurePage(a.page_id);
    function restriction(operation: string, users: string[], groups: string[]) {
      return { operation, restrictions: { user: users.map(u => ({ type: 'known', [cloud ? 'accountId' : 'username']: u })),
        group: groups.map(g => ({ type: 'group', name: g })) } };
    }
    return api.request(content + '/' + segment(a.page_id) + '/restriction', { method: 'PUT', body: [
      restriction('read', a.read_users, a.read_groups), restriction('update', a.edit_users, a.edit_groups),
    ] });
  }, true);

  {
    function requireCloud() {
      if (!cloud) throw new Error("This endpoint requires Confluence Cloud.");
    }
    const templates = 'rest/api/template';
    async function getTemplate(value: string) {
      requireCloud();
      const template = await get(templates + '/' + segment(value), { expand: 'space,body' });
      if (!allowed.size) return template;
      if (template.space?.key) {
        assertSpace(template.space.key);
        return template;
      }
      if (!template.space && !Object.hasOwn(template._expandable ?? {}, 'space')) {
        for (let offset = 0; offset < 1000; offset += 100) {
          const list = await get(templates + '/page', { start: offset, limit: 100 });
          const batch = results(list);
          if (batch.some(t => String(t.templateId) === value)) return template;
          if (batch.length < 100) break;
        }
      }
      throw new Error('Cannot verify template against CONFLUENCE_SPACES_FILTER');
    }

    tool('list_page_templates', 'List global or space-specific Confluence Cloud page templates.', {
      space_key: name.optional(), limit, start,
    }, async a => {
      requireCloud();
      if (a.space_key) assertSpace(a.space_key);
      const data = await get(templates + '/page', { spaceKey: a.space_key, limit: a.limit, start: a.start });
      return { templates: results(data).map(t => ({ templateId: t.templateId, name: t.name,
        templateType: t.templateType, description: t.description?.value ?? t.description })), next: data._links?.next };
    });

    tool('get_page_template', 'Read a Confluence Cloud page template including its storage body.', { template_id: name }, async a => {
      const t = await getTemplate(a.template_id);
      return { templateId: t.templateId, name: t.name, templateType: t.templateType,
        description: t.description?.value ?? t.description, body: t.body?.storage?.value };
    });

    tool('create_page_from_template', 'Create a page using the exact storage content of a Cloud template.', {
      space_key: name, title: name, template_id: name, parent_id: id.optional(),
    }, async a => {
      assertSpace(a.space_key);
      const template = await getTemplate(a.template_id);
      if (typeof template.body?.storage?.value !== 'string') throw new Error('Missing template storage body');
      return describePage(await createPage(a.space_key, a.title, template.body.storage.value, a.parent_id), false, false);
    }, true);

    tool('get_page_views', 'Get Cloud page view count and last-viewed timestamp.', {
      page_id: id, include_title: z.boolean().default(true),
    }, async a => {
      requireCloud();
      let title: string | undefined;
      if (a.include_title || allowed.size) {
        const page = await get(byId(a.page_id));
        await checkPage(page);
        if (a.include_title) title = page.title;
      }
      const views = await get('rest/api/analytics/content/' + segment(a.page_id) + '/views');
      if (typeof views.count !== 'number') throw new Error('Missing page view count');
      return { page_id: a.page_id, page_title: title, total_views: views.count, last_viewed: views.lastSeen };
    });

    tool('check_content_permissions', 'Check permissions on a Cloud page for one user or group.', {
      content_id: id, user_identifier: name, operation: name, subject_type: z.enum(['user', 'group']).default('user'),
    }, async a => {
      requireCloud();
      await ensurePage(a.content_id);
      return post(content + '/' + segment(a.content_id) + '/permission/check', {
        operation: a.operation, subject: { type: a.subject_type, identifier: a.user_identifier },
      });
    });

    tool('get_space_permissions', 'List permission assignments for a Cloud space.', {
      space_id: id, limit, cursor,
    }, async a => {
      requireCloud();
      if (allowed.size) assertSpace((await get('api/v2/spaces/' + segment(a.space_id))).key);
      return collection('api/v2/spaces/' + segment(a.space_id) + '/permissions', a);
    });
  }
  return [...tools, ...confluenceMediaTools(api, cloud, ensurePage, env)];
}
