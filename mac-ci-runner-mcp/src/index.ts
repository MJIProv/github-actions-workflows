#!/usr/bin/env node
/**
 * MCP server for the self-hosted GitHub Actions runners on a Mac.
 * stdio only: it reads local processes, logs and disks, so it runs on the Mac itself.
 */
import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { registerTools } from "./tools.js";

function createServer(): McpServer {
  const server = new McpServer({ name: "mac-ci-runner-mcp-server", version: "1.0.0" });
  registerTools(server);
  return server;
}

serveStdio(createServer);
console.error("mac-ci-runner-mcp-server running on stdio");
