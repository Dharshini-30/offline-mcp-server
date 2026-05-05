#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { registerFilesystemTools } from "./tools/filesystem.js";
import { fileURLToPath } from "url";
import path from "path";

// Read CLI args — fall back to cwd so IDEs can call us without explicit args
const cliDirs = process.argv.slice(2);
const allowedDirs = cliDirs.length > 0 ? cliDirs : [process.cwd()];

// Debug log (goes to stderr, safe for stdio transport)
console.error("[MCP] Starting server...");
console.error("[MCP] Allowed directories:", allowedDirs);

try {
  const server = new McpServer({
    name: "offline-mcp-server",
    version: "1.0.0"
  });

  registerFilesystemTools(server, allowedDirs);

  const transport = new StdioServerTransport();

  await server.connect(transport);

  console.error("[MCP] Server connected successfully.");
} catch (err) {
  console.error("[MCP FATAL ERROR]", err);
  process.exit(1);
}