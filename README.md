# MCP Atlassian for Node.js

Jira, Confluence, and Bitbucket MCP server for Server/Data Center and Cloud. Runs on Node.js 22+ with stdio, Streamable HTTP, and SSE transports. [中文安装说明](docs/installation.mdx)

## Quick start

For Data Center, put the URLs and personal access tokens for the services you use in `.env`. Keep the installation path in each URL.

```dotenv
JIRA_URL=https://jira.example.com/jira
JIRA_PERSONAL_TOKEN=your-jira-pat
CONFLUENCE_URL=https://wiki.example.com/confluence
CONFLUENCE_PERSONAL_TOKEN=your-confluence-pat
BITBUCKET_URL=https://bitbucket.example.com/bitbucket
BITBUCKET_PERSONAL_TOKEN=your-bitbucket-pat
MCP_HTTP_TOKEN=your-mcp-client-token
```

The Bitbucket tools cover repository and code browsing and pull request review. [Bitbucket setup](docs/bitbucket.mdx)

From source:

```sh
git clone -b refactor/typescript https://github.com/nexussdad/mcp-atlassian.git
cd mcp-atlassian
npm ci
npm start
```

`npm start` reads `.env` and serves Streamable HTTP at `0.0.0.0:8000/mcp` by default. The server starts in read-only mode. Set `READ_ONLY_MODE=false` in `.env` to enable write tools.

## Local stdio

The MCP client starts the executable and exchanges MCP messages through its standard input and output. Choose the executable for your operating system and CPU. It includes the Node.js runtime and its dependencies.

```sh
codex mcp add atlassian -- /absolute/path/mcp-atlassian-linux-x64 --env-file /absolute/path/.env
```

From source, register `node "$PWD/dist/cli.js"` as the command. Keep `package.json` and the installed dependencies with `dist/`. The npm package includes compiled code and dependencies. [Installation](docs/installation.mdx)

## HTTP and Docker

Set a shared access token with `MCP_HTTP_TOKEN` in the server's environment or configuration file. Keep it separate from your Atlassian credentials.

```sh
docker build -t mcp-atlassian:local .
docker run --rm --env-file /absolute/path/atlassian.env \
  -p 127.0.0.1:8000:8000 mcp-atlassian:local \
  --transport streamable-http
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

The standalone executable is written to `artifacts/` for the operating system and architecture of the build machine. Push a `v<version>` or `node-v<version>` tag matching `package.json` to publish the six Linux, macOS, and Windows executables, the npm package, and checksums. The same workflow publishes Linux amd64 and arm64 container images to GHCR. [Build and release instructions](docs/installation.mdx)

The Jira and Confluence MCP discovery contract is pinned to upstream v0.24.8. Tests compare all 98 Cloud tool definitions, 96 Data Center definitions, and 57 Data Center read-only definitions. Bitbucket has its own REST and MCP protocol tests. [Compatibility](docs/compatibility.mdx) · [Tool reference](docs/tools-reference.mdx)
