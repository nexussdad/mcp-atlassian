import { lookup } from "node:dns";
import { BlockList, isIP, type LookupFunction } from "node:net";

const blocked = new BlockList();
for (const [base, width] of [["0.0.0.0", 8], ["127.0.0.0", 8], ["169.254.0.0", 16], ["224.0.0.0", 4], ["240.0.0.0", 4]] as const) {
  blocked.addSubnet(base, width);
}
blocked.addAddress("168.63.129.16");
blocked.addAddress("100.100.100.200");
for (const [base, width] of [["::", 96], ["::ffff:0:0", 96], ["::ffff:0:0:0", 96], ["fe80::", 10], ["ff00::", 8], ["64:ff9b::", 96], ["64:ff9b:1::", 48], ["2002::", 16], ["2001::", 32]] as const) {
  blocked.addSubnet(base, width, "ipv6");
}
const privateRanges = new BlockList();
for (const [base, width] of [["10.0.0.0", 8], ["172.16.0.0", 12], ["192.168.0.0", 16], ["100.64.0.0", 10], ["198.18.0.0", 15]] as const) {
  privateRanges.addSubnet(base, width);
}
privateRanges.addSubnet("fc00::", 7, "ipv6");

function permittedAddress(address: string, allowPrivate: boolean) {
  const family = isIP(address);
  const type = family === 6 ? "ipv6" : "ipv4";
  return family !== 0 && !blocked.check(address, type) && (allowPrivate || !privateRanges.check(address, type));
}

export function clientServiceUrl(raw: string, configured: string | undefined, domains: string | undefined, mustMatchAllowlist: boolean) {
  if (raw.includes("\\")) throw new Error("Invalid client Atlassian URL.");
  const url = new URL(raw);
  if (!["http:", "https:"].includes(url.protocol) || !url.hostname || url.username || url.password || url.search || url.hash ||
      /%(?:2e|2f|5c|25)/i.test(url.pathname)) throw new Error("Invalid client Atlassian URL.");
  const current = configured ? new URL(configured) : undefined;
  if (current?.href.replace(/\/$/, "") === url.href.replace(/\/$/, "")) return { url: configured!, dynamic: false, allowPrivate: false };
  const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
  const type = isIP(host);
  if (host === "localhost" || host.endsWith(".localhost") || host === "metadata.google.internal" || (type && !permittedAddress(host, false))) {
    throw new Error("Invalid client Atlassian destination.");
  }
  const allowed = (domains ?? "").toLowerCase().split(",").map(domain => domain.trim().replace(/\.$/, "")).filter(Boolean);
  const allowPrivate = allowed.some(domain => host === domain || host.endsWith("." + domain));
  if ((mustMatchAllowlist || allowed.length) && !allowPrivate) throw new Error("Client Atlassian hostname is outside MCP_ALLOWED_URL_DOMAINS.");
  return { url: url.href, dynamic: true, allowPrivate };
}

export function guardedLookup(allowPrivate: boolean): LookupFunction {
  return (hostname, options, callback) => {
    lookup(hostname, { all: true, order: "verbatim" }, (error, addresses) => {
      if (error) { callback(error, "", 0); return; }
      if (!addresses.length || addresses.some(({address}) => !permittedAddress(address, allowPrivate))) {
        callback(new Error("Client Atlassian hostname resolved to a restricted address."), "", 0);
        return;
      }
      const matches = options.family ? addresses.filter(({family}) => family === options.family) : addresses;
      if (!matches.length) { callback(new Error("No usable address for the client Atlassian hostname."), "", 0); return; }
      if (options.all) callback(null, matches);
      else callback(null, matches[0].address, matches[0].family);
    });
  };
}
