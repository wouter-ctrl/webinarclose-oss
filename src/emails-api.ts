import type { Context, Hono } from 'hono';
import { z } from 'zod';
import type { AgenticCtx } from './agentic.js';
import { UUID } from './app.js';
import { err, invalid, parseBody, type Env } from './http.js';
import { mailCopyFor, type MailKind } from './mail-templates.js';
import { MERGE_KEYS, merge, mergePage, mergeVars, type WebinarRow } from './page.js';
import { applySchedule, copyKindOf, isScheduleKind, MAX_BEFORE, MIN_BEFORE, SCHEDULE_KINDS, sameTimeReminders, scheduleOf } from './mail-schedule.js';
import { rescheduleReminders } from './mail.js';
import type { Sql } from './db.js';

/**
 * Registrant mail texts per webinar (PLAN.md section 2, owner WP3): GET/PATCH /v1/webinars/:id/emails read and write
 * page.mail (the same overrides PATCH /v1/webinars/:id/page takes, validated by mergePage), and
 * POST /v1/webinars/:id/emails/test sends one sample to the account owner's own address (tenants.billing_email), never
 * to an address from the request.
 */

export const MAIL_KINDS = ['confirmation', 'reminder_24h', 'reminder_1h', 'live'] as const satisfies readonly MailKind[];
export const TEST_MAILS_PER_HOUR = 10;

type Webinar = WebinarRow & { emails_enabled: boolean };
const TEXT_FIELDS = new Set(['subject', 'intro']);
// Per kind: texts (all kinds), enabled (reminders and live; the confirmation is always sent), offset_minutes (reminders:
// minutes before the start, -10080 to -5; live goes at the start). Bounds are checked by mailSchedule in src/mail-schedule.ts.
const text = { subject: z.string().nullable().optional(), intro: z.string().nullable().optional() };
const offset = z.number().int().min(-MAX_BEFORE, 'at most 7 days (10080 minutes) before the start').max(-MIN_BEFORE, 'at least 5 minutes before the start');
const kindPatch = {
  confirmation: z.object(text).strict(),
  reminder_24h: z.object({ ...text, enabled: z.boolean().optional(), offset_minutes: offset.optional() }).strict(),
  reminder_1h: z.object({ ...text, enabled: z.boolean().optional(), offset_minutes: offset.optional() }).strict(),
  live: z.object({ ...text, enabled: z.boolean().optional() }).strict(),
};
const emailsPatch = z.object(Object.fromEntries(MAIL_KINDS.map((k) => [k, kindPatch[k].nullable().optional()])) as { [K in (typeof MAIL_KINDS)[number]]: z.ZodOptional<z.ZodNullable<(typeof kindPatch)[K]>> })
  .strict().refine((b) => Object.keys(b).length > 0, `give at least one of ${MAIL_KINDS.join(', ')}`);
const testBody = z.object({ kind: z.enum(MAIL_KINDS) }).strict();

/** What GET answers: per kind the effective text (override or default template), the default, and a preview. */
export function emailTexts(w: Webinar, host: string) {
  const t = mailCopyFor(w.page.language);
  const vars = mergeVars(w, host); // no person: {first_name} and friends show their fallback
  const field = (own: string | undefined, def: string) => {
    const effective = own ?? def;
    return { effective, default: def, overridden: own !== undefined, preview: merge(effective, vars) };
  };
  const sched = scheduleOf(w.mail_schedule);
  return {
    webinar_id: w.id,
    language: w.page.language ?? 'en',
    emails_enabled: w.emails_enabled,
    merge_fields: [...MERGE_KEYS, ...(w.page.fields ?? []).map((f) => f.key)],
    kinds: MAIL_KINDS.map((kind) => {
      const own = w.page.mail?.[kind];
      const slot = isScheduleKind(kind) ? sched[kind] : undefined;
      const off = slot ? slot.offset_minutes : null;
      const ck = copyKindOf(kind, w.mail_schedule) as (typeof MAIL_KINDS)[number] | 'reminder_custom';
      return {
        kind,
        send: {
          when: off === null ? 'on_registration' : off < 0 ? 'before_start' : 'at_start',
          offset_minutes: off,
          enabled: slot ? slot.enabled : true, // the confirmation is always sent
          can_disable: !!slot, can_retime: kind === 'reminder_24h' || kind === 'reminder_1h',
          scheduled_at: off === null || !slot!.enabled ? null : new Date(w.starts_at.getTime() + off * 60_000).toISOString(),
        },
        subject: field(own?.subject, t[`subject_${ck}`]),
        intro: field(own?.intro, t[`intro_${ck}`]),
      };
    }),
  };
}

