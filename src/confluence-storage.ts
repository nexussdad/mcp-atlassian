import { randomUUID } from 'node:crypto';
import { decodeHTML } from 'entities';
import { marked, Renderer, type Tokens } from 'marked';

const xml = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const tableWidths = new Map([['full-width', '1800'], ['wide', '960'], ['default', '760']]);
const languages = new Set((
  'abap actionscript3 ada applescript arduino autoit bash c c# clojure coffeescript coldfusion cpp css cuda d dart delphi diff ' +
  'dockerfile elixir erl fortran foxpro gherkin go graphql groovy handlebars haskell haxe hcl html java javafx js json jsx julia ' +
  'kotlin livescript lua mathematica matlab objectivec objectivej ocaml octave pascal perl php powershell prolog protobuf ' +
  'puppet py qml r racket rst ruby rust sass scala scheme shell smalltalk splunk sql standardml swift tcl tex toml tsx ' +
  'typescript vala vb verilog vhdl xml xquery yaml'
).split(' '));
const aliases = new Map([['c++', 'cpp'], ['csharp', 'c#'], ['erlang', 'erl'], ['javascript', 'js'], ['python', 'py']]);
const macro = (name: string, body: string) =>
  `<ac:structured-macro ac:name="${name}" ac:schema-version="1">${body}</ac:structured-macro>`;
const parameter = (name: string, value: string) => `<ac:parameter ac:name="${name}">${xml(value)}</ac:parameter>`;

export function confluenceStorage(markdown: string, anchors = false, layout?: string): string {
  const renderer = new Renderer();
  renderer.code = ({ text, lang }) => {
    const language = lang?.trim() ?? '';
    const id = aliases.get(language) ?? (languages.has(language) ? language : 'none');
    const code = text.replaceAll(']]>', ']]]]><![CDATA[>');
    return macro('code', parameter('language', id) + `<ac:plain-text-body><![CDATA[${code}]]></ac:plain-text-body>`);
  };
  renderer.paragraph = function ({ tokens }) { return `<p>${this.parser.parseInline(tokens)}</p>`; };
  renderer.blockquote = function ({ tokens }) { return `<blockquote>${this.parser.parse(tokens)}</blockquote>`; };
  renderer.hr = () => '<hr/>';
  renderer.br = () => '<br/> ';
  renderer.text = function (token) {
    return Renderer.prototype.text.call(this, token).replace(/\s*\n\s*/g, ' ');
  };
  renderer.heading = function ({ tokens, depth }) {
    const content = this.parser.parseInline(tokens);
    const title = decodeHTML(content.replace(/<[^>]+>/g, '')).normalize('NFKD').replace(/\p{M}/gu, '')
      .toLowerCase().trim().replace(/[^a-z0-9\s_-]/g, '').replace(/[\s-]+/g, '-');
    return `<h${depth}>${anchors ? macro('anchor', parameter('', title)) : ''}${content}</h${depth}>`;
  };
  renderer.link = function ({ href, tokens }) {
    const body = this.parser.parseInline(tokens);
    if (anchors && href.startsWith('#')) return `<ac:link ac:anchor="${xml(href.slice(1))}"><ac:link-body>${body}</ac:link-body></ac:link>`;
    return `<a href="${xml(decodeHTML(href))}">${body}</a>`;
  };
  renderer.image = ({ href, text }) => {
    const source = decodeHTML(href);
    const alt = xml(decodeHTML(text));
    if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(source)) return `<ac:image ac:alt="${alt}"><ri:url ri:value="${xml(source)}"/></ac:image>`;
    if (source.startsWith('/') || source.startsWith('#')) return `<span style="color: rgb(255,86,48);">❌ <code>${xml(source)}</code></span>`;
    const name = source.replaceAll('%20', ' ').replace(/[\s/\\]/g, '_');
    return `<ac:image ac:alt="${alt}"><ri:attachment ri:filename="${xml(name)}"/></ac:image>`;
  };
  renderer.list = function (token) {
    const { items, ordered } = token;
    if (!ordered && items.every(item => item.task)) {
      const tasks = items.map((item, index) => {
        const body = this.parser.parse(item.tokens, false).trim();
        return `<ac:task><ac:task-id>${index + 1}</ac:task-id><ac:task-uuid>${randomUUID()}</ac:task-uuid>` +
          `<ac:task-status>${item.checked ? 'complete' : 'incomplete'}</ac:task-status><ac:task-body>${body}</ac:task-body></ac:task>`;
      });
      return `<ac:task-list>${tasks.join('')}</ac:task-list>`;
    }
    const content = items.map(item => {
      const marker: Tokens.Text[] = item.task ? [{ type: 'text', raw: '', text: item.checked ? '[x] ' : '[ ] ' }] : [];
      return `<li>${this.parser.parse([...marker, ...item.tokens])}</li>`;
    }).join('');
    return ordered ? `<ol start="1">${content}</ol>` : `<ul>${content}</ul>`;
  };
  renderer.table = function (token) {
    const width = layout ? tableWidths.get(layout) : undefined;
    const attributes = (width ? ` data-table-width="${width}"` : '') + ` data-layout="${width ? layout : 'default'}"`;
    const head = token.header.map(cell => this.tablecell(cell)).join('');
    const body = token.rows.map(row => `<tr>${row.map(cell => this.tablecell(cell)).join('')}</tr>`).join('');
    return `<table${attributes}><thead><tr>${head}</tr></thead>${body ? `<tbody>${body}</tbody>` : ''}</table>`;
  };
  renderer.tablecell = function (cell) {
    const tag = cell.header ? 'th' : 'td';
    const align = cell.align ? ` style="text-align: ${cell.align};"` : '';
    const body = this.parser.parseInline(cell.tokens);
    return body ? `<${tag}${align}><p>${body}</p></${tag}>` : `<${tag}${align}/>`;
  };
  return marked.parse(markdown, { renderer, async: false }).trim();
}
