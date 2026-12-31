import type { Hono } from 'hono';
import { stream } from 'hono/streaming';
import type { TransactionSql } from 'postgres';
import { z } from 'zod';
import type { Sql } from './db.js';
import { err, errorLog, parseBody, type Env } from './http.js';
import { UUID, type Config } from './app.js';
import { scrubSet } from './retention.js';
import type { Storage } from './storage.js';
import { webinarPrefix } from './transcode.js';

export type GdprDeps = { now?: () => Date; exportBatch?: number; storage?: Pick<Storage, 'deletePrefix'> };

const ERASE_AFTER_MS = 30 * 86_400_000; // the retention worker erases a tenant 30 days after the request
const eraseBody = z.object({ email: z.email().max(320).transform((e) => e.toLowerCase()) }).strict();
const deleteTenantBody = z.object({ confirm: z.literal('DELETE') }).strict();

const ZERO_UUID = '00000000-0000-0000-0000-000000000000';
// Registration columns in both exports. Never join_token or unsub_token: they are capabilities (join the room,
// unsubscribe) that would let whoever holds the export act as the registrant.
const REG_COLS = ['id', 'tenant_id', 'webinar_id', 'email', 'name', 'notify', 'source', 'answers', 'utm', 'referrer', 'ref',
  'ref_code', 'consent_at', 'unsubscribed_at', 'created_at'];
// Tables in the tenant export, in output order. key: keyset start (uuid or bigint id). cols: never select secrets
// (api_keys.key_hash, registration tokens); tenants.stripe_checkout_hash and key_claims (sealed key) are left out entirely.
// Tables in the tenant export, in output order. key: keyset columns (default id), start: their first value (uuid or
// bigint id). cols: never select secrets (api_keys.key_hash, registration tokens, webhooks.secret, OAuth hashes);
// tenants.stripe_checkout_hash, key_claims (sealed key), oauth_codes (10 minute codes, hash only) and
// oauth_refresh_tokens (keyed by the token hash) are left out entirely. where: replaces `tenant_id = t` for tables
// without a tenant_id column.
type ExportTable = { name: string; start: string[]; key?: string[]; cols?: string[]; where?: (sql: Sql, t: string) => ReturnType<Sql> };
const EXPORT_TABLES: ExportTable[] = [
  { name: 'api_keys', start: [ZERO_UUID], cols: ['id', 'mode', 'key_hint', 'label', 'scope', 'expires_at', 'oauth_client_id', 'created_at', 'last_used_at', 'revoked_at'] },
  { name: 'webinars', start: [ZERO_UUID] },
  { name: 'presenter_links', start: [ZERO_UUID], cols: ['id', 'tenant_id', 'webinar_id', 'name', 'created_at', 'revoked_at'] },
  { name: 'registrations', start: [ZERO_UUID], cols: REG_COLS },
  { name: 'attendance', start: [ZERO_UUID] },
  { name: 'funnel_events', start: ['0'] },
  // Never mail_outbox.secret: a raw login link of the host app.
  { name: 'mail_outbox', start: [ZERO_UUID], cols: ['id', 'tenant_id', 'registration_id', 'kind', 'status', 'to_email', 'lang', 'send_at',
    'next_attempt_at', 'attempts', 'last_error', 'provider_id', 'sent_at', 'meta', 'created_at'] },
  { name: 'events', start: ['0'] },
  // Recording metadata (object keys, sizes, status). The video files themselves stay in the bucket; the replay page plays them.
  { name: 'recordings', start: [ZERO_UUID] },
  // This tenant's own suppressions only (spam complaints about its mails); `tenant_id = t` leaves out the global rows.
  { name: 'mail_suppressions', start: [ZERO_UUID], cols: ['id', 'tenant_id', 'email', 'reason', 'created_at'] },
  { name: 'live_events', start: ['0'] },
  { name: 'polls', start: [ZERO_UUID] },
  { name: 'poll_answers', start: [ZERO_UUID, ZERO_UUID], key: ['poll_id', 'registration_id'] },
  { name: 'followup_drafts', start: [ZERO_UUID] },
  { name: 'webhooks', start: [ZERO_UUID], cols: ['id', 'tenant_id', 'url', 'events', 'description', 'active', 'consecutive_failures', 'disabled_at', 'created_at'] },
  { name: 'webhook_deliveries', start: ['0'] },
  { name: 'audit_log', start: ['0'] },
  // Idempotency keys without the stored response (it can hold a registrant and a join token); kept 24 h anyway.
  { name: 'idempotency_keys', start: [''], key: ['key'], cols: ['tenant_id', 'key', 'fingerprint', 'status', 'created_at'] },
  // Apps this account connected over OAuth (src/oauth.ts); global rows, so selected through the account's grants.
  { name: 'oauth_clients', start: [ZERO_UUID], cols: ['id', 'client_id', 'name', 'client_uri', 'redirect_uris', 'token_endpoint_auth_method', 'created_at', 'last_used_at'],
    where: (sql, t) => sql`(exists (select 1 from oauth_refresh_tokens r where r.client_id = oauth_clients.id and r.tenant_id = ${t})
      or exists (select 1 from api_keys k where k.oauth_client_id = oauth_clients.id and k.tenant_id = ${t}))` },
];
const TENANT_COLS = ['id', 'name', 'created_at', 'plan', 'billing_status', 'billing_email', 'paid_at', 'refunded_at',
  'stripe_customer_id', 'stripe_subscription_id', 'publishable_key', 'allowed_origins', 'deletion_requested_at',
  'hide_badge', 'past_due_since', 'mail_from_name', 'mail_reply_to', 'mail_footer', 'mail_schedule', 'page_defaults'];

