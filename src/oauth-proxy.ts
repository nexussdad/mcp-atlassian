import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import express, { type Response } from "express";
import type { AuthorizationParams, OAuthServerProvider } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import { InvalidClientMetadataError, InvalidGrantError, InvalidRequestError, InvalidTokenError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import { getOAuthProtectedResourceMetadataUrl, mcpAuthRouter } from "@modelcontextprotocol/sdk/server/auth/router.js";
import type { OAuthClientInformationFull, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import { application, exchange, type OAuthCredentials } from "./oauth.js";
import { openOAuthStorage } from "./oauth-storage.js";
import { cloudHostname, truthy } from "./auth.js";

const secret = () => randomBytes(32).toString("base64url");
const digest = (value: string) => createHash("sha256").update(value).digest("base64url");
const fields = (text?: string) => (text ?? "").split(/[\s,]+/).filter(Boolean);
const html = (value: string) => value.replace(/[&<>'"]/g, c => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;"})[c]!);

type Flow = {
  clientId: string;
  params: Pick<AuthorizationParams, "redirectUri" | "state" | "codeChallenge" | "scopes">;
  verifier: string;
  browser: string;
  expiry: number;
};

interface Grant {
  clientId: string;
  upstream: OAuthCredentials;
  scopes: string[];
  expiry: number;
}

function sameSecret(a: string, b: string) {
  const left = Buffer.from(a), right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

function loopback(url: URL) {
  return ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
}

export async function oauthProxy(env: NodeJS.ProcessEnv, path: string) {
  const target = env.JIRA_URL ?? env.CONFLUENCE_URL;
  if (!target) throw new Error("OAuth proxy needs an Atlassian service URL.");
  const source = new URL(target);
  const product = env.JIRA_URL ? "JIRA" : "CONFLUENCE";
  const cloud = env[product + "_DEPLOYMENT"] ? env[product + "_DEPLOYMENT"] === "cloud" : cloudHostname(source.hostname);
  const upstream = application(env, cloud ? undefined : product);
  const callback = upstream.callback;
  const base = new URL(env.PUBLIC_BASE_URL || ".", callback.origin + "/");
  if (!["https:", "http:"].includes(base.protocol) || (base.protocol === "http:" && !loopback(base)) ||
      base.username || base.password || base.search || base.hash ||
      callback.origin !== base.origin || callback.pathname === path || callback.search || callback.hash) {
    throw new Error("OAuth proxy requires a valid public HTTPS URL and a distinct same-origin callback path.");
  }
  const scopes = fields(upstream.scope);
  const resource = new URL(base.pathname.replace(/\/$/, "") + path, base.origin);
  const redirects = fields(env.ATLASSIAN_OAUTH_ALLOWED_CLIENT_REDIRECT_URIS ??
    "http://localhost:*,http://127.0.0.1:*,https://chatgpt.com/connector_platform_oauth_redirect,https://chat.openai.com/connector_platform_oauth_redirect");
  const grants = fields(env.ATLASSIAN_OAUTH_ALLOWED_GRANT_TYPES || "authorization_code,refresh_token");
  const storage = await openOAuthStorage(env, upstream.secret, JSON.stringify([resource.href, source.href, upstream.clientId, env.ATLASSIAN_OAUTH_CLOUD_ID]));
  const clients = storage<{ value: OAuthClientInformationFull; expiry: number }>("clients", 1000);
  const consent = storage<Flow>("consent", 1000);
  const pending = storage<Flow>("pending", 1000);
  const codes = storage<{ flow: Flow; code: string; expiry: number }>("codes", 1000);
  const access = storage<Grant>("access", 2000);
  const refresh = storage<Grant>("refresh", 2000);
  const secure = callback.protocol === "https:";
  const cookie = "mcp-atlassian-oauth";
  const consentCookie = "mcp-atlassian-consent";
  const requireConsent = truthy(env.ATLASSIAN_OAUTH_REQUIRE_CONSENT ?? "true");
  const consentPath = "/consent";
  const ttl = 5 * 60_000;

  function checkRedirect(raw: string) {
    const url = new URL(raw);
    if (url.username || url.password || url.hash || (url.protocol !== "https:" && !(url.protocol === "http:" && loopback(url)))) return false;
    return redirects.some(rule => {
      if (rule === raw) return true;
      if (!rule.includes(":*") || !loopback(url) || url.protocol !== "http:") return false;
      const parsed = new URL(rule.replace(":*", ":12345"));
      return parsed.hostname === url.hostname && (parsed.pathname === "/" || parsed.pathname === url.pathname) &&
        parsed.search === url.search;
    });
  }

  function browserCookie(req: IncomingMessage, name: string) {
    return req.headers.cookie?.split(/;\s*/).find(value => value.startsWith(name + "="))?.slice(name.length + 1);
  }

  async function beginAtlassian(state: string, flow: Flow, res: Response) {
    await pending.put(digest(state), flow);
    const url = new URL(upstream.authorizeUrl);
    url.search = new URLSearchParams({
      client_id: upstream.clientId, redirect_uri: callback.href, scope: scopes.join(" "), state, response_type: "code",
      ...(cloud ? { audience: "api.atlassian.com", prompt: "consent" }
        : { code_challenge: digest(flow.verifier), code_challenge_method: "S256" }),
    }).toString();
    res.cookie(cookie, flow.browser, { httpOnly: true, secure, sameSite: "lax", maxAge: ttl, path: callback.pathname });
    res.setHeader("Cache-Control", "no-store").redirect(url.href);
  }

  async function tokens(clientId: string, upstream: OAuthCredentials, scopes: string[]): Promise<OAuthTokens> {
    const token = secret();
    await access.put(digest(token), { clientId, upstream, scopes, expiry: upstream.expires_at });
    let refreshToken: string | undefined;
    if (upstream.refresh_token && grants.includes("refresh_token")) {
      refreshToken = secret();
      try { await refresh.put(digest(refreshToken), { clientId, upstream, scopes, expiry: Date.now() + 30 * 86_400_000 }); }
      catch (error) { await access.take(digest(token)); throw error; }
    }
    return { access_token: token, token_type: "Bearer", expires_in: Math.max(0, Math.floor((upstream.expires_at - Date.now()) / 1000)),
      scope: scopes.join(" "), refresh_token: refreshToken };
  }

  const provider: OAuthServerProvider = {
    clientsStore: {
      async getClient(id) {
        return (await clients.get(id))?.value;
      },
      async registerClient(client) {
        if (!client.redirect_uris.length || client.redirect_uris.length > 8 ||
            client.redirect_uris.some(uri => !checkRedirect(uri))) throw new InvalidClientMetadataError("OAuth client redirect URI is not allowed.");
        if (client.grant_types?.some(type => !grants.includes(type))) throw new InvalidClientMetadataError("OAuth client grant is not allowed.");
        const value = { ...client, client_id: secret(), client_id_issued_at: Math.floor(Date.now() / 1000) };
        await clients.put(value.client_id, { value, expiry: Date.now() + 30 * 86_400_000 });
        return value;
      },
    },
    async authorize(client, params, res: Response) {
      if (params.resource && params.resource.href !== resource.href) throw new InvalidRequestError("Invalid resource indicator.");
      if (!checkRedirect(params.redirectUri) || (params.state?.length ?? 0) > 512) throw new InvalidRequestError("Invalid authorization request.");
      if (params.scopes?.some(scope => !scopes.includes(scope))) throw new InvalidRequestError("Requested scope is unavailable.");
      const state = secret();
      const flow: Flow = { clientId: client.client_id, params, verifier: secret(), browser: secret(), expiry: Date.now() + ttl };
      if (!requireConsent) return beginAtlassian(state, flow, res);
      await consent.put(digest(state), flow);
      res.cookie(consentCookie, flow.browser, { httpOnly: true, secure, sameSite: "strict", maxAge: ttl, path: consentPath });
      const clientName = html(client.client_name || new URL(params.redirectUri).host);
      res.set({ "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'" });
      res.type("html").send(`<!doctype html><html lang="en"><meta charset="utf-8"><title>Authorize MCP Atlassian</title>
        <h1>Authorize MCP Atlassian</h1><p>${clientName} requests access to ${html(source.host)}.</p>
        <p>${html((params.scopes?.length ? params.scopes : scopes).join(" "))}</p>
        <form method="post" action="${consentPath}"><input type="hidden" name="state" value="${state}">
        <button name="decision" value="approve">Continue to Atlassian</button><button name="decision" value="deny">Deny</button></form></html>`);
    },
    async challengeForAuthorizationCode(client, code) {
      const cached = await codes.get(digest(code));
      if (!cached || cached.flow.clientId !== client.client_id) throw new InvalidGrantError("Invalid authorization code.");
      return cached.flow.params.codeChallenge;
    },
    async exchangeAuthorizationCode(client, code, _verifier, redirect, requested) {
      const key = digest(code);
      const cached = await codes.get(key);
      if (!cached || cached.flow.clientId !== client.client_id ||
          redirect !== cached.flow.params.redirectUri || (requested && requested.href !== resource.href)) {
        throw new InvalidGrantError("Invalid authorization code.");
      }
      if (!await codes.take(key)) throw new InvalidGrantError("Invalid authorization code.");
      const token = await exchange(upstream, {
        grant_type: "authorization_code", code: cached.code, redirect_uri: callback.href,
        ...(cloud ? {} : { code_verifier: cached.flow.verifier }),
      }).catch(() => { throw new InvalidGrantError("Atlassian refused the authorization code."); });
      return tokens(client.client_id, token, cached.flow.params.scopes?.length ? cached.flow.params.scopes : scopes);
    },
    async exchangeRefreshToken(client, token, subset, requested) {
      if (!grants.includes("refresh_token") || (requested && requested.href !== resource.href)) throw new InvalidGrantError("Invalid refresh request.");
      const key = digest(token);
      const grant = await refresh.get(key);
      if (!grant?.upstream.refresh_token || grant.clientId !== client.client_id || subset?.some(scope => !grant.scopes.includes(scope)) ||
          !await refresh.take(key)) throw new InvalidGrantError("Invalid refresh request.");
      const refreshed = await exchange(upstream, { grant_type: "refresh_token", refresh_token: grant.upstream.refresh_token })
        .catch(() => { throw new InvalidGrantError("Atlassian refused the refresh token."); });
      return tokens(client.client_id, { ...refreshed, refresh_token: refreshed.refresh_token ?? grant.upstream.refresh_token }, subset ?? grant.scopes);
    },
    async revokeToken(client, request) {
      const key = digest(request.token);
      for (const table of [access, refresh]) if ((await table.get(key))?.clientId === client.client_id) await table.take(key);
    },
    async verifyAccessToken(token) {
      const grant = await access.get(digest(token));
      if (!grant) throw new InvalidTokenError("Invalid or expired MCP access token.");
      return { token, clientId: grant.clientId, scopes: grant.scopes, expiresAt: Math.floor(grant.expiry / 1000),
        resource, extra: { upstreamToken: grant.upstream.access_token } };
    },
  };

  const gateway = express();
  gateway.disable("x-powered-by");
  gateway.post(consentPath, express.urlencoded({ extended: false, limit: "8kb" }), async (req, res) => {
    const { state, decision } = req.body ?? {};
    if (typeof state !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(state) || !["approve", "deny"].includes(decision)) {
      res.status(400).send("Invalid OAuth consent request.");
      return;
    }
    const key = digest(state);
    const flow = await consent.get(key);
    const browser = browserCookie(req, consentCookie);
    if (!flow || !browser || !sameSecret(browser, flow.browser) || !checkRedirect(flow.params.redirectUri) || !await consent.take(key)) {
      res.status(400).send("Invalid OAuth consent request.");
      return;
    }
    res.clearCookie(consentCookie, { httpOnly: true, secure, sameSite: "strict", path: consentPath });
    if (decision === "approve") {
      await beginAtlassian(state, { ...flow, expiry: Date.now() + ttl }, res);
    } else {
      const redirect = new URL(flow.params.redirectUri);
      redirect.searchParams.set("error", "access_denied");
      if (flow.params.state) redirect.searchParams.set("state", flow.params.state);
      res.setHeader("Cache-Control", "no-store").redirect(redirect.href);
    }
  });
  gateway.get(callback.pathname, async (req, res) => {
    const state = typeof req.query.state === "string" ? req.query.state : "";
    const key = digest(state);
    const flow = await pending.get(key);
    const browser = browserCookie(req, cookie);
    if (!flow || !browser || !sameSecret(browser, flow.browser) || !checkRedirect(flow.params.redirectUri) || !await pending.take(key)) {
      res.status(400).send("Invalid OAuth callback.");
      return;
    }
    res.clearCookie(cookie, { httpOnly: true, secure, sameSite: "lax", path: callback.pathname });
    res.setHeader("Cache-Control", "no-store");
    const redirect = new URL(flow.params.redirectUri);
    if (flow.params.state) redirect.searchParams.set("state", flow.params.state);
    const upstreamCode = req.query.code;
    if (typeof upstreamCode !== "string" || !upstreamCode || upstreamCode.length > 4096) {
      redirect.searchParams.set("error", "access_denied");
    } else {
      const issued = secret();
      try { await codes.put(digest(issued), { flow, code: upstreamCode, expiry: Date.now() + 60_000 }); }
      catch { res.status(503).send("OAuth service capacity reached."); return; }
      redirect.searchParams.set("code", issued);
    }
    res.redirect(redirect.href);
  });
  gateway.use(mcpAuthRouter({ provider, issuerUrl: base, resourceServerUrl: resource, scopesSupported: scopes }));
  const routed = new Set([callback.pathname, consentPath, "/authorize", "/register", "/token", "/revoke",
    "/.well-known/oauth-authorization-server", new URL(getOAuthProtectedResourceMetadataUrl(resource)).pathname]);
  return {
    origin: base.origin,
    challenge: 'Bearer resource_metadata="' + getOAuthProtectedResourceMetadataUrl(resource) + '"',
    handle(path: string, req: IncomingMessage, res: ServerResponse): boolean {
      if (!routed.has(path)) return false;
      gateway(req, res);
      return true;
    },
    async authorize(req: IncomingMessage) {
      const received = req.headers.authorization?.match(/^Bearer ([^\s]+)$/i)?.[1];
      if (!received) return;
      const authInfo = await provider.verifyAccessToken(received);
      const upstreamToken = authInfo.extra?.upstreamToken;
      if (typeof upstreamToken !== "string") return;
      const active: NodeJS.ProcessEnv = { ...env, ATLASSIAN_OAUTH_ACCESS_TOKEN: upstreamToken };
      delete active.ATLASSIAN_OAUTH_TOKEN_FILE;
      delete active.JIRA_OAUTH_ACCESS_TOKEN;
      delete active.CONFLUENCE_OAUTH_ACCESS_TOKEN;
      delete active.BITBUCKET_URL;
      if (!cloud) for (const key of ["JIRA_URL", "CONFLUENCE_URL"]) {
        const url = active[key];
        if (url && new URL(url).origin !== source.origin) delete active[key];
      }
      return { env: active, identity: digest(received) };
    },
  };
}
