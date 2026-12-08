import { marked, type Token, type Tokens } from "marked";

type Mark = { type: string; attrs?: Record<string, unknown> };
type ADF = {
  type: string; text?: string; content?: ADF[]; marks?: Mark[]; attrs?: Record<string, unknown>;
};

function inline(tokens: Token[], marks: Mark[] = []): ADF[] {
  const nodes: ADF[] = [];
  for (const token of tokens) {
    switch (token.type) {
      case "strong":
      case "em":
      case "del":
      case "link": {
        const type = token.type === "del" ? "strike" : token.type;
        nodes.push(...inline(token.tokens ?? [], [...marks, {
          type, ...(type === "link" ? { attrs: { href: (token as Tokens.Link).href } } : {}),
        }]));
        break;
      }
      case "br":
        nodes.push({ type: "hardBreak" });
        break;
      case "codespan":
        if (token.text) nodes.push({ type: "text", text: token.text, marks: [{ type: "code" }] });
        break;
      case "image":
        if (token.text) nodes.push({ type: "text", text: token.text, marks: [...marks, { type: "link", attrs: { href: (token as Tokens.Link).href } }] });
        break;
      default:
        if ("tokens" in token && Array.isArray(token.tokens)) nodes.push(...inline(token.tokens, marks));
        else if ("text" in token && token.text) nodes.push({ type: "text", text: token.text, ...(marks.length ? { marks } : {}) });
    }
  }
  return nodes;
}

function blocks(tokens: Token[]): ADF[] {
  const content: ADF[] = [];
  for (const token of tokens) {
    switch (token.type) {
      case "space":
        break;
      case "code":
        content.push({ type: "codeBlock", ...(token.lang ? { attrs: { language: token.lang } } : {}),
          content: token.text ? [{ type: "text", text: token.text }] : [] });
        break;
      case "list": {
        const items: ADF[] = token.items.map((item: { tokens: Token[] }) => ({ type: "listItem", content: blocks(item.tokens) }));
        content.push({ type: token.ordered ? "orderedList" : "bulletList", ...(token.ordered ? { attrs: { order: token.start || 1 } } : {}), content: items });
        break;
      }
      case "blockquote":
        content.push({ type: "blockquote", content: blocks(token.tokens ?? []) });
        break;
      case "hr":
        content.push({ type: "rule" });
        break;
      case "heading":
        content.push({ type: "heading", attrs: { level: token.depth }, content: inline(token.tokens ?? []) });
        break;
      case "table":
        content.push({ type: "table", attrs: { isNumberColumnEnabled: false, layout: "default" },
          content: [token.header, ...token.rows].map((row: { tokens: Token[] }[], i: number) => ({
            type: "tableRow", content: row.map(cell => ({ type: i === 0 ? "tableHeader" : "tableCell",
              content: [{ type: "paragraph", content: inline(cell.tokens) }] })),
          })),
        });
        break;
      default:
        content.push({ type: "paragraph", content: "tokens" in token && token.tokens ? inline(token.tokens ?? []) : inline([token]) });
    }
  }
  return content;
}

function jiraWiki(markdown: string): string {
  const fenced: string[] = [];
  return markdown.replace(/^```([^\n]*)\n([\s\S]*?)^```[ \t]*$/gm, (_, lang, text) => {
    const i = fenced.push(`{code${lang.trim() ? ":" + lang.trim() : ""}}\n${text}{code}`) - 1;
    return "\u0000" + i + "\u0000";
  }).replace(/^(#{1,6})\s+(.+)$/gm, (_, markers, title) => `h${markers.length}. ${title}`)
    .replace(/\*\*([^*]+)\*\*/g, "*$1*").replace(/`([^`\n]+)`/g, "{{$1}}")
    .replace(/!\[([^\]]*)\]\(([^)]+)\)/g, "!$2!").replace(/\[([^\]]+)\]\(([^)]+)\)/g, "[$1|$2]")
    .replace(/^(\s*)-\s+/gm, "$1* ").replace(/^(\s*)\d+\.\s+/gm, "$1# ")
    .replace(/\u0000(\d+)\u0000/g, (_, i) => fenced[Number(i)]);
}

export function jiraDocument(markdown: string, cloud: boolean): string | { version: number; type: string; content: ADF[] } {
  if (!cloud) return jiraWiki(markdown);
  const content = blocks(marked.lexer(markdown));
  return { version: 1, type: "doc", content: content.length ? content : [{ type: "paragraph", content: [] }] };
}

function adfMarkdown(node: ADF): string {
  let plain = node.text ?? (node.content ?? []).map(adfMarkdown).join("");
  for (const mark of node.marks ?? []) {
    switch (mark.type) {
      case "strong": plain = `**${plain}**`; break;
      case "em": plain = `*${plain}*`; break;
      case "strike": plain = `~~${plain}~~`; break;
      case "code": plain = "`" + plain + "`"; break;
      case "link": if (mark.attrs?.href) plain = `[${plain}](${mark.attrs.href})`; break;
    }
  }
  switch (node.type) {
    case "hardBreak": return "\n";
    case "paragraph": return plain + "\n\n";
    case "heading": return "#".repeat(Math.min(6, Number(node.attrs?.level) || 1)) + " " + plain + "\n\n";
    case "codeBlock": return "```" + (node.attrs?.language ?? "") + "\n" + plain + "\n```\n\n";
    case "mention": return String(node.attrs?.text ?? node.attrs?.id ?? "");
    case "inlineCard": return String(node.attrs?.url ?? "");
    case "rule": return "\n---\n";
    case "listItem": return "- " + plain.trim() + "\n";
    case "blockquote": return plain.trim().split("\n").map(line => "> " + line).join("\n") + "\n\n";
    default: return plain;
  }
}

export function jiraMarkdown(value: unknown): string {
  if (typeof value === "string") {
    return value.replace(/^h([1-6])\.\s+(.+)$/gm, (_, n, title) => "#".repeat(Number(n)) + " " + title)
      .replace(/\{code(?::([^}]*))?\}([\s\S]*?)\{code\}/g, (_, lang, body) => "```" + (lang ?? "") + body + "```")
      .replace(/\{\{([^}]+)\}\}/g, "`$1`").replace(/\[([^|\]]+)\|([^\]]+)\]/g, "[$1]($2)")
      .replace(/(?<!\*)\*([^*\n]+)\*(?!\*)/g, "**$1**");
  }
  if (value && typeof value === "object" && (value as ADF).type === "doc") return adfMarkdown(value as ADF).trim();
  return "";
}
