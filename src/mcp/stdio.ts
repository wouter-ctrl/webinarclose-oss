// MCP server over stdio. Usage: WEBINARCLOSE_API_URL=... WEBINARCLOSE_API_KEY=wc_... npm run mcp
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { apiClient } from './client.js';
import { createMcpServer, keyScope } from './server.js';

const api = apiClient({
  baseUrl: process.env.WEBINARCLOSE_API_URL ?? 'http://127.0.0.1:3150',
  apiKey: process.env.WEBINARCLOSE_API_KEY ?? '',
});
// Same tool list as remote /mcp for this key: filtered by the key's scope.
await createMcpServer(api, { scope: await keyScope(api) }).connect(new StdioServerTransport());
