import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { isScope, type Scope } from '../scopes.js';
import type { ApiClient } from './client.js';
import { registerTools } from './tool.js';
import { TOOLS } from './tools/index.js';

export { ERROR_CODES } from './tool.js';

/**
 * MCP server over the Webinarclose API, one tenant (the API key's), built from TOOLS (src/mcp/tools/).
 * Every tool answers with structured output: result 'ok' | 'error' and, on error, an enum code (src/mcp/tool.ts).
 * Join tokens (LiveKit JWTs) are deliberately not exposed: they are credentials for humans, not agents.
 * scope: list only the tools a key with this scope may call (no scope = all tools; the API checks scope anyway).
 */
export function createMcpServer(api: ApiClient, opts: { scope?: Scope; hideRoutes?: ReadonlySet<string> } = {}) {
  const server = new McpServer({ name: 'webinarclose', version: '0.3.0' });
  registerTools(server, api, TOOLS, opts.scope, opts.hideRoutes);
  return server;
}

/**
 * The scope of the server's own key, from GET /v1/tenant (the get_account route): stdio lists the same tools for a key
 * as remote /mcp, which reads the scope from the database. undefined (all tools) when the API cannot be reached at
 * start; the API still checks the scope of every call.
 */
export async function keyScope(api: ApiClient): Promise<Scope | undefined> {
  try {
    const s = (await api.request<{ key?: { scope?: unknown } }>('GET', '/v1/tenant')).key?.scope;
    return isScope(s) ? s : undefined;
  } catch {
    return undefined;
  }
}
