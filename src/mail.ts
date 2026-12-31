import { createHash } from 'node:crypto';
import type { Sql } from './db.js';
import { endsAt, esc, formatDay, googleCalendarUrl, ics, replayOpen, replaySettings, replayUntil, type Page, type WebinarRow } from './page.js';
import { isReplayKind, isTransactional, renderAccountMail, renderCheckoutRecoveryMail, renderFollowup, renderMail, type AccountMailKind, type MailKind } from './mail-templates.js';
import { billingOk, mailDailyCap, type Plan } from './plans.js';
import { errorLog } from './http.js';
import { DEFAULT_OFFSET, SCHEDULE_KINDS, dueOf, fromHeader, isScheduleKind, replyToHeader, scheduleOf, type ScheduleKind } from './mail-schedule.js';

export interface MailConfig { apiKey: string; from: string; apiUrl?: string; ratePerSec?: number }
export const RESEND_API_URL = 'https://api.resend.com';
export const DEFAULT_RATE_PER_SEC = 2; // Resend's per-team limit; raise RESEND_RATE_PER_SEC when your team has more
export const BATCH_MAX = 100; // Resend /emails/batch limit

export interface MailMessage {
  to: string; from: string; replyTo?: string; subject: string; html: string; text: string;
  headers?: Record<string, string>; attachments?: { filename: string; content: string }[]; idempotencyKey: string;
}
export type SendMail = ((m: MailMessage) => Promise<{ id: string }>) & {
  /** Up to BATCH_MAX messages without attachments in one request; ids in input order. */
  batch?: (ms: MailMessage[], idempotencyKey: string) => Promise<{ id: string }[]>;
};

/** A Resend error. retryAfterMs is set when the request may simply be retried later (429, or a concurrent idempotent request). */
export class MailError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly retryAfterMs?: number) {
    super(`resend ${status}: ${message}`);
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Resend HTTP API, paced at ratePerSec requests per second for the whole process. fetch is injectable so tests never reach the network. */
export const resendSender = (cfg: MailConfig, fetchImpl: typeof fetch = fetch): SendMail => {
  const gap = 1000 / (cfg.ratePerSec ?? DEFAULT_RATE_PER_SEC);
  let nextSlot = 0;
  const post = async (path: string, idempotencyKey: string, payload: unknown) => {
    const t = Date.now(), at = Math.max(t, nextSlot);
    nextSlot = at + gap;
    if (at > t) await sleep(at - t);
    const res = await fetchImpl(`${(cfg.apiUrl ?? RESEND_API_URL).replace(/\/$/, '')}${path}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cfg.apiKey}`, 'Content-Type': 'application/json', 'Idempotency-Key': idempotencyKey },
      body: JSON.stringify(payload),
    });
    const body = await res.json().catch(() => ({})) as { id?: string; data?: { id: string }[]; message?: string; name?: string };
    if (res.ok) return body;
    const code = body.name ?? '';
    const retryAfterMs = res.status === 429 && !/quota/.test(code)
      ? 1000 * Math.max(1, Number(res.headers.get('retry-after') ?? res.headers.get('ratelimit-reset')) || 1)
      : code === 'concurrent_idempotent_requests' ? 1000 : undefined;
    if (retryAfterMs) nextSlot = Math.max(nextSlot, Date.now() + retryAfterMs); // the whole process backs off
    throw new MailError(res.status, code, body.message ?? 'no id', retryAfterMs);
  };
  const payload = (m: MailMessage) => ({
    from: m.from, to: [m.to], reply_to: m.replyTo, subject: m.subject, html: m.html, text: m.text,
    headers: m.headers, attachments: m.attachments,
  });
  const send: SendMail = async (m) => {
    const b = await post('/emails', m.idempotencyKey, payload(m));
    if (!b.id) throw new MailError(200, '', 'no id');
    return { id: b.id };
  };
  send.batch = async (ms, key) => {
    const b = await post('/emails/batch', key, ms.map(payload));
    if (b.data?.length !== ms.length) throw new MailError(200, '', 'batch answer does not match the request');
    return b.data;
  };
  return send;
};

/** A mail received through Resend Receiving (GET /emails/receiving/{id}); only the fields we use. */
export interface ReceivedEmail {
  id: string; from: string; to: string[]; subject: string | null; text: string | null; html: string | null;
  created_at: string; headers?: Record<string, string>;
}
export type FetchReceived = (emailId: string) => Promise<ReceivedEmail>;

/** The email.received webhook carries metadata only: body and headers come from the Receiving API. */
export const resendReceiver = (cfg: Pick<MailConfig, 'apiKey' | 'apiUrl'>, fetchImpl: typeof fetch = fetch): FetchReceived => async (emailId) => {
  const res = await fetchImpl(`${(cfg.apiUrl ?? RESEND_API_URL).replace(/\/$/, '')}/emails/receiving/${encodeURIComponent(emailId)}`, {
    headers: { Authorization: `Bearer ${cfg.apiKey}` },
  });
  const body = await res.json().catch(() => ({})) as Partial<ReceivedEmail> & { message?: string; name?: string };
  if (!res.ok || typeof body.id !== 'string' || typeof body.from !== 'string') throw new MailError(res.status, body.name ?? '', body.message ?? 'no email');
  return { ...body, to: Array.isArray(body.to) ? body.to : [] } as ReceivedEmail;
};

