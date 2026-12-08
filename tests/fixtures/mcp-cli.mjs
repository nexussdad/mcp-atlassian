import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { getDefaultEnvironment, StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const cli = fileURLToPath(new URL('../../dist/cli.js', import.meta.url));
const command = process.env.MCP_TEST_EXECUTABLE || process.execPath;
const commandArgs = process.env.MCP_TEST_EXECUTABLE ? [] : [cli];

export function connectStdio(client, env, flags = []) {
  return client.connect(new StdioClientTransport({ command, args: [...commandArgs, ...flags], env }));
}

export async function httpEndpoint(t, env, mode) {
  const child = spawn(command, [...commandArgs, '--transport', mode === 'sse' ? 'sse' : 'streamable-http',
    '--host', '127.0.0.1', '--port', '0', '--path', '/atlassian', ...(mode === 'stateless' ? ['--stateless'] : [])], {
    env: { ...getDefaultEnvironment(), ...env }, stdio: ['ignore', 'ignore', 'pipe'],
  });
  const closed = once(child, 'close').catch(() => {});
  t.after(async () => { child.kill(); await closed; });
  let diagnostic = '';
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('HTTP CLI did not start: ' + diagnostic)), 15_000);
    child.stderr.on('data', data => {
      diagnostic = (diagnostic + data).slice(-4096);
      const port = diagnostic.match(/listening on 127\.0\.0\.1:(\d+)\/atlassian/)?.[1];
      if (port) { clearTimeout(timer); resolve(new URL(`http://127.0.0.1:${port}/atlassian`)); }
    });
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('close', code => { clearTimeout(timer); reject(new Error(`HTTP CLI exited (${code}): ${diagnostic}`)); });
  });
}
