#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { getDefaultConfigPaths } from '../core/paths.mjs';
import { createMcpServer } from './server.mjs';

async function main() {
  const server = createMcpServer(getDefaultConfigPaths());
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error('Failed to start AGY Project Manager MCP server:', err);
  process.exit(1);
});