// ---------- outbox ----------

const H = 3_600_000;
const FOLLOWUP_STALE_MS = 14 * 24 * H; // a follow-up more than 14 days after the webinar ended is not sent any more
const TEST_TTL_MS = H; // a test mail that could not go within an hour is dropped (the owner asked for it just now)
/** After this moment a pending mail is pointless and gets skipped (worker was down, or registered late). */
const staleAt = (kind: OutboxKind, w: WebinarRow & { ended_at?: Date | null }) =>
  kind === 'reminder_24h' || kind === 'reminder_1h' ? reminderStaleAt(kind, w)
      : kind === 'live' ? endsAt(w).getTime()
        : kind === 'followup' ? (w.ended_at ?? endsAt(w)).getTime() + FOLLOWUP_STALE_MS
          : isReplayKind(kind as MailKind) ? (replaySettings(w).deadline?.getTime() ?? Infinity) : Infinity;

/**
 * A reminder that is late by more than 1/24 of its lead time is pointless ("starts in 3 days" sent 4 hours before).
 * The default 24 h reminder: stale at 1 h before the start, as before; the default 1 h reminder: stale at the start, as before.
 */
export const reminderStaleAt = (kind: 'reminder_24h' | 'reminder_1h', w: Pick<WebinarRow, 'starts_at' | 'mail_schedule'>) => {
  const off = scheduleOf(w.mail_schedule)[kind].offset_minutes * 60_000;
  return w.starts_at.getTime() + (off === DEFAULT_OFFSET.reminder_1h * 60_000 ? 0 : off / 24);
};

export const MAX_ATTEMPTS = 5;
const LEASE_MS = 5 * 60_000; // a claimed row is invisible to other ticks this long
// Short: someone who did not get the mail retries within minutes. Inbox flooding is capped per email in embed.ts.
const RESEND_THROTTLE_MS = 2 * 60_000;
const backoff = (attempts: number) => Math.min(60, 2 ** attempts) * 60_000; // 2, 4, 8, 16 min

type Reg = { id: string; tenant_id: string; notify?: boolean };

/**
 * Confirmation now, plus every reminder still in the future. A reminder whose time has passed is not created.
 * Nothing is queued when the webinar has mails off or the registration came in with notify:false
 * (builders who send their own mails); tick() checks both again at send time.
 */
export async function enqueueRegistration(sql: Sql, reg: Reg, w: WebinarRow, now: Date) {
  if (w.emails_enabled === false || reg.notify === false) return;
  if (w.status === 'ended') {
    // Registered for the replay: the access link, once the recording is ready (else queueReplayMails sends it then).
    const [ready] = await sql`select 1 from recordings where webinar_id = ${w.id} and tenant_id = ${reg.tenant_id} and status = 'ready'
                              and (expires_at is null or expires_at > ${now}) limit 1`;
    if (ready && replayOpen(w, now)) {
      await sql`insert into mail_outbox (tenant_id, registration_id, kind, send_at, next_attempt_at)
                values (${reg.tenant_id}, ${reg.id}, 'replay_access', ${now}, ${now}) on conflict (registration_id, kind) do nothing`;
    }
    return;
  }
  // The schedule as stored now, not as loaded before the registration (code review M1: a timing change committed in
  // between would otherwise be missed). shortcut: a change committing during these few statements can still race; the
  // send-time mail_off check covers "off", a retime in that window keeps the old time.
  const [cur] = await sql<{ mail_schedule: unknown }[]>`select mail_schedule from webinars where id = ${w.id} and tenant_id = ${reg.tenant_id}`;
  const rows = [{ kind: 'confirmation', at: now },
    ...dueOf(cur ? cur.mail_schedule : w.mail_schedule).map(([kind, off]) => ({ kind, at: new Date(w.starts_at.getTime() + off) })).filter((r) => r.at > now)];
  for (const r of rows) {
    await sql`insert into mail_outbox (tenant_id, registration_id, kind, send_at, next_attempt_at)
              values (${reg.tenant_id}, ${reg.id}, ${r.kind}, ${r.at}, ${r.at}) on conflict (registration_id, kind) do nothing`;
  }
}

/**
 * After a webinar moved or its mail schedule changed (webinars.mail_schedule, read here). Per reminder kind:
 * - switched off: pending ones are skipped with last_error 'mail_off' (switched on again later, they come back);
 * - its time is at or before now: pending ones are skipped (a "starts in 24 hours" mail 3 hours before is wrong);
 * - otherwise pending ones (not yet tried) and ones skipped as 'mail_off' get the new time, and the ones left out at
 *   registration because their time had passed or the mail was off are added, for registrations that still get mail
 *   (notify on, not unsubscribed, emails enabled).
 */
