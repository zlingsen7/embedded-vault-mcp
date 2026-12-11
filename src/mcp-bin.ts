#!/usr/bin/env node
import { runStdioMcpFromArgs } from "./mcp/server.js";

runStdioMcpFromArgs(process.argv.slice(2)).catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(`emb-vault-mcp error: ${message}\n`);
  process.exit(1);
});
