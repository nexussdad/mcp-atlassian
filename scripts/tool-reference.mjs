import { readFile, writeFile } from "node:fs/promises";
import { contracts } from "../dist/contracts.js";
import { bitbucketTools } from "../dist/bitbucket.js";

const group = name => Object.entries(contracts).filter(([key]) => key.startsWith(name + "_"));
const entries = ["jira", "confluence"].flatMap(group);
const counts = [
  ["Cloud", entries.length],
  ["Data Center", entries.filter(([, entry]) => !entry.tags.includes("cloud_only")).length],
  ["Data Center read-only", entries.filter(([, entry]) => !entry.tags.includes("cloud_only") && !entry.tags.includes("write")).length],
];
const lines = [
  "---", "title: Tool reference", "---", "",
  "The Jira and Confluence tool contract is based on sooperset/mcp-atlassian v0.24.8. MCP clients can call `tools/list` for the complete schemas.", "",
  ...counts.map(([kind, count]) => `- ${kind} · ${count} Jira and Confluence tools with both configured`),
];
for (const product of ["jira", "confluence"]) {
  lines.push("", `## ${product === "jira" ? "Jira" : "Confluence"}`, "", "| Tool | Access | Toolset |", "| --- | --- | --- |");
  for (const [name, {tags}] of group(product).sort(([a], [b]) => a.localeCompare(b))) {
    lines.push(`| \`${name}\` | ${tags.includes("write") ? "Write" : "Read"}${tags.includes("cloud_only") ? " (Cloud)" : ""} | ${tags.find(tag => tag.startsWith("toolset:"))?.slice(8) ?? ""} |`);
  }
}
const dcTools = bitbucketTools({ BITBUCKET_URL: "https://bitbucket.example.test", BITBUCKET_PERSONAL_TOKEN: "fixture" });
const cloudTools = bitbucketTools({ BITBUCKET_URL: "https://bitbucket.org", BITBUCKET_ACCESS_TOKEN: "fixture" });
const dcNames = new Set(dcTools.map(tool => tool.name));
const cloudNames = new Set(cloudTools.map(tool => tool.name));
const bitbucket = new Map([...dcTools, ...cloudTools].map(tool => [tool.name, tool]));
lines.push("", "## Bitbucket", "",
  `Configuring Bitbucket adds ${dcTools.length} Data Center or ${cloudTools.length} Cloud tools. See [Bitbucket](bitbucket.mdx) for setup.`, "",
  "| Tool | Access | Toolset |", "| --- | --- | --- |");
for (const [name, tool] of [...bitbucket].sort(([a], [b]) => a.localeCompare(b))) {
  const deployment = !dcNames.has(name) ? " (Cloud)" : !cloudNames.has(name) ? " (Data Center)" : "";
  lines.push(`| \`${name}\` | ${tool.write ? "Write" : "Read"}${deployment} | ${tool.toolset} |`);
}
const url = new URL("../docs/tools-reference.mdx", import.meta.url);
const expected = lines.join("\n") + "\n";
if (process.argv.includes("--check")) {
  if (await readFile(url, "utf8") !== expected) throw new Error("Run npm run docs:tools to update the tool catalog.");
} else await writeFile(url, expected);