export async function rescheduleReminders(sql: Sql, tenantId: string, webinarId: string, startsAt: Date, now: Date, kinds: readonly ScheduleKind[] = SCHEDULE_KINDS) {
  const [w] = await sql<{ mail_schedule: unknown }[]>`select mail_schedule from webinars where id = ${webinarId} and tenant_id = ${tenantId}`;
  if (!w) return;
  const sched = scheduleOf(w.mail_schedule);
  for (const kind of kinds) {
    if (!sched[kind].enabled) {
      await sql`update mail_outbox set status = 'skipped', last_error = 'mail_off'
                where tenant_id = ${tenantId} and kind = ${kind} and status = 'pending'
                  and registration_id in (select id from registrations where webinar_id = ${webinarId} and tenant_id = ${tenantId})`;
      continue;
    }
    const at = new Date(startsAt.getTime() + sched[kind].offset_minutes * 60_000);
    if (at.getTime() <= now.getTime()) {
      await sql`update mail_outbox set status = 'skipped'
                where tenant_id = ${tenantId} and kind = ${kind} and status = 'pending'
                  and registration_id in (select id from registrations where webinar_id = ${webinarId} and tenant_id = ${tenantId})`;
      continue;
    }
    await sql`update mail_outbox set send_at = ${at}, next_attempt_at = ${at}
              where tenant_id = ${tenantId} and kind = ${kind} and status = 'pending' and attempts = 0
                and registration_id in (select id from registrations where webinar_id = ${webinarId} and tenant_id = ${tenantId})`;
    await sql`update mail_outbox set status = 'pending', send_at = ${at}, next_attempt_at = ${at}, attempts = 0, last_error = null
              where tenant_id = ${tenantId} and kind = ${kind} and status = 'skipped' and last_error = 'mail_off'
                and registration_id in (select id from registrations where webinar_id = ${webinarId} and tenant_id = ${tenantId})`;
    await sql`insert into mail_outbox (tenant_id, registration_id, kind, send_at, next_attempt_at)
              select r.tenant_id, r.id, ${kind}, ${at}, ${at}
              from registrations r join webinars w on w.id = r.webinar_id and w.tenant_id = r.tenant_id
              where r.webinar_id = ${webinarId} and r.tenant_id = ${tenantId}
                and r.notify and r.unsubscribed_at is null and w.emails_enabled
              on conflict (registration_id, kind) do nothing`;
  }
}

/** Send the confirmation (with the join link) again, at most once per 2 minutes per registration. */
export async function requeueConfirmation(sql: Sql, reg: Reg, now: Date) {
  await sql`
    insert into mail_outbox (tenant_id, registration_id, kind, send_at, next_attempt_at)
    values (${reg.tenant_id}, ${reg.id}, 'confirmation', ${now}, ${now})
    on conflict (registration_id, kind) do update
      set status = 'pending', send_at = excluded.send_at, next_attempt_at = excluded.next_attempt_at, attempts = 0, last_error = null
      where mail_outbox.status <> 'pending' and mail_outbox.send_at < ${new Date(now.getTime() - RESEND_THROTTLE_MS)}`;
}

/**
 * Account mail (host app) to the tenant's own address: no registration, no webinar.
 * login: secret is the raw magic-link token, kept only until this row is sent or given up.
 */
export async function enqueueAccountMail(sql: Sql, m: { tenantId: string; kind: AccountMailKind; to: string; lang?: 'en' | 'nl'; secret?: string }, now: Date) {
  await sql`insert into mail_outbox (tenant_id, kind, to_email, lang, secret, send_at, next_attempt_at)
            values (${m.tenantId}, ${m.kind}, ${m.to}, ${m.lang ?? 'en'}, ${m.secret ?? null}, ${now}, ${now})`;
}
export const LOGIN_TTL_MS = 15 * 60_000;

/**
 * followup: an approved follow-up draft (followup_drafts.outbox_id = this row), to the registrant.
 * test: a sample of one registrant mail kind (meta {webinar_id, kind}) to the account owner's own address (to_email).
 */
export type OutboxKind = MailKind | AccountMailKind | 'followup' | 'test' | 'support_forward' | 'checkout_recovery';
// tenant_id is null only for support_forward (operator mail, migrations/020) and checkout_recovery (no tenant yet, migrations/026).
type Row = { id: string; kind: OutboxKind; attempts: number; send_at: Date; registration_id: string | null; tenant_id: string | null; to_email: string | null; lang: string | null; secret: string | null; last_error: string | null; meta: { webinar_id?: string; kind?: MailKind; plan?: string }; recording_id: string | null; support_message_id: string | null };
type SupportCtx = { id: string; received_at: Date; from_email: string; from_header: string | null; to_emails: string[]; subject: string; text: string | null; html: string | null };
type Draft = { outbox_id: string; subject: string; body: string };
/** Settings > Email of the tenant: From display name, Reply-To, footer line (migrations/021). */
type SenderCtx = { mail_from_name: string | null; mail_reply_to: string | null; mail_footer: string | null; billing_email: string | null };
type TestCtx = WebinarRow & SenderCtx & { tenant_name: string };
type Ctx = WebinarRow & { ended_at: Date | null; registration_id: string; email: string; name: string; answers: Record<string, unknown>; join_token: string; unsub_token: string; unsubscribed_at: Date | null; notify: boolean; tenant_name: string; billing_email: string | null;
  mail_from_name: string | null; mail_reply_to: string | null; mail_footer: string | null;
  plan: Plan | null; billing_status: string; past_due_since: Date | null; suppressed: boolean; has_recording: boolean; rec_expires_at: Date | null };
