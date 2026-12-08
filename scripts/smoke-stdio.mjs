import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const [command, ...args] = process.argv.slice(2);
if (!command) throw new Error('Pass the server command followed by its arguments.');
const transport = new StdioClientTransport({
  command, args, stderr: "inherit",
  env: { JIRA_URL: "https://jira.example.invalid", JIRA_PERSONAL_TOKEN: "fixture", CONFLUENCE_URL: "https://wiki.example.invalid",
    CONFLUENCE_PERSONAL_TOKEN: "fixture", BITBUCKET_URL: "https://bitbucket.example.invalid", BITBUCKET_PERSONAL_TOKEN: "fixture",
    READ_ONLY_MODE: "true" },
});
const client = new Client({ name: 'packaging-smoke', version: '1' });
try {
  await client.connect(transport, { timeout: 20_000 });
  const result = await client.listTools({}, { timeout: 20_000 });
  assert.ok(result.tools.some(tool => tool.name === "jira_get_issue"),
    'Jira issue discovery should be available in the packaged server');
  assert.ok(result.tools.some(tool => tool.name === "bitbucket_get_repository"),
    'Bitbucket repository discovery should be available in the packaged server');
  console.log(`MCP handshake and tools/list passed (${result.tools.length} configured tools).`);
} finally {
  await client.close();
}
