import { z } from 'zod';
import { SCOPES } from '../../scopes.js';
import { defineTool, type ToolDef } from '../tool.js';

/** Account group: API keys and the audit log (owner WP1, PLAN.md section 3). */
const keyId = z.string().uuid().describe('API key id (UUID) from list_keys or create_key');

export const keyTools: ToolDef[] = [
  defineTool({
    name: 'list_keys',
    title: 'List API keys',
    group: 'Account',
    description: 'List this account\'s API keys, active first, newest first. Never the key itself: each entry has id, label, '
      + 'mode (live or test), scope (read, write or admin), display (e.g. "wc_live_...a1b2"), created_at, last_used_at, '
      + 'revoked_at and expires_at (null = never; keys from an OAuth connection expire after 1 hour).',
    scope: 'read',
    kind: 'read',
    rest: 'GET /v1/keys',
    inputSchema: {},
    run: async (_args, ctx) => (await ctx.call<{ data: unknown[] }>({})).data,
  }),
  defineTool({
    name: 'create_key',
    title: 'Create API key',
    group: 'Account',
    description: 'Create an API key and return it in plaintext (api_key) once; only its hash is stored, so hand it to the '
      + 'user right away. scope: read (only GET), write (also changes webinars, registrants, live tools) or admin (also keys, '
      + 'webhooks, account settings, approving follow-ups). Default scope and mode: the ones of the key making this call; '
      + 'a key never creates a key above its own scope (insufficient_scope) and only a live key creates a live key. '
      + 'Example: {"label": "Reporting bot", "scope": "read"}.',
    scope: 'admin',
    kind: 'write',
    rest: 'POST /v1/keys',
    inputSchema: {
      label: z.string().min(1).max(100).optional().describe('Name for the key, e.g. "Zapier" or "Reporting bot"'),
      mode: z.enum(['live', 'test']).optional().describe('live or test; default the mode of the calling key'),
      scope: z.enum(SCOPES).optional().describe('read, write or admin; default the scope of the calling key, never higher'),
    },
  }),
  defineTool({
    name: 'revoke_key',
    title: 'Revoke API key',
    group: 'Account',
    description: 'Revoke an API key: it stops working at once, for every agent or integration using it. Cannot be undone '
      + '(create a new key instead). Revoking an already revoked key changes nothing. A test key can revoke only test keys. '
      + 'Requires confirm: true.',
    scope: 'admin',
    kind: 'write',
    idempotent: true,
    destructive: true,
    rest: 'DELETE /v1/keys/:id',
    params: { id: 'key_id' },
    inputSchema: {
      key_id: keyId,
      confirm: z.boolean().optional().describe('Must be true (not needed for dry_run); set it only when the user asked to revoke this key'),
    },
    run: async ({ key_id }, ctx) => ctx.call({ id: key_id }),
  }),
  defineTool({
    name: 'get_audit_log',
    title: 'Get audit log',
    group: 'Account',
    description: 'Every change made through the API, newest first: who (actor key, session or oauth; key_id; oauth_client_id), '
      + 'which MCP tool, method, path, status, dry_run, idempotent_replay and args_hash (sha256 of the request body; the body '
      + 'itself is never stored). Filter by key_id, tool (e.g. "create_webinar") or since (ISO 8601, e.g. '
      + '2026-12-01T00:00:00Z). limit 1-200 (default 50); pass next_cursor back as cursor for the next page.',
    scope: 'read',
    kind: 'read',
    rest: 'GET /v1/audit',
    inputSchema: {
      key_id: keyId.optional(),
      tool: z.string().regex(/^[a-z_]{3,40}$/).optional().describe('MCP tool name, e.g. "create_webinar"'),
      since: z.string().optional().describe('ISO 8601 datetime with offset, e.g. 2026-12-01T00:00:00Z'),
      limit: z.number().int().min(1).max(200).optional().describe('Entries per page, 1-200, default 50'),
      cursor: z.string().optional().describe('next_cursor from the previous page'),
    },
  }),
];
