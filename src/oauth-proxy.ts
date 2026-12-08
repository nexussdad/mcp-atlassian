import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import express, { type Response } from "express";
import type { AuthorizationParams, OAuthServerProvider } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import { InvalidClientMetadataError, InvalidGrantError, InvalidRequestError, InvalidTokenError, ServerError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import { getOAuthProtectedResourceMetadataUrl, mcpAuthRouter } from "@modelcontextprotocol/sdk/server/auth/router.js";
import type { OAuthClientInformationFull, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import { application, exchange, type OAuthCredentials } from "./oauth.js";

const secret = () => randomBytes(32).toString("base64url");
const digest = (value: string) => createHash("sha256").update(value).digest("base64url");
const fields = (text?: string) => (text ?? "").split(/[\s,]+/).filter(Boolean);

type Flow = {
  clientId: string;
  params: AuthorizationParams;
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

function limit<K, V extends { expiry: number }>(table: Map<K, V>, maximum: number) {
  for (const [key, value] of table) if (value.expiry <= Date.now()) table.delete(key);
  if (table.size >= maximum) throw new ServerError("OAuth service capacity reached. Try again later.");
}

function sameSecret(a: string, b: string) {
  const left = Buffer.from(a), right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

function loopback(url: URL) {
  return ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
}

export function oauthProxy(env: NodeJS.ProcessEnv, path: string) {
  const target = env.JIRA_URL ?? env.CONFLUENCE_URL;
  if (!target) throw new Error("OAuth proxy needs an Atlassian service URL.");
  const source = new URL(target);
  const cloud = /\.(?:atlassian\.net|atlassian\.com|jira\.com)$/i.test(source.hostname);
  const product = env.JIRA_URL ? "JIRA" : "CONFLUENCE";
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
  const redirects = fields(env.ATLASSIAN_OAUTH_ALLOWED_CLIENT_REDIRECT_URIS || "http://localhost:*,http://127.0.0.1:*");
  const grants = fields(env.ATLASSIAN_OAUTH_ALLOWED_GRANT_TYPES || "authorization_code,refresh_token");
  const clients = new Map<string, { value: OAuthClientInformationFull; expiry: number }>();
  const pending = new Map<string, Flow>();
  const codes = new Map<string, { flow: Flow; code: string; expiry: number }>();
  const access = new Map<string, Grant>();
  const refresh = new Map<string, Grant>();
  const secure = callback.protocol === "https:";
  const cookie = "mcp-atlassian-oauth";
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

  function checked(key: string, clientId: string, table: Map<string, Grant>) {
    const value = table.get(digest(key));
    if (!value || value.expiry < Date.now() || value.clientId !== clientId) throw new InvalidGrantError("Invalid or expired OAuth grant.");
    return value;
  }

  function tokens(clientId: string, upstream: OAuthCredentials, scopes: string[]): OAuthTokens {
    limit(access, 2_000);
    limit(refresh, 2_000);
    const token = secret();
    access.set(digest(token), { clientId, upstream, scopes, expiry: upstream.expires_at });
    let refreshToken: string | undefined;
    if (upstream.refresh_token && grants.includes("refresh_token")) {
      refreshToken = secret();
      refresh.set(digest(refreshToken), { clientId, upstream, scopes, expiry: Date.now() + 30 * 86_400_000 });
    }
    return { access_token: token, token_type: "Bearer", expires_in: Math.max(0, Math.floor((upstream.expires_at - Date.now()) / 1000)),
      scope: scopes.join(" "), refresh_token: refreshToken };
  }

  const provider: OAuthServerProvider = {
    clientsStore: {
      getClient(id) {
        const existing = clients.get(id);
        return existing && existing.expiry > Date.now() ? existing.value : undefined;
      },
      registerClient(client) {
        if (!client.redirect_uris.length || client.redirect_uris.length > 8 ||
            client.redirect_uris.some(uri => !checkRedirect(uri))) throw new InvalidClientMetadataError("OAuth client redirect URI is not allowed.");
        if (client.grant_types?.some(type => !grants.includes(type))) throw new InvalidClientMetadataError("OAuth client grant is not allowed.");
        limit(clients, 1_000);
        const value = { ...client, client_id: secret(), client_id_issued_at: Math.floor(Date.now() / 1000) };
        clients.set(value.client_id, { value, expiry: Date.now() + 30 * 86_400_000 });
        return value;
      },
    },
    async authorize(client, params, res: Response) {
      if (params.resource && params.resource.href !== resource.href) throw new InvalidRequestError("Invalid resource indicator.");
      if (!checkRedirect(params.redirectUri) || (params.state?.length ?? 0) > 512) throw new InvalidRequestError("Invalid authorization request.");
      if (params.scopes?.some(scope => !scopes.includes(scope))) throw new InvalidRequestError("Requested scope is unavailable.");
      limit(pending, 1_000);
      const state = secret();
      const verifier = secret();
      const browser = secret();
      pending.set(digest(state), { clientId: client.client_id, params, verifier, browser, expiry: Date.now() + ttl });
      const url = new URL(upstream.authorizeUrl);
      url.search = new URLSearchParams({
        client_id: upstream.clientId, redirect_uri: callback.href, scope: scopes.join(" "), state, response_type: "code",
        ...(cloud ? { audience: "api.atlassian.com", prompt: "consent" }
          : { code_challenge: digest(verifier), code_challenge_method: "S256" }),
      }).toString();
      res.cookie(cookie, browser, { httpOnly: true, secure, sameSite: "lax", maxAge: ttl, path: callback.pathname });
      res.setHeader("Cache-Control", "no-store").redirect(url.href);
    },
    async challengeForAuthorizationCode(client, code) {
      const cached = codes.get(digest(code));
      if (!cached || cached.expiry <= Date.now() || cached.flow.clientId !== client.client_id) throw new InvalidGrantError("Invalid authorization code.");
      return cached.flow.params.codeChallenge;
    },
    async exchangeAuthorizationCode(client, code, _verifier, redirect, requested) {
      const key = digest(code);
      const cached = codes.get(key);
      if (!cached || cached.expiry <= Date.now() || cached.flow.clientId !== client.client_id ||
          redirect !== cached.flow.params.redirectUri || (requested && requested.href !== resource.href)) {
        throw new InvalidGrantError("Invalid authorization code.");
      }
      codes.delete(key);
      const token = await exchange(upstream, {
        grant_type: "authorization_code", code: cached.code, redirect_uri: callback.href,
        ...(cloud ? {} : { code_verifier: cached.flow.verifier }),
      }).catch(() => { throw new InvalidGrantError("Atlassian refused the authorization code."); });
      return tokens(client.client_id, token, cached.flow.params.scopes?.length ? cached.flow.params.scopes : scopes);
    },
    async exchangeRefreshToken(client, token, subset, requested) {
      if (!grants.includes("refresh_token") || (requested && requested.href !== resource.href)) throw new InvalidGrantError("Invalid refresh request.");
      const grant = checked(token, client.client_id, refresh);
      if (!grant.upstream.refresh_token || subset?.some(scope => !grant.scopes.includes(scope))) throw new InvalidGrantError("Invalid refresh request.");
      refresh.delete(digest(token));
      const refreshed = await exchange(upstream, { grant_type: "refresh_token", refresh_token: grant.upstream.refresh_token })
        .catch(() => { throw new InvalidGrantError("Atlassian refused the refresh token."); });
      return tokens(client.client_id, { ...refreshed, refresh_token: refreshed.refresh_token ?? grant.upstream.refresh_token }, subset ?? grant.scopes);
    },
    async revokeToken(client, request) {
      for (const table of [access, refresh]) if (table.get(digest(request.token))?.clientId === client.client_id) table.delete(digest(request.token));
    },
    async verifyAccessToken(token) {
      const grant = access.get(digest(token));
      if (!grant || grant.expiry <= Date.now()) throw new InvalidTokenError("Invalid or expired MCP access token.");
      return { token, clientId: grant.clientId, scopes: grant.scopes, expiresAt: Math.floor(grant.expiry / 1000),
        resource, extra: { upstreamToken: grant.upstream.access_token } };
    },
  };

  const gateway = express();
  gateway.disable("x-powered-by");
  gateway.get(callback.pathname, (req, res) => {
    const state = typeof req.query.state === "string" ? req.query.state : "";
    const flow = pending.get(digest(state));
    const browser = req.headers.cookie?.split(/;\s*/).find(value => value.startsWith(cookie + "="))?.slice(cookie.length + 1);
    if (!flow || flow.expiry <= Date.now() || !browser || !sameSecret(browser, flow.browser) || !checkRedirect(flow.params.redirectUri)) {
      res.status(400).send("Invalid OAuth callback.");
      return;
    }
    pending.delete(digest(state));
    res.clearCookie(cookie, { httpOnly: true, secure, sameSite: "lax", path: callback.pathname });
    res.setHeader("Cache-Control", "no-store");
    const redirect = new URL(flow.params.redirectUri);
    if (flow.params.state) redirect.searchParams.set("state", flow.params.state);
    const upstreamCode = req.query.code;
    if (typeof upstreamCode !== "string" || !upstreamCode || upstreamCode.length > 4096) {
      redirect.searchParams.set("error", "access_denied");
    } else {
      try { limit(codes, 1_000); }
      catch { res.status(503).send("OAuth service capacity reached."); return; }
      const issued = secret();
      codes.set(digest(issued), { flow, code: upstreamCode, expiry: Date.now() + 60_000 });
      redirect.searchParams.set("code", issued);
    }
    res.redirect(redirect.href);
  });
  gateway.use(mcpAuthRouter({ provider, issuerUrl: base, resourceServerUrl: resource, scopesSupported: scopes }));
  const routed = new Set([callback.pathname, "/authorize", "/register", "/token", "/revoke",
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
      return { env: active, identity: digest(received) };
    },
  };
}
