import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { decodeFile, readConfinedFile } from "../dist/media.js";

test("server file uploads are restricted to the configured files directory", async t => {
  const root = await mkdtemp(join(tmpdir(), "mcp-atlassian-files-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "uploads"));
  await writeFile(join(root, "private.txt"), "outside");
  await writeFile(join(root, "uploads", "local.txt"), "inside");
  const env = { MCP_ATLASSIAN_FILES_DIR: join(root, "uploads") };
  assert.equal((await readConfinedFile("local.txt", env)).toString(), "inside");
  await assert.rejects(readConfinedFile("../private.txt", env), /must be inside/);
  if (process.platform !== "win32") {
    await symlink(join(root, "private.txt"), join(root, "uploads", "outside.txt"));
    await assert.rejects(readConfinedFile("outside.txt", env), /must be inside/);
  }
  assert.deepEqual(decodeFile("YXRsYXNz"), Buffer.from("atlass"));
  assert.throws(() => decodeFile("bad%base64"), /base64/);
});