/** The recording a recording_expiry mail is about, read at send time (a plan change may have moved the date). */
type RecCtx = { id: string; status: string; expires_at: Date | null; webinar_id: string; title: string; page: Page; tenant_deleted: boolean };

export interface OutboxOptions { send: SendMail; from: string; publicUrl: string; now?: () => Date; batch?: number }

const DAY_MS = 86_400_000;
const BILLING_HOLD_MS = 60 * 60_000; // past_due / unpaid tenants: look again in an hour
const RECOVERABLE = new Set(['past_due', 'unpaid']);
/** A reminder whose kind the host switched off after it was queued (rescheduleReminders normally skips it first). */
const mailOff = (kind: OutboxKind, w: Pick<WebinarRow, 'mail_schedule'>) => isScheduleKind(kind) && !scheduleOf(w.mail_schedule)[kind].enabled;
const MAX_ROUNDS = 50; // one tick drains at most MAX_ROUNDS * batch rows, then the next tick goes on

/**
 * Drains what is due: claim rows (row lock + lease, so concurrent ticks or processes never take the same row),
 * then send, skip or reschedule each. Mails without attachments go through /emails/batch, 100 per request,
 * so 1,000 reminders are 10 requests. Delivery is at least once; the Resend Idempotency-Key makes a resend
 * after a crash between send and mark a no-op on their side.
 */
export async function tick(sql: Sql, o: OutboxOptions): Promise<{ sent: number; skipped: number; failed: number }> {
  const out = { sent: 0, skipped: 0, failed: 0 };
  const limit = o.batch ?? 200; // 200 single sends at 2/s take 100 s, well inside the 5 min lease
  for (let round = 0; round < MAX_ROUNDS; round++) {
    const r = await round_(sql, o, limit, out);
    if (r.claimed < limit || r.paused) break;
  }
  return out;
}

