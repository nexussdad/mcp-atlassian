import { savedOAuth } from "./oauth.js";
import { exec } from "node:child_process";
import { readFileSync } from "node:fs";
import * as nodeTls from "node:tls";
import { promisify } from "node:util";
import { Agent, buildConnector, EnvHttpProxyAgent, type Dispatcher } from "undici";
import { SocksClient } from "socks";
import { Api, basic, type RequestDispatcher } from "./core.js";
import { bypassProxy, pacDispatcher } from "./pac.js";
import { guardedLookup } from "./request-urls.js";

export type Product = "JIRA" | "CONFLUENCE" | "BITBUCKET";
const execute = promisify(exec);
const cloudSuffixes = ["atlassian.net", "jira.com", "jira-dev.com", "atlassian.com", "atlassian-us-gov.net", "atlassian-us-gov-mod.net"];
export const truthy = (v?: string): boolean => /^(1|true|yes|on)$/i.test(v?.trim() ?? "");
export const cloudHostname = (host: string) => cloudSuffixes.some(name => host.replace(/\.$/, "") === name || host.replace(/\.$/, "").endsWith("." + name));
export const productCloudHostname = (product: Product, host: string) => product === "BITBUCKET"
  ? ["bitbucket.org", "api.bitbucket.org"].includes(host.replace(/\.$/, "")) : cloudHostname(host);

interface Service {
  cloud: boolean;
  url: string;
  api: Api;
  requestAuthorization: () => Promise<string>;
  dispatcher?: RequestDispatcher;
  authMode: "oauth" | "pat" | "basic" | "external";
}

function safeHeaders(value?: string) {
  const result = new Headers();
  for (const field of value?.split(",") ?? []) {
    if (!field.trim()) continue;
    const boundary = field.indexOf("=");
    if (boundary < 1) throw new Error("Custom headers use name=value.");
    const name = field.slice(0, boundary).trim().toLowerCase();
    if (["authorization", "proxy-authorization", "host", "connection", "transfer-encoding", "content-length"].includes(name)) {
      throw new Error(`Header ${name} must be configured through the connection settings.`);
    }
    result.set(name, field.slice(boundary + 1).trim());
  }
  return result;
}

function dispatcherFor(env: NodeJS.ProcessEnv, product: Product): RequestDispatcher | undefined {
  const caFile = env.REQUESTS_CA_BUNDLE || env.SSL_CERT_FILE || env.CURL_CA_BUNDLE;
  const cert = env[product + "_CLIENT_CERT"];
  const key = env[product + "_CLIENT_KEY"];
  const verify = env[product + "_SSL_VERIFY"];
  const dnsGuard = env["_MCP_ATLASSIAN_DNS_" + product];
  const httpProxy = env[product + "_HTTP_PROXY"] ?? env.http_proxy ?? env.HTTP_PROXY ?? "";
  const httpsProxy = env[product + "_HTTPS_PROXY"] ?? env.https_proxy ?? env.HTTPS_PROXY ?? "";
  const noProxy = env[product + "_NO_PROXY"] ?? env.no_proxy ?? env.NO_PROXY ?? "";
  const socks = env[product + "_SOCKS_PROXY"] || env.SOCKS_PROXY;
  const wpad = truthy(env[product + "_PROXY_WPAD_ENABLE"] ?? env.ATLASSIAN_PROXY_WPAD_ENABLE);
  if (!httpProxy && !httpsProxy && !socks && !caFile && !cert && !key && !verify && !wpad && !dnsGuard) return;
  if (key && !cert) throw new Error(`${product}_CLIENT_KEY requires a client certificate.`);
  const bootstrap = {
    ...(caFile ? { ca: [...((nodeTls.getCACertificates?.("default")) ?? nodeTls.rootCertificates), readFileSync(caFile, "utf8")] } : {}),
    rejectUnauthorized: !verify || truthy(verify),
  };
  const tls = {
    ...bootstrap,
    ...(cert ? { cert: readFileSync(cert) } : {}),
    ...(key ? { key: readFileSync(key) } : {}),
    passphrase: env[product + "_CLIENT_KEY_PASSWORD"],
  };
  if (dnsGuard) return new Agent({ connect: { ...tls, lookup: guardedLookup(dnsGuard === "allowlisted") } });
  function socksAgent(proxy: URL): Dispatcher {
    if (!["socks5:", "socks5h:", "socks4:", "socks4a:"].includes(proxy.protocol) || !proxy.hostname || proxy.search || proxy.hash) {
      throw new Error("Invalid SOCKS proxy URL.");
    }
    const direct = buildConnector(tls);
    return new Agent({ connect(options, callback) {
      const host = options.hostname.replace(/^\[|\]$/g, "");
      const port = Number(options.port || (options.protocol === "https:" ? 443 : 80));
      if (bypassProxy(new URL(`${options.protocol}//${options.hostname}:${port}`), noProxy)) return direct(options, callback);
      const type = proxy.protocol.startsWith("socks4") ? 4 : 5;
      void SocksClient.createConnection({
        command: "connect",
        proxy: {
          host: proxy.hostname.replace(/^\[|\]$/g, ""), port: Number(proxy.port || 1080), type,
          userId: proxy.username ? decodeURIComponent(proxy.username) : undefined,
          password: proxy.password ? decodeURIComponent(proxy.password) : undefined,
        },
        destination: { host, port },
      }).then(({ socket }) => {
        if (options.protocol === "https:") direct({ ...options, httpSocket: socket }, callback);
        else callback(null, socket);
      }, () => callback(new Error("SOCKS proxy connection failed."), null));
    } });
  }
  if (socks) return socksAgent(new URL(socks));
  if (httpProxy || httpsProxy) return new EnvHttpProxyAgent({
    httpProxy, httpsProxy: httpsProxy || httpProxy, noProxy, connect: tls, requestTls: tls, proxyTls: bootstrap, proxyTunnel: false,
  });
  if (wpad) return pacDispatcher(env[product + "_PROXY_WPAD_URL"] || env.ATLASSIAN_PROXY_WPAD_URL || "http://wpad/wpad.dat",
    tls, bootstrap, noProxy, socksAgent);
  return new Agent({ connect: tls });
}

