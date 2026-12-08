import type { IncomingHttpHeaders } from "node:http";
import { createHash } from "node:crypto";
import { truthy, type Product } from "./auth.js";

const products: Product[] = ["JIRA", "CONFLUENCE"];
const one = (headers: IncomingHttpHeaders, name: string) => {
  const value = headers[name];
  return typeof value === "string" ? value : undefined;
};

export function requestConfig(base: NodeJS.ProcessEnv, headers: IncomingHttpHeaders) {
  const ignored = truthy(base.IGNORE_HEADER_AUTH);
  const authHeader = base.MCP_HTTP_TOKEN || ignored ? undefined : one(headers, "authorization");
  const oauth = authHeader?.match(/^Bearer ([^\s]+)$/i)?.[1];
  const cloudId = one(headers, "x-atlassian-cloud-id");
  const pat = (product: Product) => ignored ? undefined : one(headers, `x-atlassian-${product.toLowerCase()}-personal-token`);
  const explicit = oauth || products.some(product => pat(product));
  const env: NodeJS.ProcessEnv = { ...base };
  const hash = createHash("sha256");
  let forwarded = false;
  if (explicit) {
    for (const product of products) {
      const token = pat(product);
      const suppliedUrl = one(headers, `x-atlassian-${product.toLowerCase()}-url`);
      const configured = base[product + "_URL"];
      for (const key of ["_PERSONAL_TOKEN", "_API_TOKEN", "_API_TOKEN_COMMAND", "_PERSONAL_TOKEN_COMMAND", "_OAUTH_ACCESS_TOKEN", "_OAUTH_TOKEN_FILE", "_CUSTOM_HEADERS", "_CLIENT_CERT", "_CLIENT_KEY", "_CLIENT_KEY_PASSWORD"]) {
        delete env[product + key];
      }
      if (!token && !oauth) {
        delete env[product + "_URL"];
        continue;
      }
      if (suppliedUrl && (!configured ||
          new URL(suppliedUrl).href.replace(/\/$/, "") !== new URL(configured).href.replace(/\/$/, ""))) {
        throw new Error("Client-supplied service URL must match the configured Atlassian URL.");
      }
      const isCloud = configured && /\.atlassian\.(?:net|com)$/i.test(new URL(configured).hostname);
      if (token) {
        if (!configured || isCloud || base[product + "_DEPLOYMENT"] === "cloud") throw new Error("PAT header requires a configured Data Center service.");
        env[product + "_PERSONAL_TOKEN"] = token;
      } else if (configured) {
        if (isCloud && cloudId && cloudId !== base.ATLASSIAN_OAUTH_CLOUD_ID) {
          throw new Error("OAuth cloud ID must match the server configuration.");
        }
        env[product + "_OAUTH_ACCESS_TOKEN"] = oauth;
      }
      hash.update(JSON.stringify([product, configured, token, oauth, cloudId]));
    }
    delete env.ATLASSIAN_OAUTH_ACCESS_TOKEN;
    delete env.ATLASSIAN_OAUTH_TOKEN_FILE;
  }
  for (const product of products) {
    const allow = (base[product + "_PASSTHROUGH_HEADERS"] ?? "").split(",").map(name => name.trim().toLowerCase());
    if (!allow.some(Boolean) || !env[product + "_URL"]) continue;
    const extras = [];
    for (const name of allow) {
      if (!name || ["authorization", "host", "proxy-authorization", "transfer-encoding", "connection", "content-length"].includes(name)) continue;
      const value = one(headers, name);
      if (value?.includes(",")) throw new Error("A forwarded header contains an unsupported delimiter.");
      if (value !== undefined) { extras.push(name + "=" + value); forwarded = true; }
    }
    const key = product + "_CUSTOM_HEADERS";
    env[key] = [env[key], ...extras].filter(Boolean).join(",");
    hash.update(JSON.stringify([product, extras]));
  }
  return { env, explicit: Boolean(explicit || (truthy(base.ATLASSIAN_EXTERNAL_AUTH_ENABLE) && forwarded)), identity: hash.digest("hex") };
}
