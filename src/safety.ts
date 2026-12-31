import { createHash, randomUUID } from 'node:crypto';
import type { Context, Hono, Next } from 'hono';
import type { AgenticCtx } from './agentic.js';
import type { Sql } from './db.js';
import { dryRunSupported, dryRunUnsupported, inDryRun } from './dryrun.js';
import { err, errorLog, type Env } from './http.js';
import { requiredScope, routeOf, scopeAtLeast } from './scopes.js';
import { registerAudit } from './audit.js';
import { clientIpOf } from './embed.js';

/**
 * /v1 safety middleware, registered by createApp right after auth (PLAN.md section 0.4), so REST, MCP and the host
 * app share it. In this order, for every /v1 request:
 * 1. scope check: the route's scope from src/scopes.ts, else 403 insufficient_scope (details.required). OAuth access
 *    tokens never reach OAUTH_DENIED (credentials that would outlive the grant): 403 oauth_not_allowed.
 * 2. writes only (not GET/HEAD/OPTIONS): one audit_log row after the answer, also for refusals and replays.
 * 3. ?dry_run=true: the real handler in a transaction that is always rolled back (src/dryrun.ts); a 2xx answer
 *    becomes 200 {dry_run: true, status, result}, any other answer passes unchanged. /v1/billing writes: 400.
 *    Credentials in the result (CREDENTIAL_FIELDS) are replaced by DRY_RUN_PLACEHOLDER.
 * 4. Idempotency-Key: same key, same caller (API key, or session + mode) and same method + path + body within 24 h
 *    replays the stored status and body. Another caller or body: 409 idempotency_conflict; still running: 409
 *    idempotency_in_progress. Stored: 2xx and deterministic 4xx only (not 5xx, not TRANSIENT, not dry runs).
 *    Credentials (CREDENTIAL_FIELDS) are never stored: a replay answers them as null and lists them in
 *    `redacted_on_replay`. Keys are per tenant; each claim carries a token, so a takeover never mixes two runs.
 */

const READS = new Set(['GET', 'HEAD', 'OPTIONS']);
const TOOL = /^[a-z_]{3,40}$/;
const IDEMPOTENCY_KEY = /^[\x21-\x7e]{1,255}$/;
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

/** Routes an OAuth access token may never call: they mint credentials or outbound feeds that outlive the grant. */
export const OAUTH_DENIED = new Set(['POST /v1/keys', 'POST /v1/webhooks', 'POST /v1/webinars/:id/presenters']);
/** Response fields that are credentials, per route: never stored for a replay, never real in a dry run. */
export const CREDENTIAL_FIELDS: Record<string, readonly string[]> = {
  'POST /v1/keys': ['api_key'],
  'POST /v1/webhooks': ['secret'],
  'POST /v1/webinars/:id/join': ['token'],
  'POST /v1/webinars/:id/presenters': ['url'], // carries the studio token
  'POST /v1/webinars/:id/recordings/upload': ['upload'], // a presigned PUT to the bucket
};
export const DRY_RUN_PLACEHOLDER = 'dry_run_placeholder';
/**
 * 4xx answers that depend on the moment, not on the request: a retry with the same Idempotency-Key runs again.
 * 402 billing, 408 timeout, 409 state (webinar_ended, poll_open, not_live, in progress), 423, 425, 429 rate limits.
 */
const TRANSIENT = new Set([402, 408, 409, 423, 425, 429]);
const storable = (status: number) => status < 500 && !TRANSIENT.has(status);

const credentialsOf = (method: string, path: string) => {
  const route = routeOf(method, path);
  return route ? CREDENTIAL_FIELDS[route] ?? [] : [];
};
/** body with each credential field that is present set to `to`; the names of the fields that were replaced. */
function replaceFields(body: unknown, fields: readonly string[], to: unknown): { body: unknown; replaced: string[] } {
  if (!fields.length || !body || typeof body !== 'object' || Array.isArray(body)) return { body, replaced: [] };
  const out = { ...(body as Record<string, unknown>) };
  const replaced = fields.filter((f) => f in out);
  for (const f of replaced) out[f] = to;
  return { body: out, replaced };
}