async function round_(sql: Sql, o: OutboxOptions, limit: number, out: { sent: number; skipped: number; failed: number }) {
  const now = (o.now ?? (() => new Date()))();
  const claimed = await sql<Row[]>`
    update mail_outbox set attempts = attempts + 1, next_attempt_at = ${new Date(now.getTime() + LEASE_MS)}
    where id in (select id from mail_outbox where status = 'pending' and next_attempt_at <= ${now}
                 order by next_attempt_at limit ${limit} for update skip locked)
    returning id, kind, attempts, send_at, registration_id, tenant_id, to_email, lang, secret, last_error, meta, recording_id, support_message_id`;
  if (!claimed.length) return { claimed: 0, paused: false };

  const fail = async (row: Row, e: unknown) => {
    const dead = row.attempts >= MAX_ATTEMPTS;
    await sql`update mail_outbox set status = ${dead ? 'failed' : 'pending'}, last_error = ${String((e as Error).message ?? e).slice(0, 500)},
              next_attempt_at = ${new Date(now.getTime() + backoff(row.attempts))}, secret = ${dead ? null : row.secret} where id = ${row.id}`;
    if (dead) out.failed++;
    // The provider's free-text message can repeat the recipient: log only its status and code.
    console.error(`mail ${row.kind} ${row.id} attempt ${row.attempts} failed`, ...(e instanceof MailError ? [{ status: e.status, code: e.code }] : errorLog(e)));
  };
  const sent = async (row: Row, id: string | null, note: string | null = null) => {
    await sql`update mail_outbox set status = 'sent', sent_at = ${now}, provider_id = ${id}, last_error = ${note}, secret = null where id = ${row.id}`;
    out.sent++;
  };
  // Rate limited: put back without spending an attempt.
  const release = (rows: Row[], until: Date) =>
    sql`update mail_outbox set attempts = attempts - 1, next_attempt_at = ${until} where id in ${sql(rows.map((r) => r.id))}`;

  let ctx = new Map<string, Ctx>();
  const accounts = new Map<string, string>(); // tenant id -> name, for account mails
  const suppressedTo = new Set<string>(); // account mail suppressions, keyed `${tenant_id ?? '*'}|${email}`
  const drafts = new Map<string, Draft>(); // outbox id -> follow-up draft
  const testWebinars = new Map<string, TestCtx>(); // webinar id -> webinar, for test mails
  const recs = new Map<string, RecCtx>(); // recording id -> recording, for expiry warnings
  const support = new Map<string, SupportCtx>(); // support message id -> message, for support forwards
  try {
    const followupIds = claimed.filter((r) => r.kind === 'followup').map((r) => r.id);
    if (followupIds.length) for (const d of await sql<Draft[]>`
      select outbox_id, subject, body from followup_drafts where outbox_id in ${sql(followupIds)}`) drafts.set(d.outbox_id, d);
    const testIds = [...new Set(claimed.flatMap((r) => (r.kind === 'test' && r.meta?.webinar_id ? [r.meta.webinar_id] : [])))];
    if (testIds.length) for (const w of await sql<TestCtx[]>`
      select w.*, t.name as tenant_name, t.plan, t.hide_badge, t.billing_email, t.mail_from_name, t.mail_reply_to, t.mail_footer
      from webinars w join tenants t on t.id = w.tenant_id
      where w.id in ${sql(testIds)}`) testWebinars.set(w.id, w);
    const regIds = [...new Set(claimed.flatMap((r) => (r.registration_id ? [r.registration_id] : [])))];
    const rows = regIds.length ? await sql<Ctx[]>`
      select w.*, r.id as registration_id, r.email, r.name, r.answers, r.join_token, r.unsub_token, r.unsubscribed_at, r.notify,
             t.name as tenant_name, t.billing_email, t.plan, t.hide_badge, t.billing_status, t.past_due_since,
             t.mail_from_name, t.mail_reply_to, t.mail_footer,
             exists (select 1 from mail_suppressions s where s.email = lower(r.email) and (s.tenant_id is null or s.tenant_id = r.tenant_id)) as suppressed,
             exists (select 1 from recordings rc where rc.webinar_id = w.id and rc.tenant_id = w.tenant_id and rc.status = 'ready'
                     and (rc.expires_at is null or rc.expires_at > ${now})) as has_recording,
             (select rc.expires_at from recordings rc where rc.webinar_id = w.id and rc.tenant_id = w.tenant_id and rc.status = 'ready'
                     and (rc.expires_at is null or rc.expires_at > ${now}) order by rc.ready_at desc limit 1) as rec_expires_at
      from registrations r join webinars w on w.id = r.webinar_id and w.tenant_id = r.tenant_id join tenants t on t.id = r.tenant_id
      where r.id in ${sql(regIds)}` : [];
    ctx = new Map(rows.map((c) => [c.registration_id, c]));
    const tenantIds = [...new Set(claimed.flatMap((r) => (!r.registration_id && r.tenant_id ? [r.tenant_id] : [])))];
    if (tenantIds.length) for (const t of await sql<{ id: string; name: string }[]>`select id, name from tenants where id in ${sql(tenantIds)}`) accounts.set(t.id, t.name);
    // A hard bounce (global suppression) stops account mails to that address, and so does a complaint about this
    // tenant's mails (suppressions.ts stores it per tenant, also when the complaint was about a login or welcome mail).
    const accountTo = [...new Set(claimed.flatMap((r) => (!r.registration_id && r.to_email ? [r.to_email.toLowerCase()] : [])))];
    if (accountTo.length) for (const x of await sql<{ email: string; tenant_id: string | null }[]>`
      select email, tenant_id from mail_suppressions where email in ${sql(accountTo)} and (tenant_id is null or tenant_id in ${sql(tenantIds)})`) {
      suppressedTo.add(`${x.tenant_id ?? '*'}|${x.email}`);
    }
    const recIds = [...new Set(claimed.flatMap((r) => (r.recording_id ? [r.recording_id] : [])))];
    if (recIds.length) for (const x of await sql<RecCtx[]>`
      select r.id, r.status, r.expires_at, w.id as webinar_id, w.title, w.page, t.deletion_requested_at is not null as tenant_deleted
      from recordings r join webinars w on w.id = r.webinar_id and w.tenant_id = r.tenant_id join tenants t on t.id = r.tenant_id
      where r.id in ${sql(recIds)}`) recs.set(x.id, x);
    const supportIds = claimed.flatMap((r) => (r.support_message_id ? [r.support_message_id] : []));
    if (supportIds.length) for (const x of await sql<SupportCtx[]>`
      select id, received_at, from_email, from_header, to_emails, subject, text, html from support_messages where id in ${sql(supportIds)}`) support.set(x.id, x);
  } catch (e) {
    for (const row of claimed) await fail(row, e).catch(() => {}); // DB trouble: the lease retries what this could not mark
    return { claimed: claimed.length, paused: true };
  }

  let ready: { row: Row; m: MailMessage; c?: Ctx }[] = []; // c: registrant mails only; account mails have none
  for (const row of claimed) {
    try {
      if (!row.registration_id) {
        // A login link is useless once its token expired; nothing to send without the token or the address.
        // A test mail needs its webinar (of this tenant) and goes within the hour or not at all.
        const tw = row.kind === 'test' ? testWebinars.get(row.meta?.webinar_id ?? '') : undefined;
        const stale = (row.kind === 'checkout_recovery' && !row.secret)
          || (row.kind === 'login' && (!row.secret || now.getTime() >= row.send_at.getTime() + LOGIN_TTL_MS))
          || (row.kind === 'test' && (!tw || tw.tenant_id !== row.tenant_id || now.getTime() >= row.send_at.getTime() + TEST_TTL_MS));
        const to = row.to_email?.toLowerCase();
        const suppressed = !!to && (suppressedTo.has(`*|${to}`) || suppressedTo.has(`${row.tenant_id}|${to}`));
        // Expiry warning: only while the recording still expires in the future (a plan change may have lifted it) and the tenant is not being deleted.
        const rec = row.recording_id ? recs.get(row.recording_id) : undefined;
        const recGone = row.kind === 'recording_expiry'
          && (!rec || rec.status !== 'ready' || !rec.expires_at || rec.expires_at.getTime() <= now.getTime() || rec.tenant_deleted);
        const sm = row.kind === 'support_forward' ? support.get(row.support_message_id ?? '') : undefined;
        const smGone = row.kind === 'support_forward' && !sm;
        if (stale || !row.to_email || suppressed || recGone || smGone) {
          await sql`update mail_outbox set status = 'skipped', secret = null,
                    last_error = ${suppressed ? 'suppressed' : recGone ? 'recording_expired' : smGone ? 'support_message_gone' : null} where id = ${row.id}`;
          out.skipped++;
        } else ready.push({ row, m: row.kind === 'checkout_recovery' ? checkoutRecoveryMessage(row, o) : tw ? testMessage(row, tw, o) : sm ? supportForwardMessage(row, sm, o) : accountMessage(row, accounts.get(row.tenant_id ?? '') ?? '', o, rec) });
        continue;
      }
      const c = ctx.get(row.registration_id);
      const kind = row.kind as MailKind;
      // A follow-up goes after the webinar ended (so not the ended check) and only with its draft. Replay mails go after
      // the end, while the replay is open; transactional ones (confirmation, replay_access) ignore an unsubscribe.
      const followup = row.kind === 'followup';
      const draft = drafts.get(row.id);
      const skip = !c || (followup ? !draft : isReplayKind(kind) ? !replayOpen(c, now) : c.status === 'ended') || now.getTime() >= staleAt(row.kind, c)
        || !c.emails_enabled || !c.notify || (!isTransactional(kind) && c.unsubscribed_at !== null)
        || mailOff(row.kind, c);
      // A tenant that can still pay (past_due after the grace, unpaid) gets its mails held, not dropped:
      // they go once invoice.paid makes it active again, unless they went stale meanwhile.
      if (!skip && !c.suppressed && !billingOk(c, now) && RECOVERABLE.has(c.billing_status)) {
        await sql`update mail_outbox set attempts = attempts - 1, next_attempt_at = ${new Date(now.getTime() + BILLING_HOLD_MS)},
                  last_error = 'billing_hold' where id = ${row.id}`;
        continue;
      }
      // Recorded reasons: stale after the daily cap held it, a hard bounce or complaint (Resend webhook),
      // or a tenant that is gone for good (canceled, refunded).
      // A skipped follow-up names why, so its draft (marked skipped by the 015 trigger) tells the host.
      const followupWhy = () => (!c ? 'registration_gone' : !draft ? 'no_draft' : !c.emails_enabled ? 'emails_disabled'
        : !c.notify ? 'notify_off' : c.unsubscribed_at ? 'unsubscribed' : 'stale');
      const reason = skip ? (row.last_error?.startsWith('daily_cap') ? 'daily_cap_expired' : followup ? followupWhy() : c && mailOff(row.kind, c) ? 'mail_off' : null)
        : c.suppressed ? 'suppressed' : !billingOk(c, now) ? 'billing_inactive'
          : isReplayKind(kind) && !c.has_recording ? 'recording_expired' : undefined; // expired or purged: nothing to watch
      if (reason === 'daily_cap_expired') console.warn(`mail ${row.kind} ${row.id} went stale while held by the daily cap`);
      if (reason !== undefined) {
        await sql`update mail_outbox set status = 'skipped', last_error = ${reason} where id = ${row.id}`;
        out.skipped++;
      } else ready.push({ row, m: followup ? followupMessage(c!, row, draft!, o) : message(c!, row, o), c: c! });
    } catch (e) { await fail(row, e).catch(() => {}); }
  }

  // Daily cap per tenant (plans.ts, per UTC day). Over it, mails wait for the next day: put back without spending an attempt.
  const tenants = [...new Set(ready.flatMap((r) => (r.c ? [r.c.tenant_id] : [])))];
  if (tenants.length) {
    const dayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    const used = new Map((await sql<{ tenant_id: string; n: number }[]>`
      select tenant_id, count(*)::int as n from mail_outbox
      where status = 'sent' and sent_at >= ${dayStart} and kind not in ('login', 'welcome') and tenant_id in ${sql(tenants)} group by tenant_id`).map((r) => [r.tenant_id, r.n]));
    const over: Row[] = [];
    ready = ready.filter(({ row, c }) => {
      if (!c) return true; // account mails (login, welcome) are not capped: a tenant must always be able to log in
      const n = used.get(c.tenant_id) ?? 0;
      if (n >= mailDailyCap(c.plan)) { over.push(row); return false; }
      used.set(c.tenant_id, n + 1);
      return true;
    });
    if (over.length) {
      const nextDay = new Date(dayStart.getTime() + DAY_MS);
      await sql`update mail_outbox set attempts = attempts - 1, next_attempt_at = ${nextDay},
                last_error = ${`daily_cap: queued until ${nextDay.toISOString()}`} where id in ${sql(over.map((r) => r.id))}`;
      console.warn(`mail daily cap reached: ${over.length} mails wait until ${nextDay.toISOString()}`); // no tenant data in logs
    }
  }

  // Attachments (the confirmation .ics) are not allowed in a batch: those go one by one.
  const batchable = o.send.batch ? ready.filter((r) => !r.m.attachments) : [];
  const groups: { rows: typeof ready; batch: boolean }[] = ready.filter((r) => !batchable.includes(r)).map((r) => ({ rows: [r], batch: false }));
  for (let i = 0; i < batchable.length; i += BATCH_MAX) groups.push({ rows: batchable.slice(i, i + BATCH_MAX), batch: true });

  let pausedUntil: Date | undefined;
  const pause = async (rows: Row[], e: MailError) => {
    pausedUntil ??= new Date(now.getTime() + e.retryAfterMs!);
    await release(rows, pausedUntil);
  };
  const single = async ({ row, m }: (typeof ready)[number]) => {
    if (pausedUntil) return release([row], pausedUntil);
    try {
      await sent(row, (await o.send(m)).id);
    } catch (e) {
      if (e instanceof MailError && e.retryAfterMs) await pause([row], e);
      // Same key, other payload: an earlier attempt of this row was accepted by Resend, so the mail went out.
      else if (e instanceof MailError && e.code === 'invalid_idempotent_request' && row.attempts > 1) await sent(row, null, 'idempotency conflict: sent by an earlier attempt');
      else await fail(row, e);
    }
  };
  for (const g of groups) {
    const rows = g.rows.map((r) => r.row);
    if (!g.batch) { await single(g.rows[0]!); continue; }
    if (pausedUntil) { await release(rows, pausedUntil); continue; }
    try {
      const key = `batch:${createHash('sha256').update(g.rows.map((r) => r.m.idempotencyKey).join(',')).digest('hex')}`;
      const ids = await o.send.batch!(g.rows.map((r) => r.m), key);
      for (const [i, row] of rows.entries()) await sent(row, ids[i]!.id);
    } catch (e) {
      if (e instanceof MailError && e.retryAfterMs) await pause(rows, e);
      // One bad message fails a strict batch: send these one by one, so only the bad one burns its attempts.
      else if (e instanceof MailError && e.status >= 400 && e.status < 500) for (const r of g.rows) await single(r);
      else for (const row of rows) await fail(row, e);
    }
  }
  return { claimed: claimed.length, paused: pausedUntil !== undefined };
}