function fromCommand(command: string, timeout: number): () => Promise<string> {
  let pending: Promise<string> | undefined;
  return () => {
    if (!pending) {
      pending = execute(command, { timeout, maxBuffer: 16 * 1024 }).then(({ stdout }) => {
        const token = stdout.trim();
        if (!token || /[\r\n]/.test(token)) throw new Error("Credential command must return one token.");
        return token;
      }, () => { throw new Error("Atlassian credential command failed."); });
      const current = pending;
      current.finally(() => {
        const timer = setTimeout(() => { if (pending === current) pending = undefined; }, 30_000);
        timer.unref();
      }).catch(() => {});
    }
    return pending;
  };
}

function bitbucketApiUrl(url: URL, cloud: boolean) {
  const path = url.pathname.replace(/\/+$/, "");
  if (productCloudHostname("BITBUCKET", url.hostname)) {
    if (!cloud || (path && path !== "/2.0") || url.port) {
      throw new Error("Set BITBUCKET_URL to the Bitbucket Cloud site root or its /2.0 API URL.");
    }
    return "https://api.bitbucket.org/2.0";
  }
  const root = new URL(url);
  if (cloud) root.pathname = path.endsWith("/2.0") ? path : path + "/2.0";
  else root.pathname = /\/rest\/api\/(?:1\.0|latest)$/.test(path) ? path : path + "/rest/api/1.0";
  return root.href;
}

