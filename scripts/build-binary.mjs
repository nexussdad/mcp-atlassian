import { execFileSync } from 'node:child_process';
import { chmod, copyFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { build } from 'esbuild';
import postject from 'postject';
import { collectNotices } from './third-party-notices.mjs';

const outputDirectory = path.resolve('artifacts');
await mkdir(outputDirectory, { recursive: true });
const staging = await mkdtemp(path.join(outputDirectory, '.sea-'));
const application = path.join(staging, 'application.cjs');
const blob = path.join(staging, 'application.blob');
const config = path.join(staging, 'sea.json');
const licenses = path.join(staging, 'LICENSES.txt');
const filename = `mcp-atlassian-${process.platform}-${process.arch}${process.platform === 'win32' ? '.exe' : ''}`;
const executable = path.join(staging, filename);
const resolve = createRequire(import.meta.url).resolve;

try {
  const bundle = await build({
    entryPoints: ['dist/cli.js'],
    outfile: application,
    bundle: true,
    platform: 'node',
    target: 'node22',
    format: 'cjs',
    define: { 'import.meta.resolve': 'require.resolve' },
    external: ['quickjs-wasi/quickjs.wasm'],
    legalComments: 'inline',
    metafile: true,
    banner: { js: `if (process.argv.length === 3 && process.argv[2] === '--licenses') {
  require('node:fs').writeFileSync(1, require('node:sea').getAsset('LICENSES.txt', 'utf8'));
  process.exit(0);
}` },
  });
  await writeFile(licenses, await collectNotices(Object.keys(bundle.metafile.inputs)));
  await writeFile(config, JSON.stringify({
    main: application,
    output: blob,
    disableExperimentalSEAWarning: true,
    assets: { 'LICENSES.txt': licenses, 'quickjs.wasm': resolve('quickjs-wasi/quickjs.wasm') },
  }));
  execFileSync(process.execPath, ['--experimental-sea-config', config], { stdio: 'inherit' });
  await copyFile(process.execPath, executable);
  await chmod(executable, 0o755);
  if (process.platform === 'darwin') {
    execFileSync('codesign', ['--remove-signature', executable]);
  }
  await postject.inject(executable, 'NODE_SEA_BLOB', await readFile(blob), {
    sentinelFuse: 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2',
    machoSegmentName: 'NODE_SEA',
  });
  if (process.platform === 'darwin') {
    execFileSync('codesign', ['--force', '--sign', '-', executable]);
  }
  // Load the bundle away from the sources to catch accidental runtime imports.
  execFileSync(executable, ['--help'], { cwd: staging, stdio: ['ignore', 'ignore', 'inherit'] });
  await rename(executable, path.join(outputDirectory, filename));
  console.log(`Built artifacts/${filename}`);
} finally {
  await rm(staging, { recursive: true, force: true });
}
