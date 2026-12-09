#!/usr/bin/env node
import { readFileSync, existsSync } from "node:fs";
import { parseArgs, parseEnv } from "node:util";
import type { IncomingMessage } from "node:http";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { truthy } from "./auth.js";
import { requestConfig } from "./http-auth.js";
import { allTools } from "./registry.js";
import { createMcpServer, serverInfo, startHttpServer } from "./server.js";
import { fileRoot } from "./media.js";

const stringFlags: Record<string, string> = {
  transport: "TRANSPORT", host: "HOST", port: "PORT", path: "STREAMABLE_HTTP_PATH",
  "ssl-certfile": "MCP_SSL_CERTFILE", "ssl-keyfile": "MCP_SSL_KEYFILE",
  "jira-url": "JIRA_URL", "jira-username": "JIRA_USERNAME", "jira-token": "JIRA_API_TOKEN",
  "jira-personal-token": "JIRA_PERSONAL_TOKEN", "jira-projects-filter": "JIRA_PROJECTS_FILTER",
  "confluence-url": "CONFLUENCE_URL", "confluence-username": "CONFLUENCE_USERNAME",
  "confluence-token": "CONFLUENCE_API_TOKEN", "confluence-personal-token": "CONFLUENCE_PERSONAL_TOKEN",
  "confluence-spaces-filter": "CONFLUENCE_SPACES_FILTER",
  "bitbucket-url": "BITBUCKET_URL", "bitbucket-deployment": "BITBUCKET_DEPLOYMENT",
  "bitbucket-username": "BITBUCKET_USERNAME", "bitbucket-token": "BITBUCKET_API_TOKEN",
  "bitbucket-personal-token": "BITBUCKET_PERSONAL_TOKEN", "bitbucket-access-token": "BITBUCKET_ACCESS_TOKEN",
  "bitbucket-projects-filter": "BITBUCKET_PROJECTS_FILTER", "bitbucket-workspaces-filter": "BITBUCKET_WORKSPACES_FILTER",
  "bitbucket-repositories-filter": "BITBUCKET_REPOSITORIES_FILTER",
  "enabled-tools": "ENABLED_TOOLS", toolsets: "TOOLSETS",
  "oauth-client-id": "ATLASSIAN_OAUTH_CLIENT_ID", "oauth-client-secret": "ATLASSIAN_OAUTH_CLIENT_SECRET",
  "oauth-redirect-uri": "ATLASSIAN_OAUTH_REDIRECT_URI", "oauth-scope": "ATLASSIAN_OAUTH_SCOPE",
  "oauth-cloud-id": "ATLASSIAN_OAUTH_CLOUD_ID", "oauth-access-token": "ATLASSIAN_OAUTH_ACCESS_TOKEN",
};
const boolFlags: Record<string, string> = {
  "read-only": "READ_ONLY_MODE", stateless: "STATELESS",
  "jira-ssl-verify": "JIRA_SSL_VERIFY", "confluence-ssl-verify": "CONFLUENCE_SSL_VERIFY", "bitbucket-ssl-verify": "BITBUCKET_SSL_VERIFY",
};
const negatable = ["jira-ssl-verify", "confluence-ssl-verify", "bitbucket-ssl-verify"];
const help = `Usage: mcp-atlassian [options]

  --transport stdio|streamable-http|sse    defaults to stdio (npm start uses streamable-http)
  --host HOST --port PORT --path PATH     HTTP listener
  --stateless                              stateless Streamable HTTP
  --ssl-certfile PEM --ssl-keyfile PEM     HTTPS listener
  --env-file PATH                          service settings (default: .env)
  --read-only                              expose only read tools (the default)
  --enabled-tools CSV --toolsets CSV
  --jira-url URL --jira-username USER --jira-token TOKEN
  --jira-personal-token TOKEN --jira-projects-filter CSV
  --[no-]jira-ssl-verify
  --confluence-url URL --confluence-username USER --confluence-token TOKEN
  --confluence-personal-token TOKEN --confluence-spaces-filter CSV
  --[no-]confluence-ssl-verify
  --bitbucket-url URL --bitbucket-deployment cloud|data-center
  --bitbucket-username USER --bitbucket-token TOKEN
  --bitbucket-personal-token TOKEN --bitbucket-access-token TOKEN
  --bitbucket-projects-filter CSV --bitbucket-workspaces-filter CSV --bitbucket-repositories-filter CSV
  --[no-]bitbucket-ssl-verify
  --oauth-client-id ID --oauth-client-secret SECRET --oauth-redirect-uri URL
  --oauth-scope SCOPES --oauth-cloud-id ID --oauth-access-token TOKEN
  --oauth-setup
  -v, --verbose
  -V, --version
  -h, --help`;

function listSetting(raw?: string): string[] | undefined {
  if (!raw) return;
  const value: unknown = JSON.parse(raw);
  if (!Array.isArray(value) || !value.every(item => typeof item === "string")) {
    throw new Error("HTTP host/origin allowlists must be JSON arrays of strings.");
  }
  return value;
}

