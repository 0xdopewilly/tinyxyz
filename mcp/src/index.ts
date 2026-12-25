#!/usr/bin/env node
/** Starts the unofficial Tiny MCP server on stdio. */

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createTinyServer, optionsFromEnv } from "./server.ts";

async function main(): Promise<void> {
  const options = optionsFromEnv(process.env);
  const server = createTinyServer(options);
  await server.connect(new StdioServerTransport());
  const trading = options.allowTrading && options.client.canSign;
  // stderr only: stdout carries the protocol
  console.error(`tinyxyz-mcp ready (unofficial). Account reads: ${options.client.canReadAccount ? "on" : "off"}. Trading tools: ${trading ? "on" : "off"}.`);
}

main().catch((error: Error) => {
  console.error(`tinyxyz-mcp failed to start: ${error.message}`);
  process.exit(1);
});
