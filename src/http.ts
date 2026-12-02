import type { Context } from 'hono';
import { z } from 'zod';
import type { Actor, Scope } from './scopes.js';

// tenantId, keyMode: set by the /v1 auth middleware (keyMode = mode of the API key used); webinar: set by the public API middleware.
// billingOk: tenant passes the billing gate (plans.ts billingOk).
// keyId: the API key's id (null for a host session). scope: the key's scope (sessions are admin). actor: who calls,
// 'oauth' for a key minted by the OAuth token endpoint (oauthClientId set). dryRun: ?dry_run=true (src/safety.ts).
export type Env = { Variables: {
  tenantId: string; keyMode: 'live' | 'test'; webinar: unknown; billingOk: boolean;
  keyId: string | null; scope: Scope; actor: Actor; oauthClientId: string | null; dryRun: boolean;
} };

/**
 * In-process calls from the host app into /v1 (the way src/mcp/http.ts uses app.fetch), authenticated by the
 * session instead of a plaintext key. The tenant travels in the Hono env under a Symbol: a network request can
 * never carry a Symbol key (node-server passes { incoming, outgoing }), so this cannot be forged from outside.
 */
export const INTERNAL_TENANT = Symbol('wc.internalTenant');
export const internalTenant = (env: unknown): string | undefined => {
  const v = env && typeof env === 'object' ? (env as Record<symbol, unknown>)[INTERNAL_TENANT] : undefined;
  return typeof v === 'string' ? v : undefined;
};
/**
 * The dashboard agent (src/agent.ts) next to the tenant (same Symbol rule): the call runs with scope write and actor
 * 'agent' instead of the host session's admin, so the agent can never mint keys, webhooks or approve follow-ups.
 */
export const INTERNAL_AGENT = Symbol('wc.internalAgent');
export const internalAgent = (env: unknown): boolean =>
  !!env && typeof env === 'object' && (env as Record<symbol, unknown>)[INTERNAL_AGENT] === true;
/** The session's key mode next to the tenant (same Symbol rule): 'live' only when the env says so, else 'test'. */
export const INTERNAL_KEY_MODE = Symbol('wc.internalKeyMode');
export const internalKeyMode = (env: unknown): 'live' | 'test' =>
  env && typeof env === 'object' && (env as Record<symbol, unknown>)[INTERNAL_KEY_MODE] === 'live' ? 'live' : 'test';

export const err = (c: Context, status: 400 | 401 | 402 | 403 | 404 | 409 | 410 | 413 | 429 | 500 | 502 | 503, code: string, message: string, details?: unknown) =>
  c.json({ error: { code, message, ...(details ? { details } : {}) } }, status);

/** 400 invalid_request. Unknown fields are named in the message and in details.unknown_fields, never silently dropped. */
export const invalid = (c: Context, e: z.ZodError) => {
  const unknown = e.issues.flatMap((i) => (i.code === 'unrecognized_keys' ? i.keys.map((k) => [...i.path, k].join('.')) : []));
  return err(c, 400, 'invalid_request', unknown.length ? `Unknown field(s): ${unknown.join(', ')}` : 'Request body is invalid',
    { ...z.flattenError(e), ...(unknown.length ? { unknown_fields: unknown } : {}) });
};

export async function parseBody<T extends z.ZodType>(c: Context, schema: T) {
  const raw = await c.req.json().catch(() => undefined);
  const parsed = schema.safeParse(raw);
  return parsed.success
    ? { ok: true as const, data: parsed.data as z.infer<T> }
    : { ok: false as const, res: invalid(c, parsed.error) };
}

/**
 * What onError logs. Postgres errors carry row data (detail: "Key (email)=(ann@x.example)", parameters):
 * log only the error code and constraint, never the row.
 */
export const errorLog = (e: unknown): unknown[] => {
  const pg = e as { name?: string; code?: string; constraint_name?: string };
  return pg?.name === 'PostgresError' ? ['postgres error', { code: pg.code, constraint: pg.constraint_name ?? null }] : [e];
};
