import type { Sql } from './db.js';
import { errorLog } from './http.js';
import type { Storage } from './storage.js';
import { recordingPrefix, tenantPrefix } from './transcode.js';
import { RECORDING_NOTICE_DAYS } from './plans.js';

/**
 * participant keys in a LiveKit webhook payload that identify a viewer: name, `viewer:{registration_id}`, metadata,
 * attributes, the participant sid (links to attendance.participant_sid) and tracks (carry the participant's track names).
 */
export const PII_KEYS = ['name', 'identity', 'metadata', 'attributes', 'sid', 'tracks'];
// jsonb - text[] removes keys; only touches rows that still have one of them (idempotent). The typeof guard keeps a
// payload whose participant is not an object (never sent by LiveKit, but `-` on a scalar would fail the whole batch) out.
export const scrubSet = (sql: Sql) => sql`payload = jsonb_set(payload, '{participant}', (payload->'participant') - ${PII_KEYS}::text[])`;
export const hasPii = (sql: Sql) => sql`jsonb_typeof(payload->'participant') = 'object' and payload->'participant' ?| ${PII_KEYS}::text[]`;

export type PurgeResult = { events_deleted: number; payloads_scrubbed: number; tenants_erased: number; agent: Record<AgentRule, number> };

const DAY = 86_400_000;
export const EVENTS_DAYS = 90, SCRUB_DAYS = 7, TENANT_GRACE_DAYS = 30;
// Agentic tables (migrations 013-017). Keys are the names in PurgeResult.agent.
export const AGENT_RETENTION = {
  live_events: 90 * DAY, // chat, joins, CTA clicks, polls; the call list of an older webinar loses these signals
  live_state_pinned: 90 * DAY, // a pinned chat copy (text, name) in webinars.live_state goes once its event is purged
  polls: 90 * DAY, // with their answers (cascade)
  poll_answers: 90 * DAY, // per person
  followup_drafts: 90 * DAY, // personal mail bodies, 90 d after their last change (never while queued)
  audit_log: 365 * DAY,
  idempotency_keys: DAY, // a replay is only promised within 24 h
  webhook_deliveries: 30 * DAY,
  oauth_codes: 0, // 10 minute codes, gone once expired
  oauth_refresh_tokens: 0, // only whole dead families: a used token must stay to detect its reuse while the grant lives
  oauth_keys: DAY, // OAuth access tokens (1 h keys, revoked on every refresh), a day after they expired
  oauth_clients: 30 * DAY, // registered clients unused for 30 days that hold no live grant
  agent_runs: 90 * DAY, // dashboard agent runs with their steps (tool output can hold registrant names and answers)
  agent_proposals: 90 * DAY, // decided proposals; pending ones stay until the host decides
} as const;
type AgentRule = keyof typeof AGENT_RETENTION;

