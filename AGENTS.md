# MCP Atlassian

- `src/cli.ts` applies environment and CLI configuration and starts the service.
- `src/server.ts` registers MCP tools and manages HTTP transports.
- `src/jira.ts` and `src/confluence.ts` define product tools. The adjacent modules implement their REST clients, authorization, and data transformations.
- `src/tool-contracts.json` records the pinned upstream MCP discovery contract. Update it only for an intentional public API change.
- `tests/` uses the Node test runner with local Atlassian fixtures. `scripts/` builds the distribution and tool catalog.

Use Node.js 22+ and `npm ci`. Work on a feature branch, run `npm test`, and run `npm run docs:tools` after changing tool registration or metadata. Preserve Cloud and Data Center behavior, credential isolation, and read-only and scope enforcement. Keep JSON-RPC output on stdout in stdio mode and diagnostics on stderr.
