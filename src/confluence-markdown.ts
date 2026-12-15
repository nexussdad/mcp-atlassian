import TurndownService from "turndown";

const nameOf = (node: Element) => node.tagName.toLowerCase();
const quoted = new Set(["panel", "info", "note", "warning", "tip"]);
const escapeText = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const isMacro = (node: HTMLElement) => nameOf(node) === "ac:structured-macro";
function image(node: HTMLElement): string {
  const source = Array.from(node.children).find(child => ["ri:attachment", "ri:url"].includes(nameOf(child)));
  if (!source) return "[unsupported image]";
  const filename = source.getAttribute("ri:filename");
  if (filename) {
    const root = source.getElementsByTagName("ri:page").length ? null : source.getAttribute("data-confluence-attachment-root");
    const url = root ? root + encodeURIComponent(filename) : filename;
    return `![${node.getAttribute("ac:alt") ?? filename}](${url})`;
  }
  const url = source.getAttribute("ri:value");
  const path = url && URL.parse(url)?.pathname;
  return url ? `![${node.getAttribute("ac:alt") ?? (path?.split("/").at(-1) || "image")}](${url})` : "";
}
const markdown = new TurndownService({
  headingStyle: "setext", codeBlockStyle: "fenced", bulletListMarker: "*", preformattedCode: true,
  blankReplacement: (_content, node) => isMacro(node) ? macro(node) : nameOf(node) === "time" ? node.getAttribute("datetime") ?? "" :
    nameOf(node) === "ac:image" ? image(node) :
    /^(p|div|table|ul|ol|blockquote|h[1-6])$/.test(nameOf(node)) ? "\n\n" : "",
});

function macro(node: HTMLElement): string {
  const name = node.getAttribute("ac:name")?.toLowerCase() ?? "";
  const children = Array.from(node.children);
  const params = new Map(children.filter(child => nameOf(child) === "ac:parameter")
    .map(child => [child.getAttribute("ac:name") ?? "", child.textContent?.trim() ?? ""]));
  const title = params.get("title");
  if (name === "status") return `[${title || "status"}]`;
  const body = children.find(child => ["ac:rich-text-body", "ac:plain-text-body"].includes(nameOf(child)));
  if ((name === "code" || name === "noformat") && body && nameOf(body) === "ac:plain-text-body") {
    const code = body.textContent ?? "";
    let width = 3;
    for (const run of code.matchAll(/`+/g)) width = Math.max(width, run[0].length + 1);
    const fence = "`".repeat(width);
    const language = params.get("language")?.replace(/[\r\n`]/g, "") ?? "";
    return `\n\n${fence}${language}\n${code}${code.endsWith("\n") ? "" : "\n"}${fence}\n\n`;
  }
  const content = body ? nameOf(body) === "ac:plain-text-body" ? body.textContent?.trim() : markdown.turndown(body as HTMLElement) : "";
  if (title || content) {
    const text = [title ? `**${title}**` : "", content].filter(Boolean).join("\n\n");
    return `\n\n${quoted.has(name) ? text.split("\n").map(line => line ? "> " + line : ">").join("\n") : text}\n\n`;
  }
  if (name === "jira" && params.get("key")) return `[${params.get("key")}]`;
  const hint = ["key", "jqlQuery", "jql", "url"].map(key => params.get(key)).find(Boolean);
  return hint ? `[${name}: ${hint}]` : `[${name} macro]`;
}

markdown.addRule("confluence-macro", { filter: isMacro, replacement: (_content, node) => macro(node) });
markdown.addRule("confluence-image", { filter: node => nameOf(node) === "ac:image", replacement: (_content, node) => image(node) });
markdown.addRule("confluence-task", { filter: node => nameOf(node) === "ac:task", replacement: (_, node) => {
  const child = (tag: string) => Array.from(node.children).find(item => nameOf(item) === tag);
  const body = child("ac:task-body");
  return "\n- [" + (child("ac:task-status")?.textContent === "complete" ? "x" : " ") + "] " +
    (body ? markdown.turndown(body as HTMLElement).trim() : "") + "\n";
} });
markdown.addRule("confluence-date", { filter: "time", replacement: (content, node) => content || node.getAttribute("datetime") || "" });
markdown.addRule("confluence-table", { filter: "table", replacement: (_content, node) => {
  const table = node as HTMLTableElement;
  const rows = Array.from(table.rows);
  const header = rows[0];
  if (!header?.cells.length) return "";
  function cells(row: HTMLTableRowElement) {
    return Array.from(row.cells).flatMap(cell => {
      const content = markdown.turndown(cell).replace(/\s*\n\s*/g, " ").replace(/(?<!\\)\|/g, "\\|");
      return [content, ...Array<string>(Math.min(1000, Math.max(1, cell.colSpan)) - 1).fill("")];
    });
  }
  const top = cells(header);
  const rule = (columns: string[]) => `| ${columns.join(" | ")} |`;
  const hasHeader = header.parentElement?.tagName.toLowerCase() === "thead" || Array.from(header.cells).every(cell => nameOf(cell) === "th");
  return "\n\n" + [rule(hasHeader ? top : top.map(() => "")), rule(top.map(() => "---")),
    ...rows.slice(hasHeader ? 1 : 0).map(row => rule(cells(row)))].join("\n") + "\n\n";
} });

export function confluenceMarkdown(storage: string, attachmentRoot?: string): string {
  const protectedCode = storage.replace(/(<ac:plain-text-body\b[^>]*>)\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*(<\/ac:plain-text-body>)/gi,
    (_match, start, text, end) => start + "<pre><code>" + escapeText(text.replaceAll("]]]]><![CDATA[>", "]]>")) + "</code></pre>" + end);
  // Keep whitespace adjacent to inline images during Turndown's whitespace pass.
  const html = protectedCode.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, (_, text) => escapeText(text))
    .replace(/<\/ac:image>/gi, "&#8203;$&");
  const withAttachments = attachmentRoot ? html.replace(/<ri:attachment(?=[\s/>])/gi,
    `<ri:attachment data-confluence-attachment-root="${escapeText(attachmentRoot).replaceAll('"', "&quot;")}"`) : html;
  return markdown.turndown(withAttachments);
}