export function productService(env: NodeJS.ProcessEnv, product: Product): Service | undefined {
  const base = env[product + "_URL"];
  if (!base) return;
  const url = new URL(base);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error(`${product}_URL must be HTTP(S) without credentials, query, or fragment.`);
  }
  const deployment = env[product + "_DEPLOYMENT"];
  if (deployment && deployment !== "cloud" && deployment !== "data-center") throw new Error(`Invalid ${product}_DEPLOYMENT.`);
  const cloud = deployment ? deployment === "cloud" : productCloudHostname(product, url.hostname);
  if (cloud && product === "CONFLUENCE" && url.pathname === "/") url.pathname = "/wiki";
  const pat = env[product + "_PERSONAL_TOKEN"];
  const patCommand = env[product + "_PERSONAL_TOKEN_COMMAND"];
  const user = env[product + "_USERNAME"];
  const token = env[product + "_API_TOKEN"];
  const tokenCommand = env[product + "_API_TOKEN_COMMAND"];
  const bitbucket = product === "BITBUCKET";
  const accessToken = bitbucket ? env.BITBUCKET_ACCESS_TOKEN : undefined;
  const accessCommand = bitbucket ? env.BITBUCKET_ACCESS_TOKEN_COMMAND : undefined;
  const oauth = bitbucket ? undefined : env[product + "_OAUTH_ACCESS_TOKEN"] ?? env.ATLASSIAN_OAUTH_ACCESS_TOKEN;
  const persisted = bitbucket || oauth ? undefined : savedOAuth(env, product, cloud);
  const cloudId = env.ATLASSIAN_OAUTH_CLOUD_ID ?? persisted?.cloudId;
  const commandTime = Math.max(1, Number(env.CREDENTIAL_COMMAND_TIMEOUT) || 30) * 1000;
  let authMode: Service["authMode"];
  let requestAuthorization: () => Promise<string>;
  if (oauth || persisted) {
    authMode = "oauth";
    requestAuthorization = persisted?.authorize ?? (async () => "Bearer " + oauth);
  } else if (accessToken || accessCommand || !cloud && (pat || patCommand)) {
    authMode = "pat";
    const bearer = accessToken || (!accessCommand ? pat : undefined);
    const credential = bearer ? async () => bearer : fromCommand((accessCommand || patCommand)!, commandTime);
    requestAuthorization = async () => "Bearer " + await credential();
  } else if (user && (token || tokenCommand)) {
    authMode = "basic";
    const credential = token ? async () => token : fromCommand(tokenCommand!, commandTime);
    requestAuthorization = async () => basic(user, await credential());
  } else {
    if (truthy(env.ATLASSIAN_EXTERNAL_AUTH_ENABLE)) {
      authMode = "external";
      requestAuthorization = async () => "";
    } else if (bitbucket && ["streamable-http", "sse"].includes(env.TRANSPORT?.toLowerCase() ?? "") && !truthy(env.IGNORE_HEADER_AUTH)) {
      return;
    } else {
      throw new Error(`Set ${product} credentials for the configured URL.`);
    }
  }
  let apiUrl = bitbucket ? bitbucketApiUrl(url, cloud) : url.href;
  if (cloud && authMode === "oauth") {
    if (!cloudId || !/^[a-zA-Z0-9-]+$/.test(cloudId)) throw new Error("Cloud OAuth requires ATLASSIAN_OAUTH_CLOUD_ID.");
    apiUrl = `https://api.atlassian.com/ex/${product.toLowerCase()}/${cloudId}${product === "CONFLUENCE" ? "/wiki" : ""}`;
  }
  const dispatcher = dispatcherFor(env, product);
  const headers = safeHeaders(env[product + "_CUSTOM_HEADERS"]);
  const forwarded = env["_MCP_ATLASSIAN_HEADERS_" + product];
  if (forwarded) for (const [name, value] of JSON.parse(forwarded)) headers.set(name, value);
  const api = new Api(apiUrl, requestAuthorization, {
    debug: truthy(env.MCP_VERY_VERBOSE) ? (method, status) => console.error(`${product} ${method} HTTP ${status}`) : undefined,
    dispatcher, timeout: (Number(env[product + "_TIMEOUT"]) || 75) * 1000,
    maxBytes: Number(env.ATLASSIAN_MAX_RESPONSE_BYTES) || 64 * 1024 * 1024,
    customHeaders: headers,
    retryTotal: env.ATLASSIAN_RETRY_TOTAL === undefined ? 3 : Number(env.ATLASSIAN_RETRY_TOTAL),
    retryBackoff: Number(env.ATLASSIAN_RETRY_BACKOFF ?? 1),
    includeWrites: truthy(env.ATLASSIAN_RETRY_INCLUDE_WRITES),
    retryMaxWait: Number(env.ATLASSIAN_RETRY_MAX_RETRY_AFTER ?? 60),
    ignoreRetryAfter: truthy(env.ATLASSIAN_RETRY_IGNORE_RETRY_AFTER),
    rateLimit: Number(env.ATLASSIAN_REQUESTS_PER_SECOND ?? 0),
    concurrency: Number(env.ATLASSIAN_MAX_CONCURRENT_REQUESTS ?? 4),
    circuitThreshold: Number(env.ATLASSIAN_CIRCUIT_BREAKER_THRESHOLD ?? 0),
    circuitCooldown: Number(env.ATLASSIAN_CIRCUIT_BREAKER_COOLDOWN ?? 30),
  });
  return { cloud, url: url.href, api, requestAuthorization, dispatcher, authMode };
}
