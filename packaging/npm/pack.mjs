import { execFileSync } from "node:child_process";
import { chmod, copyFile, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

const [program, destination, version] = process.argv.slice(2);
if (!program || !destination || !/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?(?:\+[a-zA-Z0-9.-]+)?$/.test(version ?? "")) {
  throw new Error("Usage: node packaging/npm/pack.mjs <standalone executable> <output directory> <semver>");
}
const platform = process.platform;
const arch = process.arch;
const platformName = `mcp-atlassian-${platform}-${arch}`;
const suffix = platform === "win32" ? ".exe" : "";
if (basename(program) !== platformName + suffix) throw new Error(`Expected ${platformName}${suffix} for this host`);
const out = resolve(destination);
const dir = await mkdtemp(join(tmpdir(), "mcp-atlassian-npm-"));
try {
  await mkdir(out, { recursive: true });
  await mkdir(join(dir, "runtime"));
  const engine = join(dir, "runtime", "mcp-atlassian" + suffix);
  await copyFile(program, engine);
  await chmod(engine, 0o755);
  await copyFile(new URL("./dist/launch.js", import.meta.url), join(dir, "launch.js"));
  await chmod(join(dir, "launch.js"), 0o755);
  await copyFile(new URL("../../LICENSE", import.meta.url), join(dir, "LICENSE"));
  const manifest = {
    name: `@nexussdad/${platformName}`, version, type: "module", license: "MIT",
    description: "Jira and Confluence MCP server with a bundled runtime",
    bin: { "mcp-atlassian": "launch.js" }, engines: { node: ">=22" }, os: [platform], cpu: [arch],
    files: ["runtime/", "launch.js", "LICENSE"],
  };
  await writeFile(join(dir, "package.json"), JSON.stringify(manifest, null, 2) + "\n");
  // npm's CLI script avoids a shell on Windows (npm.cmd is a batch file).
  const npm = process.env.npm_execpath || (platform === "win32"
    ? join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js")
    : undefined);
  let result;
  const args = ["pack", "--ignore-scripts", "--json", "--pack-destination", out];
  if (npm) result = execFileSync(process.execPath, [npm, ...args], { cwd: dir, encoding: "utf8" });
  else result = execFileSync("npm", args, { cwd: dir, encoding: "utf8" });
  const [{ filename }] = JSON.parse(result);
  const asset = join(out, platformName + ".tgz");
  await rename(join(out, filename), asset);
  console.log(asset);
} finally {
  await rm(dir, { recursive: true, force: true });
}
