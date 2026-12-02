import type { Hono } from 'hono';
import { z } from 'zod';
import type { AgenticCtx } from './agentic.js';
import type { Sql } from './db.js';
import { errorLog, invalid, type Env } from './http.js';

/** GET /v1/audit query. Strict: unknown parameters are a 400. */
const auditQuery = z.object({
  cursor: z.string().regex(/^[1-9][0-9]{0,17}$/, 'cursor is the next_cursor of the previous page').optional(),
  key_id: z.uuid().optional(),
  tool: z.string().regex(/^[a-z_]{3,40}$/).optional(),
  since: z.iso.datetime({ offset: true }).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
}).strict();

type AuditRow = {
  id: string; created_at: Date; actor: 'key' | 'session' | 'oauth' | 'agent'; api_key_id: string | null; oauth_client_id: string | null;
  session_via: string | null; tool: string | null; method: string; path: string; args_hash: string | null; status: number;
  dry_run: boolean; idempotent_replay: boolean; ip: string | null; event: OAuthEvent | null;
};

export type OAuthEvent = 'oauth_grant' | 'oauth_token' | 'oauth_code_reuse' | 'oauth_refresh_reuse' | 'oauth_revoke';

/**
 * An audit_log row for an OAuth event outside /v1 (src/oauth.ts): consent given (oauth_grant, actor session), code
 * exchanged for a first token (oauth_token), a reused code or refresh token that revoked its grant, and a client's
 * own revocation (oauth_revoke). Routine refreshes are not logged. Never throws: a failed audit write is only logged.
 */
export async function auditOAuth(sql: Sql, e: {
  tenantId: string; event: OAuthEvent; actor: 'session' | 'oauth'; oauthClientId: string; keyId?: string | null;
  path: string; status: number; ip: string;
}) {
  try {
    await sql`
      insert into audit_log (tenant_id, actor, api_key_id, oauth_client_id, session_via, method, path, status, ip, event)
      values (${e.tenantId}, ${e.actor}, ${e.keyId ?? null}, ${e.oauthClientId}, ${e.actor === 'session' ? 'host_app' : null},
              'POST', ${e.path}, ${e.status}, ${e.ip === 'unknown' ? null : e.ip.slice(0, 100)}, ${e.event})`;
  } catch (err) {
    console.error('audit log write failed', ...errorLog(err));
  }
}

/** The audit log of the calling tenant, newest first: one row per /v1 write (src/safety.ts) and per OAuth event (auditOAuth). */
export function registerAudit(app: Hono<Env>, { sql }: AgenticCtx): void {
  app.get('/v1/audit', async (c) => {
    const parsed = auditQuery.safeParse(c.req.query());
    if (!parsed.success) return invalid(c, parsed.error);
    const q = parsed.data;
    const rows = await sql<AuditRow[]>`
      select id::text, created_at, actor, api_key_id, oauth_client_id, session_via, tool, method, path, args_hash, status,
             dry_run, idempotent_replay, ip, event
      from audit_log
      where tenant_id = ${c.var.tenantId}
        ${q.cursor ? sql`and id < ${q.cursor}::bigint` : sql``}
        ${q.key_id ? sql`and api_key_id = ${q.key_id}` : sql``}
        ${q.tool ? sql`and tool = ${q.tool}` : sql``}
        ${q.since ? sql`and created_at >= ${q.since}::timestamptz` : sql``}
      order by audit_log.id desc -- the table column, not the text id above
      limit ${q.limit + 1}`;
    const page = rows.slice(0, q.limit);
    return c.json({
      data: page.map(({ api_key_id, ...r }) => ({ ...r, key_id: api_key_id })),
      next_cursor: rows.length > q.limit ? page[page.length - 1]!.id : null,
    });
  });
}
