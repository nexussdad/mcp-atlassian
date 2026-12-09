# MCP Atlassian for Node.js

Jira, Confluence, and Bitbucket MCP server for Server/Data Center and Cloud. Supports stdio, Streamable HTTP, and SSE. [中文安装说明](docs/installation.mdx)

## Configuration

Put the URLs for the products you use in `.env` and keep each installation's context path. The CLI automatically loads `.env` from its working directory. The examples below use `--env-file` with an absolute path when the MCP client starts the CLI. Docker reads the host file and injects its variables with `docker run --env-file`.

For local stdio or an HTTP server with shared upstream credentials, add credentials for each configured product. A self-hosted setup using PATs looks like this:

```dotenv
JIRA_URL=https://jira.example.com/jira
JIRA_PERSONAL_TOKEN=your-jira-pat
CONFLUENCE_URL=https://wiki.example.com/confluence
CONFLUENCE_PERSONAL_TOKEN=your-confluence-pat
BITBUCKET_URL=https://bitbucket.example.com/bitbucket
BITBUCKET_PERSONAL_TOKEN=your-bitbucket-pat
```

For self-hosted Jira or Confluence Basic authentication, use the corresponding `JIRA_USERNAME` and `JIRA_API_TOKEN` or `CONFLUENCE_USERNAME` and `CONFLUENCE_API_TOKEN`. Set `*_API_TOKEN` to the password when the instance accepts a username and password. Atlassian Cloud uses the account email and an API token. [Authentication](docs/authentication.mdx) · [Bitbucket setup](docs/bitbucket.mdx)

The default is read-only. Set `READ_ONLY_MODE=false` in the server environment to expose write tools. Atlassian still applies the account or token's permissions to every operation. The server reads this setting at startup. Restart the process and reconnect the client for a fresh tool list. Recreate a Docker HTTP container started with `--env-file` after editing that file. For stdio, restart the client to launch a new process or container.

### HTTP clients and credentials

HTTP examples use Streamable HTTP at `http://localhost:8000/mcp`. The default listener is `0.0.0.0:8000`. Use HTTPS for clients sending credentials over the network. [HTTP transport and TLS](docs/http-transport.mdx)

**Shared account.** Add `MCP_HTTP_TOKEN=your-mcp-client-token` to the server's `.env` alongside the upstream credentials. Set the same `MCP_HTTP_TOKEN` in the client's environment. For Codex, register the HTTP endpoint with:

```sh
codex mcp add atlassian --url http://localhost:8000/mcp --bearer-token-env-var MCP_HTTP_TOKEN
```

**Separate accounts.** Put the product URLs and `ATLASSIAN_EXTERNAL_AUTH_ENABLE=true` in the server's `.env`. Each client then sends its own upstream credentials with its MCP requests. For Data Center PATs, a Codex `config.toml` entry can map headers to variables in the client's environment:

```toml
[mcp_servers.atlassian]
url = "https://mcp.example.com/mcp"

[mcp_servers.atlassian.env_http_headers]
X-Atlassian-Jira-Personal-Token = "JIRA_PAT"
X-Atlassian-Confluence-Personal-Token = "CONFLUENCE_PAT"
X-Atlassian-Bitbucket-Personal-Token = "BITBUCKET_PAT"
```

Include the headers for the products that user needs. For Jira and Confluence using the same username and password, set `ATLASSIAN_BASIC_AUTH` in the client's environment to `Basic <base64(username:password)>` and use `Authorization = "ATLASSIAN_BASIC_AUTH"` in the header table. The client's session uses the same credentials for subsequent requests.

- With upstream Basic and product PAT headers in the same request, Jira and Confluence use Basic. Bitbucket uses its own token header. Use individual PAT headers alone for separate Jira and Confluence credentials.
- Bitbucket accepts one of `X-Atlassian-Bitbucket-Personal-Token` or `X-Atlassian-Bitbucket-Access-Token`. Sending both returns HTTP `401`.
- With `MCP_HTTP_TOKEN` configured, `Authorization` carries the MCP Bearer token. Use the per-product headers for upstream PATs. Leave `MCP_HTTP_TOKEN` unset to send upstream Basic in `Authorization`.
- Request credentials take precedence over shared credentials. A session with only a Jira PAT exposes Jira tools, and an upstream authentication failure is returned to the client. `READ_ONLY_MODE` is a server setting for all sessions.

## Installation

### Source deployment

Install Node.js 22 or newer. Clone the TypeScript branch and install its dependencies. `npm ci` compiles TypeScript into `dist/`.

```sh
git clone -b refactor/typescript https://github.com/nexussdad/mcp-atlassian.git
cd mcp-atlassian
npm ci
```

#### HTTP server

In the checkout directory, configure `.env` for shared or per-user HTTP access and start the server:

```sh
npm start
```

