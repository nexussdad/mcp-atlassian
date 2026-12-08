import { timingSafeEqual, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createHttpsServer, type ServerOptions } from "node:https";
import { isIP } from "node:net";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import metadata from "@nexussdad/mcp-atlassian/package.json" with { type: "json" };
import { MediaResult, type Tool } from "./core.js";
import { toolArguments, wireTool } from "./contracts.js";

export const serverInfo = { name: "Atlassian MCP", version: metadata.version };

export function createMcpServer(tools: Tool[], env: NodeJS.ProcessEnv = process.env): Server {
  const server = new Server(serverInfo, { capabilities: { tools: { listChanged: true } } });
  const index = new Map(tools.map(tool => [tool.name, { tool, definition: wireTool(tool, env) }]));
  server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: [...index.values()].map(item => item.definition) }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    try {
      const entry = index.get(params.name);
      if (!entry) throw new Error("Unknown tool: " + params.name);
      const args = toolArguments(entry.tool, entry.definition, params.arguments ?? {});
      const result = await entry.tool.run(args);
      if (result instanceof MediaResult) return { content: result.content };
      const text = typeof result === "string" ? result : JSON.stringify(result ?? null, null, 2);
      return { content: [{ type: "text" as const, text }],
        ...(entry.definition.outputSchema ? { structuredContent: { result: text } } : {}) };
    } catch (error) {
      const text = error instanceof Error ? error.message.slice(0, 1024) : "Tool call failed";
      return { isError: true, content: [{ type: "text" as const, text }] };
    }
  });
  return server;
}

function isLoopback(host: string): boolean {
  return host === "localhost" || host === "::1" || host === "[::1]" ||
    (isIP(host) === 4 && host.startsWith("127."));
}

function parseOrigin(value?: string): URL | undefined {
  if (!value) return undefined;
  const origin = new URL(value);
  if (!["https:", "http:"].includes(origin.protocol) || origin.username || origin.password ||
      origin.pathname !== "/" || origin.search || origin.hash) throw new Error("MCP_PUBLIC_ORIGIN must be an HTTP(S) origin.");
  return origin;
}

function bearerMatches(header: string | undefined, token: Buffer): boolean {
  const supplied = Buffer.from(header?.match(/^Bearer ([^\s]+)$/i)?.[1] ?? "");
  return token.length === supplied.length && timingSafeEqual(token, supplied);
}

function reply(res: ServerResponse, status: number, message: string): void {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32000, message } }));
}

function checkOrigin(req: IncomingMessage, res: ServerResponse, options: HttpOptions, publicOrigin?: URL): boolean {
  const host = req.headers.host?.toLowerCase();
  if (!host || !/^(?:\[[\da-f:]+\]|[a-z\d.-]+)(?::\d{1,5})?$/.test(host)) return false;
  let requested: URL;
  try {
    requested = new URL(`${options.tls ? "https" : "http"}://${host}`);
  } catch {
    return false;
  }
  const allowed = options.allowedHosts?.includes(host) || options.allowedHosts?.includes(requested.hostname);
  if (options.allowedHosts?.length && !allowed) return false;
  if (isLoopback(options.host) && !isLoopback(requested.hostname) && host !== publicOrigin?.host && !allowed) return false;
  const origin = req.headers.origin;
  if (origin === undefined || options.protectOrigin === false) return true;
  if (origin !== publicOrigin?.origin && !options.allowedOrigins?.includes(origin) &&
      !(isLoopback(requested.hostname) && origin === requested.origin)) return false;
  res.setHeader("Vary", "Origin");
  res.setHeader("Access-Control-Allow-Origin", origin);
  res.setHeader("Access-Control-Allow-Headers", ["Authorization", "Content-Type", "MCP-Protocol-Version", "Mcp-Session-Id", "Accept",
    "X-Atlassian-Bitbucket-Personal-Token", "X-Atlassian-Bitbucket-Access-Token", "X-Atlassian-Bitbucket-Url"].join(", "));
  res.setHeader("Access-Control-Expose-Headers", "Mcp-Session-Id");
  return true;
}

interface RequestToolset {
  tools: Tool[] | (() => Tool[]);
  identity: string;
  env?: NodeJS.ProcessEnv;
}

export interface HttpOptions {
  host: string;
  port: number;
  token?: string;
  publicOrigin?: string;
  transport?: "streamable-http" | "sse";
  stateless?: boolean;
  path?: string;
  tls?: ServerOptions;
  protectOrigin?: boolean;
  allowedHosts?: string[];
  allowedOrigins?: string[];
  authenticate?: (req: IncomingMessage) => RequestToolset | undefined | Promise<RequestToolset | undefined>;
  oauth?: {
    challenge: string;
    handle(path: string, req: IncomingMessage, res: ServerResponse): boolean;
  };
}

interface Session {
  transport: StreamableHTTPServerTransport | SSEServerTransport;
  identity: string;
  seen: number;
}

