import { randomBytes, createHash } from "node:crypto";
import { createServer } from "node:http";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import type { Product } from "./auth.js";

export interface OAuthCredentials {
  access_token: string;
  refresh_token?: string;
  expires_at: number;
  client_id: string;
  cloud_id?: string;
  site_url?: string;
}

type OAuthApplication = {
  clientId: string;
  secret: string;
  callback: URL;
  authorizeUrl: string;
  tokenUrl: string;
  scope: string;
  cloud: boolean;
};

export function application(env: NodeJS.ProcessEnv, product?: Product): OAuthApplication {
  const site = product ? env[product + "_URL"] : undefined;
  const key = product ? product + "_OAUTH_" : "ATLASSIAN_OAUTH_";
  const clientId = env[key + "CLIENT_ID"] || env.ATLASSIAN_OAUTH_CLIENT_ID;
  const secret = env[key + "CLIENT_SECRET"] || env.ATLASSIAN_OAUTH_CLIENT_SECRET;
  if (!clientId || !secret) throw new Error("Configure the Atlassian OAuth client ID and secret.");
  const callback = new URL(env[key + "REDIRECT_URI"] || env.ATLASSIAN_OAUTH_REDIRECT_URI || "http://127.0.0.1:8080/callback");
  const url = site ? new URL(site) : undefined;
  if (url && (url.protocol !== "https:" || url.username || url.password || url.search || url.hash)) {
    throw new Error("Data Center OAuth requires a configured HTTPS service URL.");
  }
  const base = url?.href.replace(/\/$/, "");
  return {
    clientId, secret, callback, cloud: !url,
    authorizeUrl: base ? base + "/rest/oauth2/latest/authorize" : "https://auth.atlassian.com/authorize",
    tokenUrl: base ? base + "/rest/oauth2/latest/token" : "https://auth.atlassian.com/oauth/token",
    scope: env[key + "SCOPE"] || env.ATLASSIAN_OAUTH_SCOPE || (url ? "READ WRITE" :
      "read:jira-work write:jira-work read:jira-user read:confluence-space.summary read:confluence-content.all write:confluence-content search:confluence offline_access"),
  };
}

export async function exchange(app: OAuthApplication, params: Record<string, string>): Promise<OAuthCredentials> {
  const data = { ...params, client_id: app.clientId, client_secret: app.secret };
  const res = await fetch(app.tokenUrl, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(30_000),
    headers: { "Content-Type": app.cloud ? "application/json" : "application/x-www-form-urlencoded" },
    body: app.cloud ? JSON.stringify(data) : new URLSearchParams(data),
  });
  if (!res.ok) throw new Error(`Atlassian OAuth token request returned HTTP ${res.status}.`);
  const token = await res.json();
  if (typeof token.access_token !== "string" || !token.access_token || /\s/.test(token.access_token)) {
    throw new Error("Atlassian did not return an OAuth access token.");
  }
  return {
    access_token: token.access_token, refresh_token: token.refresh_token,
    expires_at: Date.now() + (Number(token.expires_in) || 3600) * 1000, client_id: app.clientId,
  };
}

async function store(path: string, record: OAuthCredentials) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temp = path + "." + randomBytes(6).toString("hex") + ".tmp";
  await writeFile(temp, JSON.stringify(record), { mode: 0o600, flag: "wx" });
  await rename(temp, path);
}

function credentialFile(env: NodeJS.ProcessEnv, product?: Product) {
  return (product ? env[product + "_OAUTH_TOKEN_FILE"] : undefined) || env.ATLASSIAN_OAUTH_TOKEN_FILE;
}

export function savedOAuth(env: NodeJS.ProcessEnv, product: Product, cloud: boolean) {
  const path = credentialFile(env, cloud ? undefined : product);
  if (!path) return;
  const app = application(env, cloud ? undefined : product);
  let pending: Promise<OAuthCredentials> | undefined;
  let current: OAuthCredentials | undefined;
  async function load() {
    const stored: OAuthCredentials = current ?? JSON.parse(await readFile(path!, "utf8"));
    if (stored.client_id !== app.clientId || (!cloud && stored.site_url !== env[product + "_URL"])) {
      throw new Error("OAuth credential file does not match this application and site.");
    }
    if (cloud && stored.cloud_id !== env.ATLASSIAN_OAUTH_CLOUD_ID) throw new Error("OAuth credential file does not match ATLASSIAN_OAUTH_CLOUD_ID.");
    if (stored.expires_at > Date.now() + 30_000) return stored;
    if (!stored.refresh_token) throw new Error("OAuth credentials expired. Run --oauth-setup again.");
    const refresh = await exchange(app, { grant_type: "refresh_token", refresh_token: stored.refresh_token });
    const latest = { ...stored, ...refresh, refresh_token: refresh.refresh_token ?? stored.refresh_token };
    await store(path!, latest);
    return latest;
  }
  return async () => {
    pending ??= load().then(record => (current = record)).finally(() => { pending = undefined; });
    return "Bearer " + (await pending).access_token;
  };
}

