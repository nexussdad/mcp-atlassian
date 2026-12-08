import { setTimeout as delay } from "node:timers/promises";
import type { Dispatcher } from "undici";
import type { z } from "zod";
import type { ContentBlock } from "@modelcontextprotocol/sdk/types.js";

export class MediaResult {
  constructor(readonly content: ContentBlock[]) {}
}

export interface Tool {
  name: string;
  description: string;
  input: z.ZodRawShape;
  write?: boolean;
  toolset?: string;
  // The MCP server validates each call against this tool's input schema.
  run(args: Record<string, any>): Promise<unknown>;
}

export function segment(value: string | number): string {
  const raw = String(value);
  if (!raw || raw === "." || raw === "..") throw new Error("Invalid API path segment");
  return encodeURIComponent(raw);
}

export function basic(username: string, token: string): string {
  if (username.includes(":")) throw new Error("Invalid username for Basic authentication");
  return "Basic " + Buffer.from(username + ":" + token, "utf8").toString("base64");
}

interface RequestOptions {
  method?: string;
  query?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
  text?: boolean;
  acceptedLocation?: boolean;
  experimentalApi?: boolean;
  bytes?: boolean;
  form?: FormData;
  cloudMedia?: boolean;
  maxBytes?: number;
  captureError?: boolean;
  includeHeaders?: boolean;
  skipXsrfCheck?: boolean;
  acceptRedirect?: boolean;
  redirectWithin?: string;
}

export const maxResponseBytes = 8 * 1024 * 1024;

export async function readBody(response: Response, maxBytes: number): Promise<Buffer> {
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        throw new Error("Atlassian response exceeds the size limit. Request fewer results or a smaller file.");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, size);
}

export type RequestDispatcher = Dispatcher | ((url: URL) => Promise<Dispatcher[]>);

export class ApiError extends Error {
  constructor(readonly status: number, method: string, readonly detail?: string) {
    super(`Atlassian API returned HTTP ${status} for ${method}`);
  }
}

export interface ApiOptions {
  dispatcher?: RequestDispatcher;
  timeout?: number;
  maxBytes?: number;
  customHeaders?: Headers;
  retryTotal?: number;
  retryBackoff?: number;
  includeWrites?: boolean;
  retryMaxWait?: number;
  ignoreRetryAfter?: boolean;
  rateLimit?: number;
  concurrency?: number;
  circuitThreshold?: number;
  circuitCooldown?: number;
  debug?: (method: string, status: number) => void;
}

export class Api {
  private readonly base: URL;
  private inFlight = 0;
  private readonly queue: (() => void)[] = [];
  private nextRequestAt = 0;
  private consecutiveFailures = 0;
  private suspendedUntil = 0;

  constructor(baseUrl: string, private readonly authorization: string | (() => Promise<string>),
    private readonly defaults: ApiOptions = {}) {
    this.base = new URL(baseUrl);
    if (!["https:", "http:"].includes(this.base.protocol) || this.base.username ||
        this.base.password || this.base.search || this.base.hash) {
      throw new Error("Configure an HTTP(S) service URL without credentials, query or fragment");
    }
    if (!this.base.pathname.endsWith("/")) this.base.pathname += "/";
  }

  private requireSameBase(url: URL): void {
    if (url.origin !== this.base.origin || url.username || url.password ||
        !url.pathname.startsWith(this.base.pathname)) {
      throw new Error("Request would leave the configured Atlassian service URL");
    }
  }

  // Atlassian returns both absolute links and links relative to the site's context.
  relativeLink(link: string): string {
    if (!link || link.startsWith("//") || link.includes("\\")) throw new Error("Invalid attachment link");
    if (link.startsWith("/") && !link.startsWith(this.base.pathname)) link = link.slice(1);
    const target = new URL(link, this.base);
    this.requireSameBase(target);
    return target.pathname.slice(this.base.pathname.length) + target.search;
  }

  async request(path: string, options: RequestOptions = {}): Promise<any> {
    if (Date.now() < this.suspendedUntil) throw new Error("Atlassian connection is cooling down after repeated errors.");
    const maximum = this.defaults.concurrency ?? Infinity;
    if (maximum > 0 && this.inFlight >= maximum) await new Promise<void>(resolve => this.queue.push(resolve));
    else this.inFlight++;
    try {
      if (this.defaults.rateLimit && this.defaults.rateLimit > 0) {
        const now = Date.now();
        const start = Math.max(now, this.nextRequestAt);
        this.nextRequestAt = start + 1000 / this.defaults.rateLimit;
        if (start > now) await delay(start - now);
      }
      const result = await this.send(path, options);
      this.consecutiveFailures = 0;
      return result;
    } catch (error) {
      const threshold = this.defaults.circuitThreshold ?? 0;
      const transient = error instanceof ApiError ? error.status >= 500 : error instanceof TypeError ||
        (error instanceof Error && ["TimeoutError", "AbortError"].includes(error.name));
      if (threshold > 0 && transient && ++this.consecutiveFailures >= threshold) {
        this.suspendedUntil = Date.now() + (this.defaults.circuitCooldown ?? 30) * 1000;
        this.consecutiveFailures = 0;
      }
      throw error;
    } finally {
      const next = this.queue.shift();
      if (next) next();
      else this.inFlight--;
    }
  }