/** One delete per rule, `cut` = now minus the rule's age. Batched rules return the statement for one batch. */
const agentRules = (sql: Sql, now: Date, batch: number): Record<AgentRule, (cut: Date) => ReturnType<Sql>> => ({
  live_events: (cut) => sql`delete from live_events where id in (select id from live_events where created_at < ${cut} limit ${batch})`,
  // Runs after live_events: clears the copy whose event is gone (the age is the event's).
  live_state_pinned: () => sql`update webinars set live_state = live_state || '{"pinned":null}'::jsonb where id in (
    select w.id from webinars w where jsonb_typeof(w.live_state->'pinned') = 'object'
      and not exists (select 1 from live_events e where e.id = (w.live_state->'pinned'->>'event_id')::bigint) limit ${batch})`,
  polls: (cut) => sql`delete from polls where id in (select id from polls where created_at < ${cut} limit ${batch})`,
  poll_answers: (cut) => sql`delete from poll_answers where (poll_id, registration_id) in (
    select poll_id, registration_id from poll_answers where created_at < ${cut} limit ${batch})`,
  followup_drafts: (cut) => sql`delete from followup_drafts where id in (
    select id from followup_drafts where updated_at < ${cut} and status <> 'queued' limit ${batch})`,
  audit_log: (cut) => sql`delete from audit_log where id in (select id from audit_log where created_at < ${cut} limit ${batch})`,
  idempotency_keys: (cut) => sql`delete from idempotency_keys where (tenant_id, key) in (
    select tenant_id, key from idempotency_keys where created_at < ${cut} limit ${batch})`,
  webhook_deliveries: (cut) => sql`delete from webhook_deliveries where id in (select id from webhook_deliveries where created_at < ${cut} limit ${batch})`,
  oauth_codes: (cut) => sql`delete from oauth_codes where code_hash in (select code_hash from oauth_codes where expires_at < ${cut} limit ${batch})`,
  oauth_refresh_tokens: (cut) => sql`delete from oauth_refresh_tokens where token_hash in (
    select token_hash from oauth_refresh_tokens t where not exists (
      select 1 from oauth_refresh_tokens l where l.family = t.family and l.revoked_at is null and l.expires_at >= ${cut}) limit ${batch})`,
  agent_runs: (cut) => sql`delete from agent_runs where id in (select id from agent_runs where created_at < ${cut} and status <> 'running' limit ${batch})`,
  agent_proposals: (cut) => sql`delete from agent_proposals where id in (
    select id from agent_proposals where decided_at < ${cut} and status not in ('pending', 'executing') limit ${batch})`,
  oauth_keys: (cut) => sql`delete from api_keys where id in (
    select id from api_keys where oauth_client_id is not null and expires_at < ${cut} limit ${batch})`,
  oauth_clients: (cut) => sql`delete from oauth_clients c where coalesce(c.last_used_at, c.created_at) < ${cut}
    and not exists (select 1 from oauth_refresh_tokens r where r.client_id = c.id and r.revoked_at is null and r.expires_at > ${now})
    and not exists (select 1 from api_keys k where k.oauth_client_id = c.id and k.revoked_at is null and coalesce(k.expires_at > ${now}, true))`,
});

/**
 * Retention pass: events 90 d, payload identities 7 d, tenants 30 d after a deletion request, and the agentic tables
 * (AGENT_RETENTION: live events 90 d with the pinned chat copy that points at them, polls and poll answers 90 d,
 * follow-up drafts 90 d after their last change, audit log 365 d, idempotency keys 24 h, webhook deliveries 30 d,
 * expired OAuth codes, refresh token families, access keys and unused OAuth clients).
 * Every cutoff comes from `now`, so tests pass a fake Date. Idempotent and safe to run in several
 * processes at once: each statement only touches rows that still match. Events go in batches so a
 * large backlog never holds one long lock.
 */