export async function setupOAuth(env: NodeJS.ProcessEnv) {
  const chosen = env.ATLASSIAN_OAUTH_SETUP_PRODUCT;
  if (chosen && chosen !== "JIRA" && chosen !== "CONFLUENCE") throw new Error("ATLASSIAN_OAUTH_SETUP_PRODUCT must be JIRA or CONFLUENCE.");
  const product = chosen as Product | undefined;
  if (product && !env[product + "_URL"]) throw new Error(`Set ${product}_URL for Data Center OAuth.`);
  const app = application(env, product);
  const local = app.callback;
  if (local.protocol !== "http:" || !["localhost", "127.0.0.1"].includes(local.hostname) ||
      !local.port || local.username || local.password || local.hash || local.search) {
    throw new Error("OAuth setup requires a loopback HTTP redirect URI with an explicit port.");
  }
  const state = randomBytes(32).toString("base64url");
  const verifier = randomBytes(32).toString("base64url");
  const url = new URL(app.authorizeUrl);
  url.search = new URLSearchParams({
    client_id: app.clientId, redirect_uri: local.href, state, scope: app.scope, response_type: "code",
    ...(app.cloud ? { audience: "api.atlassian.com", prompt: "consent" } : {
      code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256",
    }),
  }).toString();
  let finish: (code: string) => void;
  const code = new Promise<string>(resolve => { finish = resolve; });
  const server = createServer((req, res) => {
    const target = new URL(req.url ?? "/", local.origin);
    const value = target.searchParams.get("code");
    if (req.method !== "GET" || target.pathname !== local.pathname || target.searchParams.get("state") !== state || !value) {
      res.writeHead(400, { "Cache-Control": "no-store" }).end("Invalid OAuth callback.");
      return;
    }
    res.writeHead(200, { "Cache-Control": "no-store" }).end("Authorization received. Return to the terminal.");
    finish(value);
  });
  let timer: NodeJS.Timeout | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(Number(local.port), local.hostname, resolve);
    });
    console.error("Open this URL in your browser:\n" + url.href);
    const deadline = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("OAuth setup timed out.")), 300_000); });
    const record = await exchange(app, {
      grant_type: "authorization_code", code: await Promise.race([code, deadline]), redirect_uri: local.href,
      ...(app.cloud ? {} : { code_verifier: verifier }),
    });
    if (product) record.site_url = env[product + "_URL"];
    else {
      const res = await fetch("https://api.atlassian.com/oauth/token/accessible-resources", {
        headers: { Authorization: "Bearer " + record.access_token }, redirect: "error", signal: AbortSignal.timeout(30_000),
      });
      if (!res.ok) throw new Error("Unable to identify accessible Atlassian Cloud resources.");
      const sites = await res.json();
      const configured = env.ATLASSIAN_OAUTH_CLOUD_ID;
      const hosts = [env.JIRA_URL, env.CONFLUENCE_URL].filter(Boolean).map(site => new URL(site!).origin);
      const matches = sites.filter((site: { id: string; url: string }) =>
        configured ? site.id === configured : hosts.length === 0 || hosts.includes(new URL(site.url).origin));
      if (matches.length !== 1) throw new Error("Set ATLASSIAN_OAUTH_CLOUD_ID to the selected site and retry.");
      record.cloud_id = matches[0].id;
    }
    const path = credentialFile(env, product) || join(homedir(), ".config", "mcp-atlassian", `oauth-${product?.toLowerCase() ?? "cloud"}.json`);
    await store(path, record);
    console.error(`Saved credentials. Set ${product ? product + "_OAUTH_TOKEN_FILE" : "ATLASSIAN_OAUTH_TOKEN_FILE"}=${path}`);
    if (record.cloud_id) console.error("ATLASSIAN_OAUTH_CLOUD_ID=" + record.cloud_id);
  } finally {
    clearTimeout(timer);
    server.close();
    server.closeAllConnections();
  }
}
