import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';

// Official Node distributions include the runtime's transitive license notices.
async function nodeLicense() {
  if (process.env.NODE_LICENSE_FILE) return readFile(process.env.NODE_LICENSE_FILE, 'utf8');
  const bin = path.dirname(process.execPath);
  for (const candidate of ['LICENSE', 'LICENSE.txt', '../LICENSE', '../LICENSE.txt']) {
    try {
      const license = await readFile(path.resolve(bin, candidate), 'utf8');
      if (license.includes('Node.js')) return license;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  const url = `https://raw.githubusercontent.com/nodejs/node/${process.version}/LICENSE`;
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(20_000) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return await response.text();
  } catch (cause) {
    throw new Error(`Set NODE_LICENSE_FILE to a local copy of ${url} for this build.`, { cause });
  }
}

export async function collectNotices(inputs) {
  const notices = [
    'mcp-atlassian', await readFile('LICENSE', 'utf8'),
    `Node.js ${process.version}`, await nodeLicense(),
  ];
  const roots = new Set();
  for (const input of inputs) {
    const parts = input.split('/');
    const start = parts.lastIndexOf('node_modules') + 1;
    if (start > 0) {
      const count = parts[start].startsWith('@') ? 2 : 1;
      roots.add(parts.slice(0, start + count).join('/'));
    }
  }
  for (const root of [...roots].sort()) {
    const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
    const files = (await readdir(root, { withFileTypes: true })).filter(entry =>
      entry.isFile() && /^(licen[sc]e|copying|notice)([^a-z]|$)/i.test(entry.name));
    if (!files.length && pkg.name === "saxes" && pkg.version === "6.0.0") {
      notices.push("saxes 6.0.0", await readFile(new URL("./licenses/saxes-6.0.0.txt", import.meta.url), "utf8"));
      continue;
    }
    if (!files.length) throw new Error(`Missing license text for bundled package ${pkg.name}`);
    notices.push(`${pkg.name} ${pkg.version}`);
    for (const file of files) notices.push(await readFile(path.join(root, file.name), 'utf8'));
  }
  return notices.join('\n\n');
}