export async function purge(sql: Sql, now: Date, batch = 5000, storage?: Pick<Storage, 'deletePrefix'>): Promise<PurgeResult> {
  const before = (days: number) => new Date(now.getTime() - days * DAY);
  const oldEvents = before(EVENTS_DAYS), oldPayloads = before(SCRUB_DAYS), oldRequests = before(TENANT_GRACE_DAYS);
  const r: PurgeResult = { events_deleted: 0, payloads_scrubbed: 0, tenants_erased: 0, agent: Object.fromEntries(Object.keys(AGENT_RETENTION).map((k) => [k, 0])) as Record<AgentRule, number> };
  // Each phase on its own: a failure in one (logged) never skips the others.
  try {
    let n: number;
    do {
      n = (await sql`delete from events where id in (select id from events where created_at < ${oldEvents} limit ${batch})`).count;
      r.events_deleted += n;
    } while (n === batch);
  } catch (e) { console.error('retention: event delete failed', ...errorLog(e)); }
  try {
    let n: number;
    do {
      n = (await sql`update events set ${scrubSet(sql)}
                     where id in (select id from events where created_at < ${oldPayloads} and ${hasPii(sql)} limit ${batch})`).count;
      r.payloads_scrubbed += n;
    } while (n === batch);
  } catch (e) { console.error('retention: payload scrub failed', ...errorLog(e)); }
  // One tenant per statement: a big tenant's cascade is its own short transaction, and one failing tenant
  // does not block the others. on delete cascade removes api_keys, key_claims, webinars, registrations,
  // attendance, events, mail_outbox, funnel_events, recordings. The cutoff is checked again in case support undid the request.
  // Recording files (everything under t/{tenant}/ in the bucket) go first; when that fails the tenant row stays and the next pass retries.
  try {
    const due = await sql<{ id: string }[]>`select id from tenants where deletion_requested_at < ${oldRequests} order by id`;
    for (const { id } of due) {
      try {
        if (storage) await storage.deletePrefix(tenantPrefix(id));
        else if ((await sql`select 1 from recordings where tenant_id = ${id} limit 1`).length) {
          console.warn('retention: tenant has recordings but no storage is configured; their files (if any) are not deleted');
        }
        r.tenants_erased += (await sql`delete from tenants where id = ${id} and deletion_requested_at < ${oldRequests}`).count;
      } catch (e) { console.error('retention: tenant erase failed', ...errorLog(e)); }
    }
  } catch (e) { console.error('retention: tenant lookup failed', ...errorLog(e)); }
  // Agentic tables, same rules: each on its own, batched, idempotent. Order matters a little: keys before clients,
  // so a client whose last key just expired can go in the same pass.
  const rules = agentRules(sql, now, batch);
  for (const [name, age] of Object.entries(AGENT_RETENTION) as [AgentRule, number][]) {
    try {
      let n: number;
      do {
        n = (await rules[name](new Date(now.getTime() - age))).count;
        r.agent[name] += n;
      } while (n >= batch && name !== 'oauth_clients');
    } catch (e) { console.error(`retention: ${name} delete failed`, ...errorLog(e)); }
  }
  if (r.tenants_erased) console.log(`retention: erased ${r.tenants_erased} tenant(s) 30 days after their deletion request`);
  return r;
}

export const FIRST_PURGE_MS = 30_000; // first pass soon after start, so a restart loop never postpones retention

/** Worker loop inside the API process, same shape as startOutbox. Ticks never overlap within one process. */
export function startRetention(sql: Sql, o: { now?: () => Date; storage?: Pick<Storage, 'deletePrefix'> } = {}, everyMs = 60 * 60_000): () => void {
  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try { await purge(sql, o.now?.() ?? new Date(), undefined, o.storage); } catch (e) { console.error('retention purge failed', ...errorLog(e)); } finally { busy = false; }
  };
  const first = setTimeout(tick, FIRST_PURGE_MS);
  const timer = setInterval(tick, everyMs);
  first.unref();
  timer.unref();
  return () => { clearTimeout(first); clearInterval(timer); };
}

// ---------- recording retention (expires_at per recording, src/plans.ts) ----------

export type RecordingPurgeMode = 'on' | 'dry-run' | 'off';
/**
 * WC_RECORDING_PURGE: on (default), dry-run (log and audit what would go, delete nothing) or off (delete nothing, the
 * 7-day warning mails still go out). Anything else is a dry run.
 */
export const recordingPurgeMode = (v: string | undefined): RecordingPurgeMode => {
  const m = (v ?? '').trim().toLowerCase();
  if (m === '' || m === 'on') return 'on';
  if (m === 'off' || m === 'dry-run') return m;
  console.warn(`WC_RECORDING_PURGE="${v}" is not on, dry-run or off: running as dry-run`);
  return 'dry-run';
};

export type RecordingPurgeResult = { purged: number; dry_run: number; failed: number; warned: number };
type Expired = { id: string; tenant_id: string; webinar_id: string; expires_at: Date; cursor: string; bytes: string };