export function registerEmailsApi(app: Hono<Env>, ctx: AgenticCtx): void {
  const { sql, now } = ctx;
  const load = async (c: Context<Env>) => {
    const id = c.req.param('id') ?? '';
    if (!UUID.test(id)) return undefined;
    const [w] = await sql<(Webinar & { tenant_name: string })[]>`
      select w.*, t.name as tenant_name from webinars w join tenants t on t.id = w.tenant_id where w.id = ${id} and w.tenant_id = ${c.var.tenantId}`;
    return w;
  };

  app.get('/v1/webinars/:id/emails', async (c) => {
    const w = await load(c);
    return w ? c.json(emailTexts(w, w.tenant_name)) : err(c, 404, 'not_found', 'Webinar not found');
  });

  // Per kind: a field set to a string overrides, null resets that field to the default; a kind set to null resets both.
  app.patch('/v1/webinars/:id/emails', async (c) => {
    const w = await load(c);
    if (!w) return err(c, 404, 'not_found', 'Webinar not found');
    const body = await parseBody(c, emailsPatch);
    if (!body.ok) return body.res;
    // Read-modify-write under a row lock (code review L8): a concurrent PATCH /page or /emails is never lost.
    const res = await sql.begin(async (tx) => {
      const [cur] = await tx<Webinar[]>`select * from webinars where id = ${w.id} and tenant_id = ${c.var.tenantId} for update`;
      if (!cur) return { missing: true as const };
      const out = applyMail(cur, body.data);
      if (!out.success) return { error: out.error };
      const timing: Record<string, Record<string, unknown> | null> = {};
      for (const [k, v] of Object.entries(body.data)) {
        if (!isScheduleKind(k) || v === undefined) continue;
        const x = v === null ? null : Object.fromEntries(Object.entries(v).filter(([f]) => !TEXT_FIELDS.has(f)));
        if (x === null || Object.keys(x).length) timing[k] = x;
      }
      // Only kinds whose effective timing really differs count (code review H1/H2): a text save, or a reset of a kind
      // that had no own timing, never touches the outbox and works while the webinar is live.
      const next = Object.keys(timing).length ? applySchedule(cur.mail_schedule, timing) : cur.mail_schedule;
      const before = scheduleOf(cur.mail_schedule), after = scheduleOf(next);
      const kinds = SCHEDULE_KINDS.filter((k) => JSON.stringify(before[k]) !== JSON.stringify(after[k]));
      const changed = kinds.length > 0;
      if (changed && cur.status !== 'scheduled') return { ended: true as const };
      const clash = sameTimeReminders(after);
      if (clash) return { clash };
      const sched = changed ? next : cur.mail_schedule;
      const [u] = await tx<Webinar[]>`update webinars set page = ${tx.json(out.data as never)}, mail_schedule = ${tx.json((sched ?? {}) as never)}
                                      where id = ${w.id} and tenant_id = ${c.var.tenantId} returning *`;
      // Queued reminders follow the new schedule (off: skipped; other time: moved; on again: back), in this transaction.
      if (changed) await rescheduleReminders(tx as unknown as Sql, c.var.tenantId, w.id, u!.starts_at, now(), kinds);
      return { row: u! };
    });
    if ('missing' in res) return err(c, 404, 'not_found', 'Webinar not found');
    if ('ended' in res) return err(c, 409, 'webinar_started', 'Mail timing can only change before the webinar starts');
    if ('clash' in res) return err(c, 400, 'invalid_request', res.clash!);
    if ('error' in res) return invalid(c, res.error!);
    return c.json(emailTexts(res.row, w.tenant_name));
  });

  /** page.mail with the PATCH applied, validated like PATCH /v1/webinars/:id/page (lengths, one-line subjects, merge fields). */
  const applyMail = (w: Webinar, patch: z.infer<typeof emailsPatch>) => {
    const mail: Record<string, Record<string, string>> = structuredClone(w.page.mail ?? {}) as never;
    for (const [kind, p] of Object.entries(patch)) {
      if (p === undefined) continue;
      if (p === null) { delete mail[kind]; continue; }
      const next = { ...mail[kind] };
      for (const [f, v] of Object.entries(p)) {
        if (!TEXT_FIELDS.has(f)) continue; // enabled / offset_minutes go to mail_schedule
        if (v === null) delete next[f];
        else if (typeof v === 'string') next[f] = v;
      }
      if (Object.keys(next).length) mail[kind] = next;
      else delete mail[kind];
    }
    return mergePage(w.page, { mail: Object.keys(mail).length ? mail : null });
  };

  app.post('/v1/webinars/:id/emails/test', async (c) => {
    const w = await load(c);
    if (!w) return err(c, 404, 'not_found', 'Webinar not found');
    const body = await parseBody(c, testBody);
    if (!body.ok) return body.res;
    const t = c.var.tenantId;
    const [tenant] = await sql<{ billing_email: string | null }[]>`select billing_email from tenants where id = ${t}`;
    const to = tenant?.billing_email?.trim().toLowerCase();
    if (!to) return err(c, 409, 'no_account_email', 'This account has no email address, so test mails have nowhere to go. It is set by the Stripe checkout.');
    const at = now();
    // Count and insert under a per-tenant advisory lock (code review L7): parallel requests cannot pass the limit together.
    const m = await sql.begin(async (tx) => {
      await tx`select pg_advisory_xact_lock(hashtext(${`testmail:${t}`}))`;
      const [sent] = await tx<{ n: number }[]>`
        select count(*)::int as n from mail_outbox where tenant_id = ${t} and kind = 'test' and created_at > ${new Date(at.getTime() - 3_600_000)}`;
      if (sent!.n >= TEST_MAILS_PER_HOUR) return null;
      const [row] = await tx<{ id: string }[]>`
        insert into mail_outbox (tenant_id, kind, to_email, lang, send_at, next_attempt_at, meta, created_at)
        values (${t}, 'test', ${to}, ${w.page.language === 'nl' ? 'nl' : 'en'}, ${at}, ${at}, ${tx.json({ webinar_id: w.id, kind: body.data.kind })}, ${at})
        returning id`;
      return row!;
    });
    if (!m) return err(c, 429, 'rate_limited', `At most ${TEST_MAILS_PER_HOUR} test mails per hour; try again later`);
    return c.json({ queued: true, id: m.id, kind: body.data.kind, to, webinar_id: w.id }, 202);
  });
}