// status: the handler's own status when a dry run wrapped it in a 200.
interface Audit { dryRun: boolean; replay: boolean; status?: number }

export function registerAgentSafety(app: Hono<Env>, ctx: AgenticCtx): void {
  const { sql } = ctx;

  app.use('/v1/*', async (c, next) => {
    const method = c.req.method.toUpperCase();
    const write = !READS.has(method);
    if (!write) return checkScope(c) ?? next();

    const raw = await c.req.text();
    const audit: Audit = { dryRun: false, replay: false };
    try {
      await guardedWrite(c, next, raw, audit);
    } catch (e) {
      audit.status = 500;
      throw e;
    } finally {
      await writeAudit(sql, c, raw, audit, audit.status ?? c.res.status, clientIpOf(c, ctx.cfg.trustProxy));
    }
  });

  async function guardedWrite(c: Context<Env>, next: Next, raw: string, audit: Audit) {
    const denied = checkScope(c);
    if (denied) { c.res = denied; return; }

    const flag = c.req.query('dry_run');
    if (flag !== undefined && flag !== 'true' && flag !== 'false') {
      c.res = err(c, 400, 'invalid_request', 'dry_run must be true or false');
      return;
    }
    const key = c.req.header('Idempotency-Key');
    if (key !== undefined && !IDEMPOTENCY_KEY.test(key)) {
      c.res = err(c, 400, 'invalid_request', 'Idempotency-Key must be 1 to 255 printable ASCII characters without spaces');
      return;
    }

    if (flag === 'true') {
      if (!dryRunSupported(c.req.path)) { c.res = dryRunUnsupported(c); return; }
      audit.dryRun = true;
      c.set('dryRun', true);
      await inDryRun(sql, () => next());
      const inner = c.res;
      if (inner.status >= 200 && inner.status < 300) {
        const status = inner.status;
        audit.status = status;
        const text = await inner.text();
        let result: unknown = null;
        try { result = text ? JSON.parse(text) : null; } catch { result = text; }
        // Nothing was created, so no credential is handed out (a LiveKit JWT would even be valid on its own).
        result = replaceFields(result, credentialsOf(c.req.method, c.req.path), DRY_RUN_PLACEHOLDER).body;
        c.res = undefined;
        c.res = c.json({ dry_run: true, status, result }, 200);
      }
      return;
    }

    if (key === undefined) return next();
    await idempotent(c, next, raw, key, audit);
  }

  async function idempotent(c: Context<Env>, next: Next, raw: string, key: string, audit: Audit) {
    const tenantId = c.var.tenantId;
    // The caller is part of the fingerprint: another key (or mode) of the same tenant never gets this answer replayed,
    // so a replay cannot skip the handler's own checks (live_key_required, scope of the minted key).
    const caller = `${c.var.keyId ?? c.var.actor}|${c.var.keyMode}`;
    const fingerprint = sha256(`${caller}|${c.req.method.toUpperCase()} ${c.req.path}\n${raw}`);
    // Claim the key. An old row (24 h) or one left in flight by a crash (5 min) is taken over; the claim token makes
    // the store and the cleanup below act only on this request's own claim, never on a later takeover's.
    const claim = randomUUID();
    const claimed = await sql`
      insert into idempotency_keys (tenant_id, key, fingerprint, claim) values (${tenantId}, ${key}, ${fingerprint}, ${claim})
      on conflict (tenant_id, key) do update set fingerprint = excluded.fingerprint, status = null, body = null, redacted = null,
        claim = excluded.claim, created_at = now()
      where idempotency_keys.created_at <= now() - interval '24 hours'
         or (idempotency_keys.status is null and idempotency_keys.created_at <= now() - interval '5 minutes')
      returning 1`;
    if (!claimed.length) {
      const [row] = await sql<{ fingerprint: string; status: number | null; body: unknown; redacted: string[] | null }[]>`
        select fingerprint, status, body, redacted from idempotency_keys where tenant_id = ${tenantId} and key = ${key}`;
      if (row && row.fingerprint !== fingerprint) {
        c.res = err(c, 409, 'idempotency_conflict', 'This Idempotency-Key was used by another key or with another method, path or body in the last 24 hours; use a new key');
        return;
      }
      if (!row || row.status === null) {
        c.res = err(c, 409, 'idempotency_in_progress', 'A request with this Idempotency-Key is still running; retry in a moment');
        return;
      }
      audit.replay = true;
      const body = row.redacted?.length && row.body && typeof row.body === 'object'
        ? { ...(row.body as Record<string, unknown>), redacted_on_replay: row.redacted } : row.body;
      const replay = body === null ? c.body(null, row.status as never) : c.json(body as never, row.status as never);
      replay.headers.set('Idempotent-Replayed', 'true');
      c.res = replay;
      return;
    }

    let stored = false;
    try {
      await next();
      const res = c.res;
      if (storable(res.status)) {
        const text = await res.clone().text();
        let parsed: unknown = null;
        try { parsed = text ? JSON.parse(text) : null; } catch { parsed = null; }
        const { body, replaced } = replaceFields(parsed, credentialsOf(c.req.method, c.req.path), null);
        await sql`
          update idempotency_keys set status = ${res.status}, body = ${body === null ? null : sql.json(body as never)},
            redacted = ${replaced.length ? replaced : null}
          where tenant_id = ${tenantId} and key = ${key} and claim = ${claim}`;
        stored = true;
      }
    } finally {
      // 5xx, a transient 4xx (or a crash here): forget the key, so a retry runs the request again.
      if (!stored) await sql`delete from idempotency_keys where tenant_id = ${tenantId} and key = ${key} and claim = ${claim} and status is null`;
    }
  }

  registerAudit(app, ctx);
}

