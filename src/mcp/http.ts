import type { Context, Hono } from 'hono';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import type { Config } from '../app.js';
import type { Sql } from '../db.js';
import { err, type Env } from '../http.js';
import { hashKey } from '../keys.js';
import type { Scope } from '../scopes.js';
import { OAUTH_DENIED } from '../safety.js';
import { apiClient } from './client.js';
import { createMcpServer } from './server.js';

/**
 * Remote MCP over Streamable HTTP at POST /mcp (behind WC_REMOTE_MCP=1).
 * Same tools as the stdio server, but nobody has to clone the repo or run npx:
 * Claude Code, Cursor, ChatGPT developer mode and claude.ai (request-header auth) connect by URL
 * with `Authorization: Bearer wc_live_...`.
 *
 * Stateless: one MCP server + transport per request, JSON responses, no sessions to keep.
 * The tools call the /v1 API in-process (app.fetch), so the key never leaves this process
 * and every tenant check, rate limit and strict body rule of /v1 still applies.
 * Auth: a bearer API key, or an OAuth access token (src/oauth.ts), which is an API key with a scope and an expiry.
 * The tool list is filtered by the key's scope; an OAuth token does not see the tools of OAUTH_DENIED routes. With cfg.publicUrl set (OAuth on), a 401 points clients at the
 * RFC 9728 protected resource metadata, which is how claude.ai and ChatGPT find the OAuth server.
 */
export function registerRemoteMcp(app: Hono<Env>, sql: Sql, cfg: Pick<Config, 'publicUrl'> = {}) {
  const pub = cfg.publicUrl?.replace(/\/+$/, '');
  const unauthorized = (c: Context<Env>, msg: string) => {
    c.header('WWW-Authenticate', pub ? `Bearer resource_metadata="${pub}/.well-known/oauth-protected-resource"` : 'Bearer realm="webinarclose"');
    return err(c, 401, 'unauthorized', msg);
  };

  app.post('/mcp', async (c) => {
    const key = c.req.header('Authorization')?.match(/^Bearer (wc_(?:live|test)_\S+)$/)?.[1];
    if (!key) return unauthorized(c, 'Missing or malformed API key');
    const [row] = await sql<{ scope: Scope; expired: boolean; oauth: boolean }[]>`
      select scope, coalesce(expires_at <= now(), false) as expired, oauth_client_id is not null as oauth
      from api_keys where key_hash = ${hashKey(key)} and revoked_at is null`;
    if (!row) return unauthorized(c, 'Invalid API key');
    if (row.expired) return unauthorized(c, 'API key has expired');

    const api = apiClient({
      baseUrl: 'http://127.0.0.1', // never dialled: fetch below goes straight into this app
      apiKey: key,
      // The caller's socket (and proxy header) go along, so the audit log records the agent's address, not 127.0.0.1.
      fetch: async (input, init) => {
        const req = new Request(input, init);
        const xff = c.req.header('x-forwarded-for');
        if (xff) req.headers.set('x-forwarded-for', xff);
        const incoming = (c.env as { incoming?: unknown } | undefined)?.incoming;
        return app.fetch(req, incoming ? { incoming } : undefined);
      },
    });
    const server = createMcpServer(api, { scope: row.scope, hideRoutes: row.oauth ? OAUTH_DENIED : undefined });
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await server.connect(transport);
    try {
      return await transport.handleRequest(c.req.raw);
    } finally {
      void server.close();
    }
  });
  // Stateless server: no SSE stream to open and no session to delete.
  for (const m of ['get', 'delete'] as const) {
    app[m]('/mcp', (c) => {
      c.header('Allow', 'POST');
      return c.json({ error: { code: 'method_not_allowed', message: 'Use POST for MCP requests' } }, 405);
    });
  }
}