`npm start` selects Streamable HTTP by default. Run `npm run build` after changing TypeScript source, then restart.

#### Local stdio

The MCP client starts the process on demand and sends MCP messages over standard input and output. Run this from the checkout directory to register the absolute paths with Codex:

```sh
codex mcp add atlassian -- node "$PWD/dist/cli.js" --transport stdio --env-file "$PWD/.env"
```

The JavaScript build uses Node.js, `package.json`, and the installed `node_modules/` alongside `dist/`.

### Standalone binary deployment

Download the executable for your operating system and CPU from [GitHub Releases](https://github.com/nexussdad/mcp-atlassian/releases). Each executable bundles the Node.js runtime and its dependencies.

| Operating system | x64 | ARM64 |
| --- | --- | --- |
| macOS | `mcp-atlassian-darwin-x64` (Intel) | `mcp-atlassian-darwin-arm64` (Apple Silicon) |
| Linux | `mcp-atlassian-linux-x64` (`x86_64`) | `mcp-atlassian-linux-arm64` (`aarch64`) |
| Windows | `mcp-atlassian-win32-x64.exe` | `mcp-atlassian-win32-arm64.exe` |

On macOS and Linux, grant execute permission to the downloaded file with `chmod +x <filename>`. If macOS blocks the first launch, verify the file against `SHA256SUMS` and approve it in System Settings under Privacy & Security. On Windows, run the `.exe` from PowerShell. Substitute your downloaded filename in the examples below.

#### HTTP server

Put `.env` in your working directory and run the command for your platform. The binary selects stdio by default, so select HTTP explicitly:

```sh
# macOS Apple Silicon
./mcp-atlassian-darwin-arm64 --transport streamable-http

# Linux x64
./mcp-atlassian-linux-x64 --transport streamable-http
```

```powershell
# Windows x64
.\mcp-atlassian-win32-x64.exe --transport streamable-http
```

Use `--env-file <absolute-path>` when your configuration is stored in another directory. Connect an MCP client using the [HTTP credentials above](#http-clients-and-credentials).

#### Local stdio

Register the executable in Codex from the directory containing the binary and `.env`. Codex starts the process when needed.

```sh
# macOS Apple Silicon
codex mcp add atlassian -- "$PWD/mcp-atlassian-darwin-arm64" --transport stdio --env-file "$PWD/.env"

# Linux x64
codex mcp add atlassian -- "$PWD/mcp-atlassian-linux-x64" --transport stdio --env-file "$PWD/.env"
```

```powershell
# Windows x64
codex mcp add atlassian -- "$PWD\mcp-atlassian-win32-x64.exe" --transport stdio --env-file "$PWD\.env"
```

### Docker deployment

Pull the image for the release you want. Images are published for Linux amd64 and arm64. You can also build from the checkout with `docker build -t mcp-atlassian:local .` and substitute `mcp-atlassian:local` for the published tag in the commands below.

```sh
docker pull ghcr.io/nexussdad/mcp-atlassian:0.25.1
```

#### HTTP server

Run the following from the directory containing the configured `.env`:

```sh
docker run --rm -d --name mcp-atlassian --env-file .env -p 127.0.0.1:8000:8000 ghcr.io/nexussdad/mcp-atlassian:0.25.1 --transport streamable-http
```

The process listens on `0.0.0.0:8000` inside the container. The mapping above makes it available to clients on the Docker host at `http://localhost:8000/mcp`. Use `-p 8000:8000` to publish the port on all host interfaces. Use an HTTPS reverse proxy or the server's TLS options for clients on other machines. [HTTP client configuration](#http-clients-and-credentials) · [Docker production setup](docs/advanced/docker-production.mdx)

#### Local stdio

Register the `docker run` command with Codex from the directory containing `.env`. `-i` keeps the standard input open for MCP messages. Codex manages the container process.

```sh
codex mcp add atlassian -- docker run --rm -i --env-file "$PWD/.env" ghcr.io/nexussdad/mcp-atlassian:0.25.1 --transport stdio
```

## Development and compatibility

```sh
npm ci
npm test
npm run docs:tools -- --check
npm run build:binary
```

The standalone executable is written to `artifacts/` for the operating system and architecture of the build machine. Push a `v<version>` or `node-v<version>` tag matching `package.json` to publish the six Linux, macOS, and Windows executables, the npm package, and checksums. The same workflow publishes Linux amd64 and arm64 container images to GHCR. [Build and release instructions](docs/installation.mdx)

The Jira and Confluence MCP discovery contract is pinned to upstream v0.24.8. Tests compare all 98 Cloud tool definitions, 96 Data Center definitions, and 57 Data Center read-only definitions. Bitbucket has its own REST and MCP protocol tests. [Compatibility](docs/compatibility.mdx) · [Tool reference](docs/tools-reference.mdx)
