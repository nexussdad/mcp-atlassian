# Contributing

Use a feature branch and Node.js 22 or later. Install the locked dependencies with `npm ci` and run `npm test` before committing. For changes to REST requests and data transformations, add targeted cases using a local HTTP fixture. Run `npm run docs:tools` after changing the tool contract. Keep implementation changes separate from intentional changes to the public MCP contract.

See [the compatibility matrix](docs/compatibility.mdx) for the verified baseline and known deployment differences.
