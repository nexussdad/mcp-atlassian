# MCP Atlassian for Node.js

Jira and Confluence MCP server for Server/Data Center and Atlassian Cloud. Runs on Node.js 22+ with stdio, Streamable HTTP, and SSE transports. [中文安装说明](docs/installation.mdx)

## Quick start

For Jira and Confluence Data Center, put your instance URLs and personal access tokens in a file that only your account can read. Keep the installation path in each URL.

```dotenv
JIRA_URL=https://jira.example.com/jira
JIRA_PERSONAL_TOKEN=your-jira-pat
CONFLUENCE_URL=https://wiki.example.com/confluence
CONFLUENCE_PERSONAL_TOKEN=your-confluence-pat
READ_ONLY_MODE=true
```

From source:

```sh
git clone -b refactor/typescript https://github.com/nexussdad/mcp-atlassian.git
cd mcp-atlassian
npm ci
codex mcp add atlassian -- node "$PWD/dist/cli.js" --env-file /absolute/path/atlassian.env
```

With a release package, pass its path or GitHub Release URL to npx:

```sh
codex mcp add atlassian -- npx -y --package=/absolute/path/mcp-atlassian.tgz mcp-atlassian --env-file /absolute/path/atlassian.env
```

An OS-specific single executable bundles Node.js and can be registered directly. [Installation](docs/installation.mdx)

## HTTP and Docker

Set a shared access token with `MCP_HTTP_TOKEN` in the server's environment or configuration file. Keep it separate from Jira and Confluence credentials.

```sh
docker build -t mcp-atlassian:local .
docker run --rm --env-file /absolute/path/atlassian.env \
  -p 127.0.0.1:8000:8000 mcp-atlassian:local \
  --transport streamable-http --host 0.0.0.0
codex mcp add atlassian --url http://127.0.0.1:8000/mcp --bearer-token-env-var MCP_HTTP_TOKEN
```

The client reads its own copy of `MCP_HTTP_TOKEN` from its environment. See [HTTP transport](docs/http-transport.mdx) for client PAT headers, OAuth, TLS, and the legacy SSE endpoint.

## Development and compatibility

```sh
npm ci
npm test
npm run docs:tools -- --check
npm run build:binary
```

The MCP discovery contract is pinned to upstream v0.24.8. Tests compare all 98 Cloud tool definitions, 96 Data Center definitions, and 57 Data Center read-only definitions. The test suite uses local REST fixtures. [Compatibility](docs/compatibility.mdx) · [Tool reference](docs/tools-reference.mdx)
