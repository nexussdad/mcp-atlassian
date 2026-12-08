import type { IncomingHttpHeaders } from "node:http";
import { createHash } from "node:crypto";
import { productCloudHostname, truthy, type Product } from "./auth.js";
import { clientServiceUrl } from "./request-urls.js";

const products: Product[] = ["JIRA", "CONFLUENCE", "BITBUCKET"];
const one = (headers: IncomingHttpHeaders, name: string) => {
  const value = headers[name];
  return typeof value === "string" ? value : undefined;
};

export function requestConfig(base: NodeJS.ProcessEnv, headers: IncomingHttpHeaders) {
  const ignored = truthy(base.IGNORE_HEADER_AUTH);
  const authHeader = base.MCP_HTTP_TOKEN || ignored ? undefined : one(headers, "authorization");
  const auth = authHeader?.match(/^(Bearer|Token|Basic)\s+(\S+)$/i);
  if (authHeader !== undefined && !auth) throw new Error("Invalid Atlassian Authorization header.");
  const scheme = auth?.[1].toLowerCase();
  const credential = auth?.[2];
  let basic: { user: string; token: string } | undefined;
  if (scheme === "basic") {
    if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(credential!)) throw new Error("Invalid Atlassian Basic credentials.");
    const decoded = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(credential!, "base64"));
    const boundary = decoded.indexOf(":");
    if (boundary < 1 || boundary === decoded.length - 1 || /[\x00-\x1f\x7f]/.test(decoded)) throw new Error("Invalid Atlassian Basic credentials.");
    basic = { user: decoded.slice(0, boundary), token: decoded.slice(boundary + 1) };
  }
  const cloudId = ignored ? undefined : one(headers, "x-atlassian-cloud-id");
  if (cloudId !== undefined && !/^[A-Za-z0-9-]+$/.test(cloudId)) throw new Error("Invalid X-Atlassian-Cloud-Id header.");
  const pat = (product: Product) => ignored ? undefined : one(headers, `x-atlassian-${product.toLowerCase()}-personal-token`);
  const bitbucketToken = ignored ? undefined : one(headers, "x-atlassian-bitbucket-access-token");
  const explicit = credential || bitbucketToken || products.some(product => pat(product));
  const env: NodeJS.ProcessEnv = { ...base };
  const hash = createHash("sha256");
  const external = truthy(base.ATLASSIAN_EXTERNAL_AUTH_ENABLE);
  let forwarded = false;
  if (explicit || external) {
    env._MCP_ATLASSIAN_REQUEST_CREDENTIALS = "true";
    delete env.ATLASSIAN_OAUTH_ACCESS_TOKEN;
    delete env.ATLASSIAN_OAUTH_TOKEN_FILE;
    if (explicit && cloudId) env.ATLASSIAN_OAUTH_CLOUD_ID = cloudId;
  }
  for (const product of products) {
    const bitbucket = product === "BITBUCKET";
    const token = pat(product);
    const productScheme = bitbucket ? undefined : scheme;
    const productCredential = bitbucket ? bitbucketToken : credential;
    const configured = base[product + "_URL"];
    const supplied = one(headers, `x-atlassian-${product.toLowerCase()}-url`);
    if (explicit || external) for (const key of ["_PERSONAL_TOKEN", "_API_TOKEN", "_API_TOKEN_COMMAND", "_PERSONAL_TOKEN_COMMAND",
      "_ACCESS_TOKEN", "_ACCESS_TOKEN_COMMAND", "_OAUTH_ACCESS_TOKEN", "_OAUTH_TOKEN_FILE", "_CUSTOM_HEADERS"]) delete env[product + key];
    if (explicit && !token && !productCredential) {
      delete env[product + "_URL"];
      continue;
    }
    const headerPat = token && !productScheme;
    const personalDestination = Boolean(headerPat || bitbucket && productCredential);
    const selected = supplied && (personalDestination || (!configured && external && !productCredential))
      ? clientServiceUrl(supplied, configured, base.MCP_ALLOWED_URL_DOMAINS, !personalDestination) : undefined;
    const url = selected?.url ?? configured;
    if (!url) continue;
    env[product + "_URL"] = url;
    if (selected?.dynamic) {
      env["_MCP_ATLASSIAN_DNS_" + product] = selected.allowPrivate ? "allowlisted" : "public";
      for (const key of ["_CLIENT_CERT", "_CLIENT_KEY", "_CLIENT_KEY_PASSWORD"]) delete env[product + key];
      if (!selected.allowPrivate) env[product + "_SSL_VERIFY"] = "true";
    }
    const cloud = base[product + "_DEPLOYMENT"] ? base[product + "_DEPLOYMENT"] === "cloud" : productCloudHostname(product, new URL(url).hostname);
    if (bitbucket && productCredential) {
      if (token) throw new Error("Provide one Bitbucket credential header.");
      env.BITBUCKET_ACCESS_TOKEN = productCredential;
    } else if (productScheme === "basic" && basic) {
      env[product + "_USERNAME"] = basic.user;
      env[product + "_API_TOKEN"] = basic.token;
    } else if (headerPat || productScheme === "token" || productScheme === "bearer" && !cloud && !cloudId &&
      !base[product + "_OAUTH_CLIENT_ID"] && !base.ATLASSIAN_OAUTH_CLIENT_ID) {
      if (cloud) throw new Error("Atlassian PAT authentication requires Data Center.");
      env[product + "_PERSONAL_TOKEN"] = productScheme ? productCredential : token;
    } else if (productScheme === "bearer") {
      if (cloud && cloudId) env.ATLASSIAN_OAUTH_CLOUD_ID = cloudId;
      env[product + "_OAUTH_ACCESS_TOKEN"] = productCredential;
    }
    hash.update(JSON.stringify([product, url, token, productScheme, productCredential, cloudId]));
    const allow = (base[product + "_PASSTHROUGH_HEADERS"] ?? "").split(",").map(name => name.trim().toLowerCase());
    if (!allow.some(Boolean) || selected?.dynamic && !selected.allowPrivate) continue;
    const extras = new Headers();
    for (const name of allow) {
      if (!name || ["host", "proxy-authorization", "transfer-encoding", "connection", "content-length"].includes(name) ||
          (name === "authorization" && (!external || explicit || base.MCP_HTTP_TOKEN))) continue;
      const value = one(headers, name);
      if (value !== undefined) { extras.set(name, value); forwarded = true; }
    }
    const pairs = [...extras.entries()];
    if (pairs.length) env["_MCP_ATLASSIAN_HEADERS_" + product] = JSON.stringify(pairs);
    hash.update(JSON.stringify([product, pairs]));
  }
  return { env, explicit: Boolean(explicit || external && forwarded), identity: hash.digest("hex") };
}