/** The GDPR erasures, which pass the billing gate (src/app.ts): personal data can be deleted whatever the billing state. */
export const gdprWrite = (method: string, path: string): boolean =>
  (method === 'DELETE' && /^\/v1\/(registrations|webinars)\/[0-9a-f-]{36}$/i.test(path))
  || (method === 'DELETE' && /^\/v1\/webinars\/[0-9a-f-]{36}\/recordings\/[0-9a-f-]{36}$/i.test(path))
  || (method === 'POST' && path === '/v1/contacts/erase')
  || (method === 'DELETE' && path === '/v1/tenant');

/** LiveKit identity of a registration's viewer; webhook payloads carry it in participant.identity. */
const viewerIds = (ids: string[]) => ids.map((i) => `viewer:${i}`);

/**
 * The person's agentic data, before their registrations are deleted. live_events (chat, poll answers, CTA clicks),
 * poll_answers, followup_drafts and webhook_deliveries (through live_events, or their own registration_id for attendee.summary) go with the registration (on delete
 * cascade); counted here. Two copies are not tied to the registration and are removed here: a pinned chat message
 * of theirs (text and name in webinars.live_state) and stored Idempotency-Key responses that hold their email or
 * registration id as a JSON value (a register_attendee replay holds the join token).
 */
async function eraseAgentData(tx: TransactionSql, t: string, ids: string[], emails: string[]) {
  const [n] = await tx<{ live_events: number; poll_answers: number; followup_drafts: number; webhook_deliveries: number }[]>`select
    (select count(*)::int from live_events where tenant_id = ${t} and registration_id = any(${ids}::uuid[])) as live_events,
    (select count(*)::int from poll_answers where tenant_id = ${t} and registration_id = any(${ids}::uuid[])) as poll_answers,
    (select count(*)::int from followup_drafts where tenant_id = ${t} and registration_id = any(${ids}::uuid[])) as followup_drafts,
    (select count(*)::int from webhook_deliveries d join live_events e on e.id = d.event_id
      where d.tenant_id = ${t} and (e.registration_id = any(${ids}::uuid[]) or d.registration_id = any(${ids}::uuid[]))) as webhook_deliveries`;
  await tx`update webinars set live_state = live_state || '{"pinned":null}'::jsonb
    where tenant_id = ${t} and live_state->'pinned'->>'event_id' in (
      select id::text from live_events where tenant_id = ${t} and registration_id = any(${ids}::uuid[]) and type = 'chat.message')`;
  // Structured match: any JSON string value anywhere in the body that equals an id or email exactly (decoded, so
  // escapes in the stored JSON do not hide a match, and a longer string that merely contains it is no match).
  const needles = [...ids, ...emails];
  await tx`delete from idempotency_keys where tenant_id = ${t} and body is not null
    and exists (select 1 from unnest(${needles}::text[]) as n(s)
                where jsonb_path_exists(body, '$.** ? (@ == $s)', jsonb_build_object('s', n.s)))`;
  return n!;
}

