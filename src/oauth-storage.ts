import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { createRequire } from "node:module";
import { isAbsolute, join, resolve } from "node:path";
import { isSea } from "node:sea";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ServerError } from "@modelcontextprotocol/sdk/server/auth/errors.js";

export interface OAuthStorageBackend {
  get(collection: string, key: string): Promise<string | undefined>;
  put(collection: string, key: string, value: string, expiresAt: number, capacity: number): Promise<void>;
  take(collection: string, key: string): Promise<string | undefined>;
}

const absent = (error: unknown) => (error as NodeJS.ErrnoException)?.code === "ENOENT";

class FileStorage implements OAuthStorageBackend {
  constructor(private readonly root: string) {}

  async get(collection: string, key: string) {
    return readFile(join(this.root, collection, key), "utf8").catch(error => {
      if (!absent(error)) throw error;
      return undefined;
    });
  }

  async put(collection: string, key: string, value: string, expiresAt: number, capacity: number) {
    const dir = join(this.root, collection);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    let active = 0;
    const now = Date.now();
    for (const name of await readdir(dir)) {
      const file = join(dir, name);
      const info = await stat(file).catch(error => { if (!absent(error)) throw error; return undefined; });
      if (!info) continue;
      if (info.mtimeMs <= now && !name.endsWith(".tmp")) await rm(file, { force: true });
      else if (name.length === 43) active++;
    }
    if (active >= capacity) throw new ServerError("OAuth service capacity reached. Try again later.");
    const temp = join(dir, randomBytes(16).toString("hex") + ".tmp");
    await writeFile(temp, value, { mode: 0o600, flag: "wx" });
    try {
      await utimes(temp, new Date(now), new Date(expiresAt));
      await rename(temp, join(dir, key));
    } finally { await rm(temp, { force: true }); }
  }

  async take(collection: string, key: string) {
    const dir = join(this.root, collection);
    const filename = join(dir, key);
    const consumed = filename + "." + randomBytes(8).toString("hex") + ".used";
    try { await rename(filename, consumed); }
    catch (error) { if (absent(error)) return; throw error; }
    // Concurrent consumers on Windows can lose the renamed path before open.
    try { return await readFile(consumed, "utf8"); }
    catch (error) { if (absent(error)) return; throw error; }
    finally { await rm(consumed, { force: true }); }
  }
}

async function storageBackend(env: NodeJS.ProcessEnv): Promise<OAuthStorageBackend> {
  const mode = env.ATLASSIAN_OAUTH_CLIENT_STORAGE_MODE?.trim().toLowerCase() || "default";
  if (mode === "default") return new FileStorage(env.ATLASSIAN_OAUTH_CLIENT_STORAGE_DIR || join(env.FASTMCP_HOME || join(homedir(), ".fastmcp"), "oauth-proxy"));
  if (mode !== "factory") throw new Error("ATLASSIAN_OAUTH_CLIENT_STORAGE_MODE must be default or factory.");
  const location = env.ATLASSIAN_OAUTH_CLIENT_STORAGE_FACTORY?.trim();
  if (!location) throw new Error("Set ATLASSIAN_OAUTH_CLIENT_STORAGE_FACTORY to a Node module and export.");
  // No built-in third-party storage namespaces are trusted by the Node distribution.
  if (!/^(true|1|yes|on)$/i.test(env.ATLASSIAN_OAUTH_CLIENT_STORAGE_ALLOW_ARBITRARY_FACTORY ?? "")) {
    throw new Error("External storage factories require ATLASSIAN_OAUTH_CLIENT_STORAGE_ALLOW_ARBITRARY_FACTORY=true.");
  }
  const [module, name = "default"] = location.split("#");
  if (!module || !name) throw new Error("OAuth storage factory uses module#export syntax.");
  const specifier = isAbsolute(module) || module.startsWith(".") ? pathToFileURL(resolve(module)).href : module;
  const config: unknown = JSON.parse(env.ATLASSIAN_OAUTH_CLIENT_STORAGE_CONFIG_JSON || "{}");
  if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error("OAuth storage factory configuration must be a JSON object.");
  const loaded = isSea() ? createRequire(join(process.cwd(), "package.json"))(specifier.startsWith("file:") ? fileURLToPath(specifier) : specifier)
    : await import(specifier);
  const factory = typeof loaded === "function" && name === "default" ? loaded : loaded[name];
  if (typeof factory !== "function") throw new Error("OAuth storage factory export must be a function.");
  const backend = await factory(config);
  if (!["get", "put", "take"].every(method => typeof backend?.[method] === "function")) {
    throw new Error("OAuth storage factory must provide get, put and atomic take methods.");
  }
  return backend;
}

export async function openOAuthStorage(env: NodeJS.ProcessEnv, clientSecret: string, namespace: string) {
  const backend = await storageBackend(env);
  const key = Buffer.from(hkdfSync("sha256", clientSecret, "mcp-atlassian oauth proxy", namespace, 32));
  const prefix = createHash("sha256").update(key).digest("hex").slice(0, 24);
  return <T extends { expiry: number }>(table: string, capacity: number) => {
    const collection = prefix + "-" + table;
    const valid = (id: string) => /^[A-Za-z0-9_-]{43}$/.test(id);
    function unpack(id: string, value: string | undefined): T | undefined {
      if (!value || value.length > 256 * 1024) return;
      try {
        const bytes = Buffer.from(value, "base64");
        const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12));
        decipher.setAAD(Buffer.from(`${collection}/${id}`));
        decipher.setAuthTag(bytes.subarray(12, 28));
        const data: T = JSON.parse(Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString("utf8"));
        return data.expiry > Date.now() ? data : undefined;
      } catch { return undefined; }
    }
    return {
      async get(id: string) { return valid(id) ? unpack(id, await backend.get(collection, id)) : undefined; },
      async take(id: string) { return valid(id) ? unpack(id, await backend.take(collection, id)) : undefined; },
      async put(id: string, value: T) {
        if (!valid(id)) throw new Error("Invalid OAuth storage key.");
        const iv = randomBytes(12);
        const cipher = createCipheriv("aes-256-gcm", key, iv);
        cipher.setAAD(Buffer.from(`${collection}/${id}`));
        const bytes = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
        if (bytes.length > 192 * 1024 - 64) throw new ServerError("OAuth record exceeds the storage limit.");
        await backend.put(collection, id, Buffer.concat([iv, cipher.getAuthTag(), bytes]).toString("base64"), value.expiry, capacity);
      },
    };
  };
}
