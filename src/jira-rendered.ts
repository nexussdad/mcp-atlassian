import { decodeHTML } from 'entities';

const tag = /<!--[\s\S]*?-->|<\/?[a-z][\w:-]*(?=[\s/>])(?:[^"'<>]|"[^"]*"|'[^']*')*>/gi;
const attribute = /([^\s=/'"<>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;

export function restrictRenderedLinks(html: string, origin: string, permits: (project: string) => boolean): string {
  function restricted(markup: string) {
    const attrs = new Map(Array.from(markup.slice(2, -1).matchAll(attribute), match =>
      [match[1].toLowerCase(), decodeHTML(match[2] ?? match[3] ?? match[4] ?? '')]));
    const marked = attrs.has('data-issue-key') || /(?:^|\s)(?:issue-link|jira-issue-macro-key)(?:\s|$)/i.test(attrs.get('class') ?? '');
    let key = attrs.get('data-issue-key')?.trim();
    const url = URL.parse(attrs.get('href')?.trim() || '', origin);
    let path = url?.pathname ?? '';
    for (let n = 0; n < 4 && path.includes('%'); n++) {
      const decoded = path.replace(/%([a-f\d]{2})/gi, (_, byte) => String.fromCharCode(Number.parseInt(byte, 16)));
      if (decoded === path) break;
      path = decoded;
    }
    if (marked || url?.origin === origin) key ||= /\/browse\/([a-z][a-z\d_]*-\d+)\/?$/i.exec(path)?.[1];
    if (key) {
      const project = /^([a-z][a-z\d_]*)-\d+$/i.exec(key)?.[1];
      return !project || !permits(project);
    }
    return marked || url?.origin === origin && /\/viewissue\.jspa$/i.test(path);
  }

  const result: string[] = [];
  let cursor = 0;
  let hidden: { end: number; content: string[] } | undefined;
  for (const match of html.matchAll(tag)) {
    const markup = match[0];
    const start = match.index;
    const end = start + markup.length;
    if (hidden && /^<\/a(?=[\s/>])/i.test(markup)) {
      const text = decodeHTML([...hidden.content, html.slice(hidden.end, start)].join(''));
      result.push(text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'));
      hidden = undefined;
      cursor = end;
    } else if (/^<a(?=[\s/>])/i.test(markup)) {
      if (hidden) hidden = undefined;
      if (restricted(markup)) {
        result.push(html.slice(cursor, start));
        hidden = { end, content: [] };
        cursor = end;
      }
    } else if (hidden) {
      hidden.content.push(html.slice(hidden.end, start));
      hidden.end = end;
    }
  }
  return [...result, html.slice(cursor)].join('');
}