function accountMessage(row: Row, account: string, o: OutboxOptions, rec?: RecCtx): MailMessage {
  const kind = row.kind as AccountMailKind;
  const link = kind === 'login' ? `${o.publicUrl}/app/auth/${row.secret}`
    : kind === 'recording_expiry' && rec ? `${o.publicUrl}/app/webinars/${rec.webinar_id}` : `${o.publicUrl}/app/login`;
  const lang = row.lang ?? 'en';
  const vars = rec?.expires_at ? { title: rec.page.title ?? rec.title, date: formatDay(rec.expires_at, lang, rec.page.timezone) } : {};
  const m = renderAccountMail(kind, lang, account, link, vars);
  return { to: row.to_email!, from: o.from, subject: m.subject, html: m.html, text: m.text, idempotencyKey: `${row.id}:${row.send_at.getTime()}` };
}

/** Abandoned checkout: Stripe's recovery URL (kept in secret until sent). Replies go to MAIL_FROM, so a question reaches a person. */
function checkoutRecoveryMessage(row: Row, o: OutboxOptions): MailMessage {
  const m = renderCheckoutRecoveryMail(row.lang ?? 'en', row.meta?.plan, row.secret!);
  return { to: row.to_email!, from: o.from, subject: m.subject, html: m.html, text: m.text, idempotencyKey: `${row.id}:${row.send_at.getTime()}` };
}

