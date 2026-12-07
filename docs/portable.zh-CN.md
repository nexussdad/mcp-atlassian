# 自部署版安装与兼容性

本分支基于 `sooperset/mcp-atlassian` 的 `v0.24.8`（`29518e3`）。第一阶段整理 Jira 创建元数据分页、Confluence 评论读取及 CLI 配置。所有入口调用同一个 Jira / Confluence 服务。独立程序内置 CPython、锁定的 Python 运行时依赖和 WPAD extra。Node.js 22 客户端使用 TypeScript 启动器，把参数、环境和标准输入输出传给该程序。

## 连接自部署的 Jira 和 Confluence

沿用现有的配置文件、环境变量和 CLI 参数即可。以下示例使用 Data Center 的个人访问令牌。把文件保存在仅服务进程账户可读的位置，例如 `/absolute/path/atlassian.env`。

```dotenv
JIRA_URL=https://jira.example.com/jira
JIRA_PERSONAL_TOKEN=your-jira-pat
CONFLUENCE_URL=https://wiki.example.com/confluence
CONFLUENCE_PERSONAL_TOKEN=your-confluence-pat
```

URL 要包含实际部署的上下文路径。上游支持的 Basic、OAuth、项目和空间过滤也沿用原配置。需要限制写入时可设置 `READ_ONLY_MODE=true`。

### 通过 MCP 客户端安装

下载与系统和 CPU 匹配的 `.tgz` 文件。在已有 Node.js 22+ 的机器上，以下命令会将服务注册到 Codex。包中自带服务程序，安装后的运行无需另行下载 Python 包。

```sh
codex mcp add atlassian -- npx -y --package=/absolute/path/mcp-atlassian-linux-x64.tgz mcp-atlassian --env-file /absolute/path/atlassian.env
```

Claude Code 的等价命令如下。

```sh
claude mcp add --transport stdio atlassian -- npx -y --package=/absolute/path/mcp-atlassian-linux-x64.tgz mcp-atlassian --env-file /absolute/path/atlassian.env
```

发布到 fork 的 GitHub Release 后，同一条命令的 `--package` 也接受完整的 Release asset HTTPS URL。需要在离线系统上安装时可以直接使用独立程序。

### 直接使用独立程序

Linux 或 macOS 下载后二进制需要执行权限。第一条命令可先检查运行环境；第二条使用程序的绝对路径注册服务。

```sh
chmod +x /absolute/path/mcp-atlassian-linux-x64
/absolute/path/mcp-atlassian-linux-x64 --version
codex mcp add atlassian -- /absolute/path/mcp-atlassian-linux-x64 --env-file /absolute/path/atlassian.env
```

也可手动填写客户端配置。

```json
{
  "mcpServers": {
    "atlassian": {
      "command": "/absolute/path/mcp-atlassian-linux-x64",
      "args": ["--env-file", "/absolute/path/atlassian.env"]
    }
  }
}
```

通过 `ATLASSIAN_OAUTH_CLIENT_STORAGE_FACTORY` 使用自定义模块时，可通过 `PYTHONPATH` 指向其安装目录；带原生扩展的插件需与内置 CPython 及平台兼容。

Linux 的预构建文件面向 glibc。在 Windows 上将 `command` 指向对应的 `.exe`。启动时程序会解包到系统临时目录，该目录必须允许执行。

### 独立 HTTP 服务

```sh
/absolute/path/mcp-atlassian-linux-x64 --env-file /absolute/path/atlassian.env --transport streamable-http --host 127.0.0.1 --port 9000
codex mcp add atlassian --url http://127.0.0.1:9000/mcp
```

部署在反向代理后或需要多个客户端时，沿用现有服务的网络、认证与 TLS 配置。原有的 SSE 和无状态 Streamable HTTP 模式可继续使用。

### 源码和 Docker

Git bundle 包含此次重构和对应的上游历史。使用 fork 时，替换下方的克隆地址即可。

```sh
git clone -b refactor/runtime-v0.24.8 /absolute/path/mcp-atlassian.bundle mcp-atlassian
cd mcp-atlassian
uv sync --frozen
uv run mcp-atlassian --env-file /absolute/path/atlassian.env
```

仓库根目录的 Dockerfile 保留了上游部署方式。可以本机 build，随后启动 HTTP 服务。

```sh
docker build --build-arg VERSION=0.24.8 -t mcp-atlassian:local .
docker run --rm --env-file /absolute/path/atlassian.env -p 127.0.0.1:9000:9000 mcp-atlassian:local --transport streamable-http --host 0.0.0.0 --port 9000
```

从容器仓库拉取时使用 fork 实际发布的镜像名和标签。现有 Docker Publish 工作流在 `vX.Y.Z` 标签发布时推送到 `ghcr.io/<owner>/<repo>`。用户匿名拉取还需要将 GHCR 包设为公开。独立程序的 `portable-v*` 标签单独触发便携版构建。

### 从源码构建便携版

以下命令需在目标操作系统和架构上执行。CI 配置覆盖 glibc Linux x64/arm64、macOS x64/arm64 和 Windows x64。Windows ARM64 仍缺少锁定的 WPAD 依赖 wheel。

```sh
uv sync --locked --no-dev --no-editable --extra wpad --python 3.12
uv pip install --python .venv -r scripts/portable/build-requirements.txt
uv run --no-sync python -m PyInstaller --noconfirm --distpath portable-out scripts/portable/mcp-atlassian.spec
npm ci --prefix packaging/npm
node packaging/npm/pack.mjs portable-out/mcp-atlassian-linux-x64 portable-out "$(uv run --no-sync python scripts/portable/npm-version.py)"
```

## 核对现有客户端的兼容性

`scripts/compat/verify.py` 会通过真实 MCP stdio 会话分别启动上游与候选服务，比较所有公开工具的名称、描述、输入 schema、注解及协议响应。它使用本机模拟的 Jira / Confluence REST 服务验证 Data Center 的读写和错误处理。无需连接到生产实例。

```sh
git clone --branch v0.24.8 --depth 1 https://github.com/sooperset/mcp-atlassian.git ../mcp-atlassian-upstream
uv run --frozen python scripts/compat/verify.py --baseline ../mcp-atlassian-upstream --candidate .
uv run --frozen python scripts/compat/verify.py --http --baseline ../mcp-atlassian-upstream --candidate .
uv run --frozen python scripts/compat/verify.py --baseline ../mcp-atlassian-upstream --candidate-command "$PWD/portable-out/mcp-atlassian-linux-x64"
```

上游在 Data Center 模式公开 96 个工具，只读模式公开 57 个。Cloud 模式公开 98 个，其中 `jira_batch_get_changelogs` 与 `jira_move_issue` 仅在 Cloud 注册。上述数量与未配置工具名或工具组过滤器的上下文对应，实际可见范围还取决于所配置的产品、访问模式和过滤条件。