/** 403 insufficient_scope when the caller's scope is below what the route needs (src/scopes.ts), else undefined. */
function checkScope(c: Context<Env>): Response | undefined {
  if (c.var.actor === 'oauth') {
    const route = routeOf(c.req.method, c.req.path);
    if (route && OAUTH_DENIED.has(route)) {
      return err(c, 403, 'oauth_not_allowed',
        `${route} cannot be called with an OAuth connection: what it creates would outlive the connection. Use an API key or the host app.`);
    }
  }
  const need = requiredScope(c.req.method, c.req.path);
  if (scopeAtLeast(c.var.scope, need)) return undefined;
  return err(c, 403, 'insufficient_scope',
    `This key has scope ${c.var.scope}; ${c.req.method.toUpperCase()} ${c.req.path} needs ${need}. Use a key with scope ${need}.`,
    { required: need, scope: c.var.scope });
}

/**
 * One audit_log row per /v1 write. Never the body: args_hash is the sha256 of the raw body (null when empty).
 * tool is what the client says (X-Webinarclose-Tool header), not verified; ip is the caller's address (host app: the
 * browser's request reaches /v1 in-process, so it is the server's own).
 */
async function writeAudit(sql: Sql, c: Context<Env>, raw: string, a: Audit, status: number, ip: string) {
  const tool = c.req.header('X-Webinarclose-Tool');
  try {
    await sql`
      insert into audit_log (tenant_id, actor, api_key_id, oauth_client_id, session_via, tool, method, path, args_hash, status, dry_run, idempotent_replay, ip)
      values (${c.var.tenantId}, ${c.var.actor}, ${c.var.keyId}, ${c.var.oauthClientId}, ${c.var.actor === 'session' ? 'host_app' : null},
              ${tool && TOOL.test(tool) ? tool : null}, ${c.req.method.toUpperCase()}, ${c.req.path.slice(0, 500)},
              ${raw ? sha256(raw) : null}, ${status}, ${a.dryRun}, ${a.replay}, ${ip === 'unknown' ? null : ip.slice(0, 100)})`;
  } catch (e) {
    console.error('audit log write failed', ...errorLog(e));
  }
}