/**
 * GDPR routes under the /v1 auth. The tenant is the controller, Webinarclose the processor: these let the
 * tenant erase a person (registration or contact), export one person or everything, delete a webinar,
 * and ask for its own account to be erased (30 days later, by the retention worker).
 */
export function registerGdpr(app: Hono<Env>, sql: Sql, _cfg: Config, deps: GdprDeps): void {
  const now = () => deps.now?.() ?? new Date();
  const exporting = new Set<string>(); // tenants with a tenant export running in this process

  app.delete('/v1/registrations/:id', async (c) => {
    const id = c.req.param('id'), t = c.var.tenantId;
    if (!UUID.test(id)) return err(c, 404, 'not_found', 'Registration not found');
    // Events are tied to the webinar only, so the viewer's identity in their payloads is scrubbed here;
    // attendance, mail_outbox and funnel_events go with the registration (on delete cascade), agent data: eraseAgentData.
    const deleted = await sql.begin(async (tx) => {
      const [r] = await tx<{ email: string }[]>`select email from registrations where id = ${id} and tenant_id = ${t} for update`;
      if (!r) return false;
      await eraseAgentData(tx, t, [id], [r.email]);
      await tx`update events set ${scrubSet(sql)} where tenant_id = ${t} and payload->'participant'->>'identity' = ${`viewer:${id}`}`;
      await tx`delete from registrations where id = ${id} and tenant_id = ${t}`;
      return true;
    });
    return deleted ? c.json({ id, deleted: true }) : err(c, 404, 'not_found', 'Registration not found');
  });

  app.delete('/v1/webinars/:id', async (c) => {
    const id = c.req.param('id'), t = c.var.tenantId;
    if (!UUID.test(id)) return err(c, 404, 'not_found', 'Webinar not found');
    // Cascades registrations (and their attendance, mails, funnel events), events, funnel events and recordings.
    // Recording files go first: if the bucket fails, nothing is deleted and the call can be retried.
    const [w0] = await sql<{ status: string }[]>`select status from webinars where id = ${id} and tenant_id = ${t}`;
    if (!w0) return err(c, 404, 'not_found', 'Webinar not found');
    if (w0.status === 'live') return err(c, 409, 'webinar_live', 'Webinar is live; end it first');
    // A transcoder holding the lease would upload under the prefix after it was cleared (src/replays.ts isLeased).
    const [busy] = await sql`select 1 from recordings where webinar_id = ${id} and tenant_id = ${t} and status = 'processing'
                             and next_attempt_at > ${(deps.now ?? (() => new Date()))()} limit 1`;
    if (busy) return err(c, 409, 'processing', 'A recording of this webinar is being processed; try again in a few minutes');
    if (deps.storage) {
      try { await deps.storage.deletePrefix(webinarPrefix(t, id)); } catch (e) {
        console.error('webinar delete: recording files not deleted', ...errorLog(e));
        return err(c, 502, 'storage_error', 'Recording files could not be deleted; nothing was deleted, try again');
      }
    }
    const [d] = await sql`delete from webinars where id = ${id} and tenant_id = ${t} and status <> 'live' returning id`;
    if (d) return c.json({ id, deleted: true });
    const [w] = await sql`select status from webinars where id = ${id} and tenant_id = ${t}`;
    return w ? err(c, 409, 'webinar_live', 'Webinar is live; end it first') : err(c, 404, 'not_found', 'Webinar not found');
  });

  // Keeps a tenant-scoped complaint suppression (mail_suppressions) on purpose: legitimate interest, never mail someone who complained.
  app.post('/v1/contacts/erase', async (c) => {
    const body = await parseBody(c, eraseBody);
    if (!body.ok) return body.res;
    const email = body.data.email, t = c.var.tenantId;
    const counts = await sql.begin(async (tx) => {
      const regs = await tx<{ id: string }[]>`select id from registrations where tenant_id = ${t} and email = ${email} for update`;
      const ids = regs.map((r) => r.id);
      if (!ids.length) {
        return { registrations: 0, attendance: 0, funnel_events: 0, mail_outbox: 0, events_scrubbed: 0, live_events: 0, poll_answers: 0, followup_drafts: 0, webhook_deliveries: 0 };
      }
      const [n] = await tx<{ attendance: number; funnel_events: number; mail_outbox: number }[]>`select
        (select count(*)::int from attendance where tenant_id = ${t} and registration_id = any(${ids}::uuid[])) as attendance,
        (select count(*)::int from funnel_events where tenant_id = ${t} and registration_id = any(${ids}::uuid[])) as funnel_events,
        (select count(*)::int from mail_outbox where tenant_id = ${t} and registration_id = any(${ids}::uuid[])) as mail_outbox`;
      const agent = await eraseAgentData(tx, t, ids, [email]);
      const scrubbed = await tx`update events set ${scrubSet(sql)}
        where tenant_id = ${t} and payload->'participant'->>'identity' = any(${viewerIds(ids)}::text[])`;
      await tx`delete from registrations where tenant_id = ${t} and id = any(${ids}::uuid[])`;
      return { registrations: ids.length, ...n!, events_scrubbed: scrubbed.count, ...agent };
    });
    return c.json({ email, ...counts });
  });

  app.get('/v1/registrations/:id/export', async (c) => {
    const id = c.req.param('id'), t = c.var.tenantId;
    const [registration] = UUID.test(id) ? await sql`select ${sql(REG_COLS)} from registrations where id = ${id} and tenant_id = ${t}` : [];
    if (!registration) return err(c, 404, 'not_found', 'Registration not found');
    const [webinar, attendance, funnel, mails, events, live, polls, followup] = await Promise.all([
      sql`select id, title, slug, starts_at from webinars where id = ${registration.webinar_id} and tenant_id = ${t}`,
      sql`select * from attendance where registration_id = ${id} and tenant_id = ${t} order by joined_at, id`,
      sql`select id, type, data, created_at from funnel_events where registration_id = ${id} and tenant_id = ${t} order by created_at, id`,
      sql`select kind, status, send_at, sent_at, attempts from mail_outbox where registration_id = ${id} and tenant_id = ${t} order by send_at, kind`,
      sql`select id, webinar_id, type, payload, created_at from events
          where tenant_id = ${t} and payload->'participant'->>'identity' = ${`viewer:${id}`} order by id`,
      sql`select id, type, actor, data, created_at from live_events where registration_id = ${id} and tenant_id = ${t} order by id`,
      sql`select a.poll_id, p.question, p.options, a.choices, a.created_at from poll_answers a join polls p on p.id = a.poll_id
          where a.registration_id = ${id} and a.tenant_id = ${t} order by a.created_at`,
      sql`select id, subject, body, status, skip_reason, created_at, updated_at from followup_drafts where registration_id = ${id} and tenant_id = ${t}`,
    ]);
    c.header('Cache-Control', 'no-store');
    return c.json({ registration, webinar: webinar[0] ?? null, attendance, funnel_events: funnel, mail_outbox: mails, events,
      live_events: live, poll_answers: polls, followup: followup[0] ?? null });
  });

  // Always streamed, one code path. Keyset pages (short independent queries) instead of a server-side cursor:
  // a cursor pins a pool connection for the whole client-paced download (and deadlocks the single-connection
  // test database). Trade-off: no cross-table snapshot, rows written during the export may be missing or extra.
  // `"complete":true` is written last, so a client can tell a full file from a stream that ended early.
  app.get('/v1/tenant/export', async (c) => {
    const t = c.var.tenantId, batch = deps.exportBatch ?? 1000;
    // One at a time per tenant (per process): a second parallel download only doubles the load.
    if (exporting.has(t)) return err(c, 429, 'export_in_progress', 'An export of this account is already running; try again when it has finished');
    exporting.add(t);
    c.header('Content-Type', 'application/json; charset=utf-8');
    c.header('Cache-Control', 'no-store');
    c.header('Content-Disposition', `attachment; filename="webinarclose-export-${t}.json"`);
    return stream(c, async (s) => {
      try {
        const [tenant] = await sql`select ${sql(TENANT_COLS)} from tenants where id = ${t}`;
        await s.write(`{"format":"webinarclose-export-v1","exported_at":${JSON.stringify(now())},"tenant":${JSON.stringify(tenant ?? null)}`);
        for (const table of EXPORT_TABLES) {
          await s.write(`,"${table.name}":[`);
          const key = table.key ?? ['id'];
          let last = table.start, first = true;
          for (;;) {
            if (s.aborted) return; // client went away: stop paging
            // Row comparison (a, b) > (x, y): keyset over a composite key too. The key columns are always selected.
            const cols = table.cols ? [...new Set([...key, ...table.cols])] : undefined;
            const rows = await sql`select ${cols ? sql(cols) : sql`*`} from ${sql(table.name)}
              where ${table.where ? table.where(sql, t) : sql`tenant_id = ${t}`}
                and (${sql(key)}) > (${last.slice(1).reduce((acc, v) => sql`${acc}, ${v}`, sql`${last[0]!}`)}) order by ${sql(key)} limit ${batch}`;
            if (rows.length) {
              await s.write((first ? '' : ',') + rows.map((r) => JSON.stringify(r)).join(','));
              first = false;
              const end = rows[rows.length - 1]!;
              last = key.map((k) => String(end[k]));
            }
            if (rows.length < batch) break;
          }
          await s.write(']');
        }
        await s.write(',"complete":true}');
      } finally {
        exporting.delete(t);
      }
    }, async (e, s) => {
      // The status is already sent; the client gets truncated (invalid) JSON without "complete".
      console.error('tenant export failed', ...errorLog(e));
      s.abort();
    });
  });

  app.delete('/v1/tenant', async (c) => {
    // Test keys are handed to staging setups and scripts; only a live key may end the account.
    if (c.var.keyMode !== 'live') return err(c, 403, 'live_key_required', 'Deleting the account needs a live API key (wc_live_...)');
    const body = await parseBody(c, deleteTenantBody);
    if (!body.ok) return body.res;
    const t = c.var.tenantId;
    const res = await sql.begin(async (tx) => {
      const [cur] = await tx<{ deletion_requested_at: Date | null }[]>`select deletion_requested_at from tenants where id = ${t} for update`;
      if (!cur!.deletion_requested_at) {
        const [live] = await tx`select id from webinars where tenant_id = ${t} and status = 'live' limit 1`;
        if (live) return 'live' as const;
      }
      const [row] = await tx<{ deletion_requested_at: Date }[]>`
        update tenants set deletion_requested_at = coalesce(deletion_requested_at, ${now()}) where id = ${t} returning deletion_requested_at`;
      await tx`update mail_outbox set status = 'skipped', last_error = 'tenant_deleted', secret = null where tenant_id = ${t} and status = 'pending'`;
      await tx`update app_sessions set revoked_at = ${now()} where tenant_id = ${t} and revoked_at is null`; // host app logins end too
      return row!.deletion_requested_at;
    });
    if (res === 'live') return err(c, 409, 'webinar_live', 'A webinar is live; end it before deleting the account');
    return c.json({
      tenant_id: t,
      deletion_requested_at: res.toISOString(),
      erase_after: new Date(res.getTime() + ERASE_AFTER_MS).toISOString(),
      message: 'All data of this account is erased after erase_after. Until then only GET /v1/tenant/export works. This does not cancel a paid subscription: cancel it separately.',
    }, 202);
  });
}
