import { createTwoFilesPatch, FILE_HEADERS_ONLY } from 'diff';
import { decodeHTMLStrict } from 'entities';
import { SaxesParser } from 'saxes';

function storageParser(storage: string) {
  const parser = new SaxesParser({ fragment: true, xmlns: false as const });
  // Confluence fragments use XML tags but can also contain XHTML named entities.
  for (const match of storage.matchAll(/&([A-Za-z][A-Za-z0-9]*);/g)) {
    if (Object.hasOwn(parser.ENTITIES, match[1])) continue;
    const decoded = decodeHTMLStrict(match[0]);
    if (decoded !== match[0]) parser.ENTITIES[match[1]] = decoded;
  }
  parser.on('error', () => { throw new Error('Cannot edit malformed Confluence storage XHTML'); });
  parser.on('doctype', () => { throw new Error('A Confluence storage fragment cannot contain a doctype'); });
  return parser;
}

const normalize = (value: string) => value.trim().replace(/\s+/gu, ' ');
const layouts = new Set(['layout', 'layout-section', 'layout-cell']);
const wrappers = new Set(['expand', 'excerpt', 'layout']);
const opaqueTags = new Set(['code', 'pre', 'plain-text-body', 'script', 'style']);

interface Element {
  start: number;
  level: number;
  opaque: boolean;
  // Start offset of a sibling structural wrapper that could contain the next section.
  wrapperStart?: number;
}

interface Section {
  level: number;
  parent?: Element;
  from: number;
  until?: number;
}

export function replaceSection(storage: string, pageTitle: string, heading: string, replacementStorage: string): string {
  const wanted = normalize(heading);
  if (!wanted) throw new Error('Expected a nonempty section heading');
  const title = normalize(pageTitle);
  const parser = storageParser(storage);
  const stack: Element[] = [];
  const state: { target?: Section } = {};
  let skippedTitle = false;
  let headingText = '';
  let inHeading = false;
  let openStart = 0;

  parser.on('opentagstart', () => { openStart = storage.lastIndexOf('<', parser.position - 1); });
  parser.on('opentag', tag => {
    const parent = stack.at(-1);
    const name = tag.name.toLowerCase().replace(/^ac:/, '');
    const macro = name === 'structured-macro' ? (tag.attributes['ac:name'] ?? tag.attributes.name ?? '').toLowerCase() : '';
    const opaque = Boolean(parent?.opaque || opaqueTags.has(name) || macro === 'code' || macro === 'noformat');
    const level = !opaque && /^h[1-6]$/i.test(tag.name) ? Number(name[1]) : 0;
    const node: Element = { start: openStart, level, opaque };
    const target = state.target;
    if (target && target.until === undefined) {
      const sibling = parent === target.parent;
      node.wrapperStart = sibling && (layouts.has(name) || wrappers.has(macro)) ? node.start : parent?.wrapperStart;
      if (level > 0 && level <= target.level) {
        if (sibling) target.until = node.start;
        else if (node.wrapperStart !== undefined) target.until = node.wrapperStart;
      }
    }
    if (level) {
      if (inHeading) throw new Error('Cannot edit nested section headings');
      inHeading = true;
      headingText = '';
    }
    stack.push(node);
  });
  parser.on('text', value => { if (inHeading) headingText += value; });
  parser.on('closetag', () => {
    const node = stack.pop()!;
    const target = state.target;
    if (target && target.until === undefined && node === target.parent) {
      target.until = storage.lastIndexOf('</', parser.position - 1);
    }
    if (!node.level) return;
    inHeading = false;
    if (normalize(headingText) !== wanted) return;
    if (node.level === 1 && wanted === title) {
      skippedTitle = true;
      return;
    }
    if (target) throw new Error('Section heading is ambiguous. Use a unique heading.');
    state.target = { parent: stack.at(-1), level: node.level, from: parser.position };
  });
  parser.write(storage).close();
  const target = state.target;
  if (!target) throw new Error(skippedTitle ? 'The page title cannot be replaced as a section' : 'Section heading not found');
  storageParser(replacementStorage).write(replacementStorage).close();
  return storage.slice(0, target.from) + replacementStorage + storage.slice(target.until ?? storage.length);
}

function normalizeLines(value: string): string {
  const text = value.replace(/\r\n?/g, '\n');
  return text && !text.endsWith('\n') ? text + '\n' : text;
}

export function pageDiff(before: string, after: string, fromVersion: number, toVersion: number): string {
  const oldText = normalizeLines(before);
  const newText = normalizeLines(after);
  if (oldText === newText) return '';
  const patch = createTwoFilesPatch(`v${fromVersion}`, `v${toVersion}`, oldText, newText, undefined, undefined, {
    context: 3, maxEditLength: 10000, timeout: 1000, headerOptions: FILE_HEADERS_ONLY,
  });
  if (patch === undefined) throw new Error('Versions differ too extensively to produce a unified diff');
  return patch.replace(/^@@ -(\d+)(?:,1)? \+(\d+)(?:,1)? @@$/gm, '@@ -$1 +$2 @@').replace(/\n$/, '');
}
