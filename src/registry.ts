import { confluenceTools } from "./confluence.js";
import { bitbucketTools } from "./bitbucket.js";
import type { Tool } from "./core.js";
import { jiraTools } from "./jira.js";
import { toolsets } from "./toolsets.js";
import { truthy } from "./auth.js";

const defaults = [
  "jira_issues", "jira_fields", "jira_comments", "jira_transitions",
  "confluence_pages", "confluence_comments",
  "bitbucket_repositories", "bitbucket_code", "bitbucket_pull_requests",
];

function csv(value?: string): string[] {
  return value?.split(",").map(s => s.trim()).filter(Boolean) ?? [];
}

export function allTools(env: NodeJS.ProcessEnv): Tool[] {
  const setting = env.READ_ONLY_MODE?.trim() || "true";
  const readOnly = truthy(setting);
  if (!readOnly && !/^(false|0|no|off)$/i.test(setting)) {
    throw new Error("Invalid READ_ONLY_MODE. Set it to true or false.");
  }
  const tools = [...jiraTools(env), ...confluenceTools(env), ...bitbucketTools(env)];
  const enabled = new Set(csv(env.ENABLED_TOOLS));
  const groups = new Set(csv(env.TOOLSETS).map(s => s.toLowerCase()));
  if (groups.has("default")) for (const name of defaults) groups.add(name);
  const members = new Set([...groups].flatMap(name => toolsets[name] ?? []));
  return tools.filter(tool =>
    !(readOnly && tool.write) &&
    (!enabled.size || enabled.has(tool.name)) &&
    (!groups.size || groups.has("all") || members.has(tool.name) || groups.has(tool.toolset ?? ""))
  );
}