const FORWARD_MAX_CHARS = 200_000; // shortcut: a longer body is cut; the full mail stays in support_messages

/** Crude HTML to text for mails without a text part: drops style/script, keeps line breaks, removes tags. */
const htmlToText = (h: string) => h.replace(/<(style|script)[\s\S]*?<\/\1>/gi, '').replace(/<br\s*\/?>|<\/(p|div|tr|li|h\d)>/gi, '\n')
  .replace(/<[^>]*>/g, '').replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&')
  .replace(/\n{3,}/g, '\n\n').trim();

/** An inbound support mail, forwarded as text to the owner's mailbox. Reply-To is the sender, so a reply goes straight back. */
function supportForwardMessage(row: Row, s: SupportCtx, o: { from: string }): MailMessage {
  const body = (s.text ?? (s.html ? htmlToText(s.html) : '')).slice(0, FORWARD_MAX_CHARS);
  const text = [`From: ${s.from_header ?? s.from_email}`, `To: ${s.to_emails.join(', ')}`, `Date: ${s.received_at.toUTCString()}`, '', body].join('\n');
  return {
    to: row.to_email!, from: o.from, replyTo: s.from_email, subject: `[Support] ${s.subject}`.replace(/[\r\n]+/g, ' ').slice(0, 998),
    html: `<pre style="white-space:pre-wrap;font-family:inherit">${esc(text)}</pre>`, text, idempotencyKey: `${row.id}:${row.send_at.getTime()}`,
  };
}

/** From (the tenant's display name, always our address) and Reply-To (the tenant's reply address, else the account email). */
const sender = (c: SenderCtx, o: OutboxOptions) => ({ from: fromHeader(o.from, c.mail_from_name), replyTo: replyToHeader(c.mail_reply_to, c.billing_email) });

