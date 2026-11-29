import type { Hono } from 'hono';
import { z } from 'zod';
import type { Sql } from './db.js';
import { err, parseBody, type Env } from './http.js';
import { hashKey, mintKey } from './keys.js';
import { UUID } from './app.js';
import { SCOPES, scopeAtLeast, type Scope } from './scopes.js';

const createKey = z.object({
  label: z.string().trim().min(1).max(100).optional(),
  mode: z.enum(['live', 'test']).optional(),
  scope: z.enum(SCOPES).optional(), // default: the caller's scope; never above it
}).strict();

type KeyRow = {
  id: string; mode: 'live' | 'test'; scope: Scope; key_hint: string; label: string | null; created_at: Date;
  last_used_at: Date | null; revoked_at: Date | null; expires_at: Date | null;
};
const COLS = 'id, mode, scope, key_hint, label, created_at, last_used_at, revoked_at, expires_at';
/** What a key looks like in a list: never the key, only its start and its last 4 characters. */
export const keyView = (k: KeyRow) => ({
  id: k.id, label: k.label, mode: k.mode, scope: k.scope, prefix: `wc_${k.mode}_`, hint: k.key_hint, display: `wc_${k.mode}_...${k.key_hint}`,
  created_at: k.created_at, last_used_at: k.last_used_at, revoked_at: k.revoked_at, expires_at: k.expires_at,
});

/** API keys of the calling tenant: list, create (plaintext shown once), revoke. Scopes: src/scopes.ts. */
export function registerApiKeys(app: Hono<Env>, sql: Sql) {
  app.get('/v1/keys', async (c) => {
    const rows = await sql<KeyRow[]>`
      select ${sql.unsafe(COLS)} from api_keys
      where tenant_id = ${c.var.tenantId} order by revoked_at is not null, created_at desc`;
    return c.json({ data: rows.map(keyView) });
  });

  app.post('/v1/keys', async (c) => {
    // The body is optional here (openapi): an empty body means {}. Invalid JSON is still a 400.
    const text = await c.req.text();
    const body = text.trim() === '' ? { ok: true as const, data: createKey.parse({}) } : await parseBody(c, createKey);
    if (!body.ok) return body.res;
    // src/safety.ts refuses this for OAuth tokens already (OAUTH_DENIED); kept here so the rule holds on its own: a key
    // minted from a 1 h grant would outlive the grant and survive revoking the connection.
    if (c.var.actor === 'oauth') return err(c, 403, 'oauth_not_allowed', 'POST /v1/keys cannot be called with an OAuth connection: what it creates would outlive the connection. Use an API key or the host app.');
    // A credential never mints a stronger one: the mode defaults to the caller's, and only a live caller gets a live key.
    const mode = body.data.mode ?? c.var.keyMode;
    if (mode === 'live' && c.var.keyMode !== 'live') return err(c, 403, 'live_key_required', 'Only a live key can create a live key');
    // Same rule for the scope: default the caller's, never above it (a host session is admin).
    const scope = body.data.scope ?? c.var.scope;
    if (!scopeAtLeast(c.var.scope, scope)) {
      return err(c, 403, 'insufficient_scope', `A key with scope ${c.var.scope} cannot create a key with scope ${scope}`, { required: scope, scope: c.var.scope });
    }
    const key = mintKey(mode);
    const [row] = await sql<KeyRow[]>`
      insert into api_keys (tenant_id, mode, scope, key_hash, key_hint, label)
      values (${c.var.tenantId}, ${mode}, ${scope}, ${hashKey(key)}, ${key.slice(-4)}, ${body.data.label ?? null})
      returning ${sql.unsafe(COLS)}`;
    return c.json({ ...keyView(row!), api_key: key, note: 'Shown once. Only its sha256 hash is stored.' }, 201);
  });

  app.delete('/v1/keys/:id', async (c) => {
    const id = c.req.param('id');
    if (!UUID.test(id)) return err(c, 404, 'not_found', 'API key not found');
    // A test caller may revoke only test keys (403 for a live one), so a staging key cannot lock out the owner.
    if (c.var.keyMode !== 'live') {
      const [k] = await sql<{ mode: string }[]>`select mode from api_keys where id = ${id} and tenant_id = ${c.var.tenantId}`;
      if (k?.mode === 'live') return err(c, 403, 'live_key_required', 'Only a live key can revoke a live key');
    }
    const [row] = await sql<KeyRow[]>`
      update api_keys set revoked_at = coalesce(revoked_at, now())
      where id = ${id} and tenant_id = ${c.var.tenantId} and (${c.var.keyMode} = 'live' or mode = 'test')
      returning ${sql.unsafe(COLS)}`;
    if (!row) return err(c, 404, 'not_found', 'API key not found');
    return c.json(keyView(row));
  });
}
