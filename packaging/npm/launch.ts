#!/usr/bin/env node
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const executableName = process.platform === "win32" ? "mcp-atlassian.exe" : "mcp-atlassian";
const executable = fileURLToPath(new URL("./runtime/" + executableName, import.meta.url));
const child = spawn(executable, process.argv.slice(2), { stdio: "inherit" });

// MCP clients may signal only their direct child when removing a stdio server.
const signals: NodeJS.Signals[] = process.platform === "win32"
  ? ["SIGINT", "SIGTERM"]
  : ["SIGHUP", "SIGINT", "SIGTERM"];
const handlers = new Map<NodeJS.Signals, () => void>();
for (const signal of signals) {
  const forward = () => child.kill(signal);
  handlers.set(signal, forward);
  process.on(signal, forward);
}

child.once("error", (error: Error) => {
  console.error(`mcp-atlassian: ${error.message}`);
  process.exitCode = 1;
});
child.once("close", (code, signal) => {
  for (const [name, handler] of handlers) process.off(name, handler);
  if (signal && process.platform !== "win32") process.kill(process.pid, signal);
  else process.exitCode = code ?? 1;
});