async function main(): Promise<void> {
  const { values, tokens } = parseArgs({
    options: {
      ...Object.fromEntries(Object.keys(stringFlags).map(name => [name, { type: "string" }])),
      ...Object.fromEntries(Object.keys(boolFlags).map(name => [name, { type: "boolean" }])),
      ...Object.fromEntries(negatable.map(name => ["no-" + name, { type: "boolean" }])),
      "env-file": { type: "string" }, "oauth-setup": { type: "boolean" },
      help: { type: "boolean", short: "h" }, version: { type: "boolean", short: "V" },
      verbose: { type: "boolean", short: "v", multiple: true },
    },
    tokens: true,
  });
  if (values.help || values.version) {
    console.log(values.help ? help : "mcp-atlassian, version " + serverInfo.version);
    return;
  }
  const file = typeof values["env-file"] === "string" ? values["env-file"] : existsSync(".env") ? ".env" : undefined;
  const env = { ...process.env, ...(file ? parseEnv(readFileSync(file, "utf8")) : {}) };
  if (values.verbose?.length) {
    env.MCP_VERBOSE = "true";
    if (values.verbose.length > 1) env.MCP_VERY_VERBOSE = "true";
  }
  for (const token of tokens) {
    if (token.kind !== "option") continue;
    const flag = token.name;
    if (stringFlags[flag] && token.value !== undefined) env[stringFlags[flag]] = token.value;
    else if (boolFlags[flag]) env[boolFlags[flag]] = "true";
    else if (flag.startsWith("no-") && negatable.includes(flag.slice(3))) env[boolFlags[flag.slice(3)]] = "false";
  }
  if (values["oauth-setup"]) {
    const { setupOAuth } = await import("./oauth.js");
    await setupOAuth(env);
    return;
  }
  const mode = (env.TRANSPORT ?? "stdio").toLowerCase();
  if (truthy(env.MCP_VERBOSE) || truthy(env.MCP_VERY_VERBOSE)) console.error(`Starting mcp-atlassian ${serverInfo.version} via ${mode}.`);
  const stateless = truthy(env.STATELESS);
  if (stateless && mode !== "streamable-http") throw new Error("--stateless requires Streamable HTTP.");
  const wantProxy = truthy(env.ATLASSIAN_OAUTH_PROXY_ENABLE);
  if (mode === "stdio") {
    if (wantProxy) throw new Error("OAuth proxy requires an HTTP transport.");
    await createMcpServer(allTools(env), env).connect(new StdioServerTransport());
    return;
  }
  if (mode !== "streamable-http" && mode !== "sse") throw new Error("Expected --transport stdio, sse or streamable-http.");
  env.MCP_ATLASSIAN_FILES_DIR = await fileRoot(env);
  const host = env.HOST || "0.0.0.0";
  const value = env.PORT || "8000";
  const port = Number(value);
  if (!/^\d+$/.test(value) || port > 65535) throw new Error("Expected a port from 0 to 65535.");
  const cert = env.MCP_SSL_CERTFILE;
  const key = env.MCP_SSL_KEYFILE;
  if (Boolean(cert) !== Boolean(key)) throw new Error("Supply both --ssl-certfile and --ssl-keyfile.");
  const tls = cert && key ? { cert: readFileSync(cert), key: readFileSync(key), minVersion: "TLSv1.2" as const } : undefined;
  const configuredFallback = Boolean(!truthy(env.ATLASSIAN_EXTERNAL_AUTH_ENABLE) && (env.MCP_HTTP_TOKEN || truthy(env.IGNORE_HEADER_AUTH) || truthy(env.ALLOW_GLOBAL_CRED_FALLBACK)));
  const allowedHosts = listSetting(env.FASTMCP_HTTP_ALLOWED_HOSTS);
  const allowedOrigins = listSetting(env.FASTMCP_HTTP_ALLOWED_ORIGINS);
  const path = env.STREAMABLE_HTTP_PATH ?? (mode === "sse" ? "/sse" : "/mcp");
  if (wantProxy && env.MCP_HTTP_TOKEN) throw new Error("Configure OAuth proxy or MCP_HTTP_TOKEN for the listener.");
  const oauth = wantProxy ? await (await import("./oauth-proxy.js")).oauthProxy(env, path) : undefined;
  const tools = oauth ? [] : allTools(env);
  async function authenticate(req: IncomingMessage) {
    if (oauth) {
      const authorized = await oauth.authorize(req);
      return authorized ? { ...authorized, tools: () => allTools(authorized.env) } : undefined;
    }
    const { env: active, identity, explicit } = requestConfig(env, req.headers);
    if (!configuredFallback && !explicit) return;
    return { tools: () => allTools(active), env: active, identity };
  }
  const server = await startHttpServer(tools, {
    host, port, transport: mode, stateless, path, tls,
    token: env.MCP_HTTP_TOKEN, publicOrigin: env.MCP_PUBLIC_ORIGIN ?? oauth?.origin, authenticate, oauth,
    protectOrigin: env.FASTMCP_HTTP_HOST_ORIGIN_PROTECTION === undefined || truthy(env.FASTMCP_HTTP_HOST_ORIGIN_PROTECTION),
    allowedHosts, allowedOrigins,
  });
  const terminate = () => {
    server.close();
    server.closeAllConnections();
  };
  process.once("SIGTERM", terminate);
  process.once("SIGINT", terminate);
  const address = server.address();
  console.error(`MCP ${mode} listening on ${host}:${address && typeof address === "object" ? address.port : port}${path}`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "MCP server failed to start");
  process.exitCode = 1;
});