  private async send(path: string, options: RequestOptions): Promise<any> {
    if (/^([a-z][a-z0-9+.-]*:|\/\/)/i.test(path) || path.includes("\\")) {
      throw new Error("Expected a relative Atlassian API path");
    }
    let url = new URL(path.replace(/^\/+/, ""), this.base);
    for (const [key, value] of Object.entries(options.query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
    const method = options.method ?? "GET";
    const headers = new Headers(this.defaults.customHeaders);
    headers.set("Accept", options.text || options.bytes ? "*/*" : "application/json");
    if (options.experimentalApi) headers.set("X-ExperimentalApi", "opt-in");
    const authorization = typeof this.authorization === "string" ? this.authorization : await this.authorization();
    if (authorization) headers.set("Authorization", authorization);
    if (options.body !== undefined) headers.set("Content-Type", "application/json");
    if (options.form || options.skipXsrfCheck) headers.set("X-Atlassian-Token", "no-check");
    const signal = AbortSignal.timeout(this.defaults.timeout ?? 60_000);
    let retries = 0;
    let redirects = 0;
    for (;;) {
      const externalMedia = options.cloudMedia && method === "GET" && options.bytes &&
        url.origin === "https://api.media.atlassian.com" && !url.username && !url.password;
      if (!externalMedia) this.requireSameBase(url);
      const init: RequestInit = {
        headers: externalMedia ? { Accept: "*/*" } : headers,
        method, signal, redirect: "manual", body: options.form ?? JSON.stringify(options.body),
      };
      const routing = externalMedia ? undefined : this.defaults.dispatcher;
      const routes = typeof routing === "function" ? await routing(url) : [routing];
      let response: Response | undefined;
      for (const [index, dispatcher] of routes.entries()) {
        try {
          const request: RequestInit & { dispatcher?: Dispatcher } = { ...init, dispatcher };
          response = await fetch(url, request);
          break;
        } catch (error) {
          const code = (error as { cause?: { code?: string } })?.cause?.code;
          if (index === routes.length - 1 || !["GET", "HEAD"].includes(method) || signal.aborted ||
              !["ECONNREFUSED", "ENETUNREACH", "EHOSTUNREACH", "ENOTFOUND", "UND_ERR_CONNECT_TIMEOUT"].includes(code ?? "")) throw error;
        }
      }
      if (!response) throw new Error("The proxy configuration returned no usable route.");
      this.defaults.debug?.(method, response.status);
      const location = response.headers.get("location");
      if (options.acceptRedirect && response.status >= 300 && response.status < 400 && location) {
        await response.body?.cancel();
        return null;
      }
      if (response.status >= 300 && response.status < 400 && location && method === "GET" && redirects < 3) {
        await response.body?.cancel();
        url = new URL(location, url);
        if (options.redirectWithin) {
          const prefix = new URL(options.redirectWithin, this.base);
          if (url.origin !== prefix.origin || !url.pathname.startsWith(prefix.pathname) || /%(?:2f|5c|25)/i.test(url.pathname)) {
            throw new Error("Bitbucket redirect would leave the selected repository.");
          }
          for (const [key, value] of Object.entries(options.query ?? {})) {
            if (value !== undefined) url.searchParams.set(key, String(value));
          }
        }
        redirects++;
        continue;
      }
      if (!response.ok) {
        const detail = options.captureError ? (await readBody(response, 16 * 1024).catch(() => Buffer.alloc(0))).toString("utf8") : undefined;
        if (!options.captureError) await response.body?.cancel();
        const retryable = method === "GET" || method === "HEAD" || (method === "POST" &&
          /(?:\/search(?:\/jql)?|\/changelog\/bulkfetch)$/.test(url.pathname));
        if ((retryable || this.defaults.includeWrites) && [429, 502, 503, 504].includes(response.status) &&
            retries < Math.min(10, this.defaults.retryTotal ?? 0)) {
          const header = response.headers.get("Retry-After");
          const value = header && !this.defaults.ignoreRetryAfter
            ? (/^\d+$/.test(header) ? Number(header) : (Date.parse(header) - Date.now()) / 1000) : NaN;
          const backoff = Number.isFinite(value) ? value : (this.defaults.retryBackoff ?? 1) * 2 ** retries;
          if (backoff <= (this.defaults.retryMaxWait ?? 60)) {
            await delay(Math.max(0, backoff * 1000), undefined, { signal });
            retries++;
            continue;
          }
        }
        throw new ApiError(response.status, method, detail);
      }
      if (options.acceptedLocation && response.status === 202) {
        await response.body?.cancel();
        return { status: 202, location: response.headers.get("location") };
      }
      const bytes = await readBody(response, options.maxBytes ?? this.defaults.maxBytes ?? maxResponseBytes);
      if (options.bytes) return bytes;
      const content = bytes.toString("utf8");
      if (options.text) return content;
      if (!content.trim()) return null;
      try {
        const data: unknown = JSON.parse(content);
        return options.includeHeaders ? { data, headers: response.headers } : data;
      } catch {
        throw new Error("Expected JSON from the Atlassian API. Check the service URL and credentials.");
      }
    }
  }
}
