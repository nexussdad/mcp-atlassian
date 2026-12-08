import { readFile } from "node:fs/promises";
import { getAsset, isSea } from "node:sea";
import { Agent, ProxyAgent, type buildConnector, type Dispatcher } from "undici";
import type { RequestDispatcher } from "./core.js";
import { readBody } from "./core.js";

const mimeTypes = new Set(["application/x-ns-proxy-autoconfig", "application/x-javascript-config", "application/x-javascript", "text/plain"]);
let wasm: Promise<WebAssembly.Module> | undefined;

async function compileModule() {
  const binary = isSea() ? getAsset("quickjs.wasm") : await readFile(new URL(import.meta.resolve("quickjs-wasi/quickjs.wasm")));
  return WebAssembly.compile(binary);
}

export function bypassProxy(url: URL, noProxy: string) {
  const port = url.port || (url.protocol === "https:" ? "443" : "80");
  return noProxy.toLowerCase().split(/[\s,]+/).filter(Boolean).some(rule => {
    if (rule === "*") return true;
    const parts = /^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec(rule);
    if (!parts || (parts[2] && parts[2] !== port)) return false;
    const domain = parts[1].replace(/^\*?\./, "");
    return url.hostname === domain || url.hostname.endsWith("." + domain);
  });
}

export function pacDispatcher(raw: string, tls: buildConnector.BuildOptions, bootstrap: buildConnector.BuildOptions,
  noProxy: string, socks: (url: URL) => Dispatcher): RequestDispatcher {
  const url = new URL(raw);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.hash) throw new Error("Invalid WPAD/PAC URL.");
  const direct = new Agent({ connect: tls });
  const routes = new Map<string, Dispatcher>();
  let script: Promise<string> | undefined;
  async function fetchScript() {
    const dispatcher = new Agent({ connect: bootstrap });
    try {
      const request: RequestInit & { dispatcher: Dispatcher } = { dispatcher, signal: AbortSignal.timeout(10_000), redirect: "error" };
      const response = await fetch(url, request);
      const type = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
      if (!response.ok || !type || !mimeTypes.has(type)) {
        await response.body?.cancel();
        throw new Error("WPAD/PAC URL did not return a proxy configuration.");
      }
      return (await readBody(response, 1024 * 1024)).toString("utf8");
    } finally { await dispatcher.close(); }
  }
  return async target => {
    if (bypassProxy(target, noProxy)) return [direct];
    script ??= fetchScript().catch(error => { script = undefined; throw error; });
    wasm ??= compileModule();
    const [code, module, { QuickJS }, { createPacResolver }] = await Promise.all([script, wasm, import("quickjs-wasi"), import("pac-resolver")]);
    let budget = 1_000_000;
    const vm = await QuickJS.create({ wasm: module, memoryLimit: 8 * 1024 * 1024, interruptHandler: () => --budget <= 0 });
    let result: string;
    try {
      const resolver = createPacResolver(vm, code, { sandbox: { alert: () => {} } });
      result = await resolver(target);
    } catch { throw new Error("WPAD/PAC configuration could not select an Atlassian proxy."); }
    finally { vm.dispose(); }
    if (typeof result !== "string" || result.length > 4096) throw new Error("WPAD/PAC returned an invalid proxy route.");
    const choices: Dispatcher[] = [];
    for (const rule of result.split(";").map(item => item.trim()).filter(Boolean)) {
      if (/^DIRECT$/i.test(rule)) { choices.push(direct); continue; }
      const match = /^(PROXY|HTTP|HTTPS|SOCKS|SOCKS4|SOCKS5)\s+([^\s/@?#\\]+)$/i.exec(rule);
      if (!match) continue;
      const scheme = match[1].toUpperCase();
      const protocol = ["PROXY", "HTTP"].includes(scheme) ? "http" : scheme === "SOCKS" ? "socks5" : scheme.toLowerCase();
      const endpoint = new URL(protocol + "://" + match[2]);
      let dispatcher = routes.get(endpoint.href);
      if (!dispatcher) {
        if (routes.size >= 32) throw new Error("WPAD/PAC returned too many distinct proxies.");
        dispatcher = protocol.startsWith("socks") ? socks(endpoint) : new ProxyAgent({
          uri: endpoint.href, requestTls: tls, proxyTls: bootstrap, proxyTunnel: false,
        });
        routes.set(endpoint.href, dispatcher);
      }
      choices.push(dispatcher);
    }
    if (!choices.length) throw new Error("WPAD/PAC returned no supported proxy route.");
    return choices;
  };
}