/**
 * Daily recording pass. Each expired recording (expires_at <= now; never one that is still starting or recording, nor
 * one a transcoder holds a lease on): first claim it (status 'purging': readyRecording, the media routes and the plan
 * recompute ignore it, so an upgrade meanwhile cannot leave a ready row without files), then delete exactly its own
 * prefix in the bucket, then in one transaction delete the row, set the webinar's replay_expired_at tombstone (the
 * replay page then says "no longer available") and write a `recording_purged` event. A bucket failure keeps the
 * claimed row, so the next pass retries. dryRun deletes nothing and writes the event with dry_run true; warnOnly
 * (WC_RECORDING_PURGE=off) skips the deletion but still sends the warnings, as expiry is enforced either way.
 * Then the 7-day warning: one recording_expiry account mail per recording (billing_email, the webinar's language),
 * queued once (expiry_warned_at plus the unique outbox index). Not for tenants without billing_email or marked for deletion.
 * Both halves page on (expires_at, id), so a backlog larger than one batch is still worked through in one pass.
 */
export async function purgeRecordings(sql: Sql, now: Date, o: { storage: Pick<Storage, 'deletePrefix'>; dryRun?: boolean; warnOnly?: boolean; batch?: number }): Promise<RecordingPurgeResult> {
  const batch = o.batch ?? 500;
  const r: RecordingPurgeResult = { purged: 0, dry_run: 0, failed: 0, warned: 0 };
  // A transcoder that holds the lease uploads under the prefix after we deleted it: leave the row to the next pass.
  const purgeable = sql`expires_at <= ${now} and status not in ('starting', 'recording')
    and not (status = 'processing' and next_attempt_at is not null and next_attempt_at > ${now})`;
  if (!o.warnOnly) try {
    let after: { at: string; id: string } | undefined;
    for (;;) {
      const due = await sql<Expired[]>`
        select id, tenant_id, webinar_id, expires_at, expires_at::text as cursor,
               (coalesce(master_bytes, 0) + coalesce(case when original_deleted_at is null and original_key is not null then size_bytes end, 0)
                + coalesce((select sum((x->>'bytes')::bigint) from jsonb_array_elements(renditions) x where jsonb_typeof(renditions) = 'array'), 0))::text as bytes
        from recordings where ${purgeable} ${after ? sql`and (expires_at, id) > (${after.at}::timestamptz, ${after.id}::uuid)` : sql``}
        order by expires_at, id limit ${batch}`;
      for (const rec of due) {
        const payload = { recording_id: rec.id, webinar_id: rec.webinar_id, expires_at: rec.expires_at, bytes: Number(rec.bytes), dry_run: !!o.dryRun };
        try {
          if (o.dryRun) {
            await sql`insert into events (tenant_id, type, payload) values (${rec.tenant_id}, 'recording_purged', ${sql.json(payload as never)})`;
            r.dry_run++;
            continue;
          }
          // Claim first: support or a plan change that moved the expiry meanwhile makes this match 0 rows.
          const claimed = await sql`update recordings set status = 'purging' where id = ${rec.id} and tenant_id = ${rec.tenant_id} and ${purgeable}`;
          if (!claimed.count) continue;
          await o.storage.deletePrefix(recordingPrefix(rec));
          await sql.begin(async (tx) => {
            const gone = await tx`delete from recordings where id = ${rec.id} and tenant_id = ${rec.tenant_id} and status = 'purging'`;
            if (!gone.count) return; // deleted by the tenant meanwhile
            await tx`update webinars set replay_expired_at = ${rec.expires_at} where id = ${rec.webinar_id} and tenant_id = ${rec.tenant_id}`;
            await tx`insert into events (tenant_id, type, payload) values (${rec.tenant_id}, 'recording_purged', ${tx.json(payload as never)})`;
            r.purged++;
          });
        } catch (e) {
          r.failed++;
          console.error(`recordings: purge of ${rec.id} failed, kept for the next pass`, ...errorLog(e));
        }
      }
      if (due.length < batch) break;
      after = { at: due[due.length - 1]!.cursor, id: due[due.length - 1]!.id };
    }
  } catch (e) { console.error('recordings: purge lookup failed', ...errorLog(e)); }
  try {
    const soon = new Date(now.getTime() + RECORDING_NOTICE_DAYS * DAY);
    let after: { at: string; id: string } | undefined;
    for (;;) {
      const due = await sql<{ id: string; tenant_id: string; billing_email: string; lang: string | null; cursor: string }[]>`
        select r.id, r.tenant_id, t.billing_email, w.page->>'language' as lang, r.expires_at::text as cursor
        from recordings r join tenants t on t.id = r.tenant_id join webinars w on w.id = r.webinar_id and w.tenant_id = r.tenant_id
        where r.status = 'ready' and r.expiry_warned_at is null and r.expires_at > ${now} and r.expires_at <= ${soon}
          and t.billing_email is not null and t.deletion_requested_at is null
          ${after ? sql`and (r.expires_at, r.id) > (${after.at}::timestamptz, ${after.id}::uuid)` : sql``}
        order by r.expires_at, r.id limit ${batch}`;
      for (const d of due) {
        try {
          await sql.begin(async (tx) => {
            // A changed expiry (plan change, cancel) clears expiry_warned_at: the earlier row is queued again for the new date.
            await tx`insert into mail_outbox (tenant_id, kind, to_email, lang, recording_id, send_at, next_attempt_at)
                     values (${d.tenant_id}, 'recording_expiry', ${d.billing_email.toLowerCase()}, ${d.lang === 'nl' ? 'nl' : 'en'}, ${d.id}, ${now}, ${now})
                     on conflict (recording_id, kind) where recording_id is not null do update
                       set status = 'pending', to_email = excluded.to_email, lang = excluded.lang, send_at = excluded.send_at,
                           next_attempt_at = excluded.next_attempt_at, attempts = 0, last_error = null
                       where mail_outbox.status <> 'pending'`;
            r.warned += (await tx`update recordings set expiry_warned_at = ${now} where id = ${d.id} and tenant_id = ${d.tenant_id} and expiry_warned_at is null`).count;
          });
        } catch (e) { console.error(`recordings: expiry warning for ${d.id} failed`, ...errorLog(e)); }
      }
      if (due.length < batch) break;
      after = { at: due[due.length - 1]!.cursor, id: due[due.length - 1]!.id };
    }
  } catch (e) { console.error('recordings: warning lookup failed', ...errorLog(e)); }
  console.log(`recordings: ${o.warnOnly ? 'purge off' : `purged ${r.purged} (dry-run: ${r.dry_run})`}, warned ${r.warned}${r.failed ? `, failed ${r.failed}` : ''}`);
  return r;
}

/**
 * Daily recording purge and expiry warnings inside the API process, same shape as startRetention. Wired only when storage
 * is configured. Mode off still runs the warning half: recordings go 410 at expires_at whether or not their files are deleted.
 */
export function startRecordingRetention(sql: Sql, o: { storage: Pick<Storage, 'deletePrefix'>; mode: RecordingPurgeMode; now?: () => Date }, everyMs = 24 * 60 * 60_000): () => void {
  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try { await purgeRecordings(sql, o.now?.() ?? new Date(), { storage: o.storage, dryRun: o.mode === 'dry-run', warnOnly: o.mode === 'off' }); }
    catch (e) { console.error('recording purge failed', ...errorLog(e)); } finally { busy = false; }
  };
  const first = setTimeout(tick, FIRST_PURGE_MS);
  const timer = setInterval(tick, everyMs);
  first.unref();
  timer.unref();
  return () => { clearTimeout(first); clearInterval(timer); };
}