export async function startHttpServer(tools: Tool[], options: HttpOptions) {
  const publicOrigin = parseOrigin(options.publicOrigin);
  if ((!isLoopback(options.host) || (publicOrigin && !isLoopback(publicOrigin.hostname))) && !options.token && !options.authenticate) {
    throw new Error("Set MCP_HTTP_TOKEN when serving on a non-loopback host or public origin.");
  }
  if (options.token && /\s/.test(options.token)) throw new Error("MCP_HTTP_TOKEN must not contain whitespace.");
  const token = options.token ? Buffer.from(options.token) : undefined;
  const isSse = options.transport === "sse";
  const path = options.path ?? (isSse ? "/sse" : "/mcp");
  if (!path.startsWith("/") || path.includes("?") || path.includes("#")) throw new Error("Invalid MCP path.");
  const stateless = !isSse && (options.stateless ?? true);
  const sessions = new Map<string, Session>();
  function match(id: unknown, user: RequestToolset) {
    const session = typeof id === "string" ? sessions.get(id) : undefined;
    if (session?.identity !== user.identity) return;
    session.seen = Date.now();
    return session;
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const uri = new URL(req.url ?? "/", "http://localhost");
    if (uri.pathname === "/healthz" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ status: "ok" }));
      return;
    }
    const messages = uri.pathname.replace(/\/$/, "") === "/messages";
    if (!checkOrigin(req, res, options, publicOrigin)) return reply(res, 403, "Host or origin refused");
    if (options.oauth?.handle(uri.pathname, req, res)) return;
    if (uri.pathname !== path && !(isSse && messages)) return reply(res, 404, "Endpoint not found");
    if (req.method === "OPTIONS") {
      res.writeHead(204, { "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS" }).end();
      return;
    }
    if (token && !bearerMatches(req.headers.authorization, token)) {
      res.setHeader("WWW-Authenticate", 'Bearer realm="mcp"');
      return reply(res, 401, "A valid MCP bearer token is required");
    }
    let user: RequestToolset | undefined;
    try {
      user = options.authenticate ? await options.authenticate(req) : { tools, identity: "default" };
    } catch {
      if (options.oauth) res.setHeader("WWW-Authenticate", options.oauth.challenge);
      return reply(res, 401, "Invalid Atlassian credential configuration");
    }
    if (!user) {
      if (options.oauth) res.setHeader("WWW-Authenticate", options.oauth.challenge);
      return reply(res, 401, "Atlassian credentials are required");
    }
    if (isSse && messages) {
      const session = match(uri.searchParams.get("sessionId"), user);
      if (!(session?.transport instanceof SSEServerTransport)) return reply(res, 404, "MCP session not found");
      return session.transport.handlePostMessage(req, res);
    }
    if (!isSse && !stateless && req.headers["mcp-session-id"]) {
      const session = match(req.headers["mcp-session-id"], user);
      if (!(session?.transport instanceof StreamableHTTPServerTransport)) return reply(res, 404, "MCP session not found");
      return session.transport.handleRequest(req, res);
    }
    if ((isSse && req.method !== "GET") || (!isSse && req.method !== "POST")) {
      res.setHeader("Allow", isSse ? "GET, OPTIONS" : "POST, OPTIONS");
      return reply(res, 405, "Method not allowed");
    }
    if (!stateless && sessions.size >= 512) return reply(res, 503, "Session capacity reached");
    const server = createMcpServer(typeof user.tools === "function" ? user.tools() : user.tools, user.env);
    if (isSse) {
      const transport = new SSEServerTransport("/messages/", res);
      const id = transport.sessionId;
      sessions.set(id, { transport, identity: user.identity, seen: Date.now() });
      server.onclose = () => { sessions.delete(id); };
      try {
        await server.connect(transport);
      } catch (error) {
        sessions.delete(id);
        await server.close();
        throw error;
      }
      return;
    }

    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: stateless ? undefined : randomUUID,
      enableJsonResponse: true,
      onsessioninitialized(id) { sessions.set(id, { transport, identity: user.identity, seen: Date.now() }); },
      onsessionclosed(id) { sessions.delete(id); },
    });
    server.onclose = () => { if (transport.sessionId) sessions.delete(transport.sessionId); };
    res.once("close", () => {
      if (!transport.sessionId) void server.close().catch(() => {});
    });
    await server.connect(transport);
    await transport.handleRequest(req, res);
  }
  function listener(req: IncomingMessage, res: ServerResponse) {
    void handle(req, res).catch(() => {
      if (!res.headersSent) reply(res, 500, "MCP request failed");
      else res.destroy();
    });
  }
  const http = options.tls ? createHttpsServer(options.tls, listener) : createServer(listener);
  const expiry = setInterval(() => {
    for (const [id, session] of sessions) if (Date.now() - session.seen > 1_800_000) {
      sessions.delete(id);
      void session.transport.close();
    }
  }, 60_000);
  expiry.unref();
  http.on("close", () => {
    clearInterval(expiry);
    for (const session of sessions.values()) void session.transport.close();
    sessions.clear();
  });
  await new Promise<void>((resolve, reject) => {
    http.once("error", reject);
    http.listen(options.port, options.host, () => {
      http.off("error", reject);
      resolve();
    });
  });
  return http;
}