/** A sample of a registrant mail for the account owner: no personal link (the page instead), no person, "[Test]" subject. */
function testMessage(row: Row, w: TestCtx, o: OutboxOptions): MailMessage {
  const page = `${o.publicUrl}/w/${w.slug}`;
  const m = renderMail({ kind: row.meta.kind ?? 'confirmation', w, name: '', host: w.tenant_name, footer: w.mail_footer, links: { join: page, ics: page, gcal: page, unsubscribe: page }, test: true });
  return { to: row.to_email!, ...sender(w, o), subject: m.subject, html: m.html, text: m.text, idempotencyKey: `${row.id}:${row.send_at.getTime()}` };
}

/** An approved follow-up: the draft as written, replies to the account owner, one-click unsubscribe like the reminders. */
function followupMessage(c: Ctx, row: Row, d: Draft, o: OutboxOptions): MailMessage {
  const unsubscribe = `${o.publicUrl}/u/${c.unsub_token}`;
  const m = renderFollowup({ w: c, host: c.tenant_name, subject: d.subject, body: d.body, footer: c.mail_footer, links: { unsubscribe } });
  return {
    to: c.email, ...sender(c, o), subject: m.subject, html: m.html, text: m.text,
    headers: { 'List-Unsubscribe': `<${unsubscribe}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' },
    idempotencyKey: `${row.id}:${row.send_at.getTime()}`, // a re-sent follow-up gets a new send_at, so a new key
  };
}

function message(c: Ctx, row: Row, o: OutboxOptions): MailMessage {
  const join = `${o.publicUrl}/w/${c.slug}/${isReplayKind(row.kind as MailKind) ? 'replay' : 'join'}?r=${c.join_token}`;
  const unsubscribe = `${o.publicUrl}/u/${c.unsub_token}`;
  const links = { join, ics: `${o.publicUrl}/public/v1/registrations/${row.registration_id}.ics`, gcal: googleCalendarUrl(c, join), unsubscribe };
  const kind = row.kind as MailKind;
  const m = renderMail({ kind, w: c, name: c.name, answers: c.answers, host: c.tenant_name, footer: c.mail_footer, links, until: replayUntil(replaySettings(c).deadline, c.rec_expires_at) });
  return {
    to: c.email, ...sender(c, o), subject: m.subject, html: m.html, text: m.text,
    headers: isTransactional(kind) ? undefined : { 'List-Unsubscribe': `<${unsubscribe}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' },
    // DTSTAMP = send_at: a retry of the same row has the same payload, so the same Idempotency-Key never meets a different body.
    attachments: row.kind === 'confirmation'
      ? [{ filename: `${c.slug}.ics`, content: Buffer.from(ics(c, row.registration_id!, join, row.send_at)).toString('base64') }] : undefined,
    idempotencyKey: `${row.id}:${row.send_at.getTime()}`, // a requeued confirmation gets a new send_at, so a new key
  };
}

/** Worker loop inside the API process. Ticks never overlap within one process; the row claim covers several processes. */
export function startOutbox(sql: Sql, o: OutboxOptions, everyMs = 15_000): () => void {
  let busy = false;
  const timer = setInterval(async () => {
    if (busy) return;
    busy = true;
    try { await tick(sql, o); } catch (e) { console.error('mail outbox tick failed', ...errorLog(e)); } finally { busy = false; }
  }, everyMs);
  timer.unref();
  return () => clearInterval(timer);
}

export type ReplaySegment = 'all' | 'attended' | 'noshow';

/**
 * Replay mails for one webinar: attended (a joined event) get replay_attended, the others replay_noshow;
 * on an on-demand webinar everyone gets replay_access. Idempotent: a registration that already has any
 * replay mail gets no second one, so a re-send only reaches people who have none yet.
 */
export async function queueReplayMails(sql: Sql, w: WebinarRow, segment: ReplaySegment, now: Date): Promise<{ queued: number; reason?: string }> {
  if (w.emails_enabled === false) return { queued: 0, reason: 'emails_disabled' };
  if (!replayOpen(w, now)) return { queued: 0, reason: w.status !== 'ended' ? 'not_ended' : 'replay_off_or_expired' };
  const rows = await sql`
    insert into mail_outbox (tenant_id, registration_id, kind, send_at, next_attempt_at)
    select r.tenant_id, r.id, k.kind, ${now}, ${now}
    from registrations r
    cross join lateral (select case when ${w.kind === 'on_demand'} then 'replay_access'
      when exists (select 1 from funnel_events f where f.registration_id = r.id and f.type = 'joined') then 'replay_attended'
      else 'replay_noshow' end as kind) k
    where r.webinar_id = ${w.id} and r.tenant_id = ${w.tenant_id} and r.notify
      and (k.kind = 'replay_access' or r.unsubscribed_at is null)
      and (${segment} = 'all' or k.kind = 'replay_access' or k.kind = ${segment === 'attended' ? 'replay_attended' : 'replay_noshow'})
      and not exists (select 1 from mail_outbox m where m.registration_id = r.id and m.kind like 'replay_%')
    on conflict (registration_id, kind) do nothing
    returning id`;
  return { queued: rows.length };
}
