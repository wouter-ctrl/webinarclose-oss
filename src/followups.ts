import type { Context, Hono } from 'hono';
import { z } from 'zod';
import type { AgenticCtx } from './agentic.js';
import { UUID } from './app.js';
import type { Sql } from './db.js';
import { err, parseBody, type Env } from './http.js';
import type { WebinarRow } from './page.js';
import { TIERS, WEIGHTS_VERSION, scoreCallList, scoreLead, watchPct, watchedSeconds, type Lang, type LeadSignals, type Tier } from './calllist.js';

/**
 * After the webinar (PLAN.md sections 2 and 4, owner WP3): call list, lead context, follow-up drafts (draft, approve,
 * send) and the followups list. Follow-ups go out through mail_outbox (kind followup, src/mail.ts), so the daily cap,
 * suppressions, unsubscribes and the billing hold apply exactly as for reminders. Approval is admin-only (also checked
 * here, next to the scope table), so a write-scoped agent cannot approve its own drafts.
 */

type Webinar = WebinarRow & { ended_at: Date | null; emails_enabled: boolean };
const DRAFT_STATUSES = ['draft', 'approved', 'queued', 'sent', 'skipped'] as const;

const oneLine = (max: number) => z.string().trim().min(1).max(max).refine((s) => !/[\r\n]/.test(s), 'one line');
const draftBody = z.object({
  subject: oneLine(150).describe('Mail subject, one line'),
  body: z.string().trim().min(1).max(5000).describe('Plain text; blank lines make paragraphs'),
}).strict();
const approveBody = z.object({
  expected_updated_at: z.iso.datetime({ offset: true }).optional(), // the draft's updated_at as the approver saw it
}).strict().optional();
const sendBody = z.object({
  registration_ids: z.array(z.uuid()).min(1).max(500).optional(), // default: every approved draft of the webinar
}).strict().optional();

/** ?lang=en|nl, default the webinar page language; null when the value is something else. */
const langOf = (q: string | undefined, w: Pick<WebinarRow, 'page'>): Lang | null =>
  q === undefined ? (w.page.language === 'nl' ? 'nl' : 'en') : q === 'en' || q === 'nl' ? q : null;
const filled = (v: unknown) => (typeof v === 'string' ? v.trim() !== '' : v === true);

/** "mm:ss" from the webinar start; negative before it. */
export const offset = (at: Date, start: Date) => {
  const s = Math.round((at.getTime() - start.getTime()) / 1000);
  const a = Math.abs(s);
  return `${s < 0 ? '-' : ''}${String(Math.floor(a / 60)).padStart(2, '0')}:${String(a % 60).padStart(2, '0')}`;
};

/**
 * Scoring input for every registration of a webinar (or one), in one query. Watch time: sessions (open ones up to now)
 * clamped to the webinar window (went live .. ended, or now) with overlapping sessions merged (watchedSeconds).
 * Chat: the person's own visible messages (hidden ones are moderated away). A referral is a registration of the same
 * webinar whose ref is this person's ref_code; came_via_ref means the person's ref is another registrant's ref_code.
 */
export async function loadSignals(sql: Sql, tenantId: string, w: Webinar, now: Date, registrationId?: string): Promise<LeadSignals[]> {
  const [live] = await sql<{ at: Date }[]>`
    select created_at as at from live_events where webinar_id = ${w.id} and tenant_id = ${tenantId} and type = 'webinar.live' order by id limit 1`;
  const from = live ? live.at.getTime() / 1000 : null, to = (w.ended_at ?? now).getTime() / 1000;
  const rows = await sql<(Omit<LeadSignals, 'custom_answers_filled' | 'duration_min' | 'watch_s'> & { answers: Record<string, unknown>; sessions: [number, number][] })[]>`
    select r.id as registration_id, r.email, r.name, r.answers, r.utm, r.unsubscribed_at is not null as unsubscribed,
           exists (select 1 from mail_suppressions s where s.email = lower(r.email) and (s.tenant_id is null or s.tenant_id = r.tenant_id)) as suppressed,
           exists (select 1 from attendance a where a.registration_id = r.id) as attended,
           coalesce((select json_agg(json_build_array(extract(epoch from a.joined_at)::float8,
                                                      extract(epoch from coalesce(a.left_at, ${now}::timestamptz))::float8))
                     from attendance a where a.registration_id = r.id), '[]') as sessions,
           coalesce((select array_agg(f.data->>'cta' order by f.id) from funnel_events f
                     where f.registration_id = r.id and f.type = 'cta_click' and f.data ? 'cta'), '{}') as cta_clicks,
           coalesce((select array_agg(e.data->>'text' order by e.id) from live_events e
                     where e.registration_id = r.id and e.webinar_id = r.webinar_id and e.type = 'chat.message' and e.actor = 'viewer'
                       and coalesce(e.data->>'hidden', 'false') <> 'true' and e.data ? 'text'), '{}') as chat_messages,
           (select count(*) from poll_answers p where p.registration_id = r.id)::int as poll_answers,
           (select count(*) from registrations x where x.webinar_id = r.webinar_id and x.ref = r.ref_code and x.id <> r.id)::int as referrals_made,
           (r.ref is not null and exists (select 1 from registrations x where x.webinar_id = r.webinar_id and x.ref_code = r.ref and x.id <> r.id)) as came_via_ref,
           d.status as followup_status
    from registrations r left join followup_drafts d on d.registration_id = r.id and d.tenant_id = r.tenant_id
    where r.webinar_id = ${w.id} and r.tenant_id = ${tenantId} ${registrationId ? sql`and r.id = ${registrationId}` : sql``}`;
  return rows.map(({ answers, sessions, ...r }) => ({
    ...r, utm: r.utm ?? {}, duration_min: w.duration_min, watch_s: watchedSeconds(sessions, from, to),
    custom_answers_filled: Object.values(answers ?? {}).filter(filled).length,
  }));
}

/** GHL-ready heat: the call-list tier (scoreLead, same rules), or no_show when the person never joined. */
export type Heat = Tier | 'no_show';

/**
 * The attendee.summary webhook body for one registration, flat (one level, strings and numbers), scored with the call
 * list's own scoreLead. Null when the registration is gone (erased). Phone is not stored, so it is not sent.
 */
export async function attendeeSummary(sql: Sql, tenantId: string, webinarId: string, registrationId: string, now: Date) {
  const [w] = await sql<Webinar[]>`select * from webinars where id = ${webinarId} and tenant_id = ${tenantId}`;
  if (!w) return null;
  const [s] = await loadSignals(sql, tenantId, w, now, registrationId);
  const [r] = await sql<{ source: string; created_at: Date }[]>`select source, created_at from registrations where id = ${registrationId}`;
  if (!s || !r) return null;
  const lead = scoreLead(s, langOf(undefined, w)!);
  const heat: Heat = lead.signals.attended ? lead.tier : 'no_show';
  const [first = '', ...rest] = s.name.trim().split(/\s+/);
  return {
    email: s.email, name: s.name, first_name: first, last_name: rest.join(' '),
    registration_id: s.registration_id, registered_at: r.created_at.toISOString(),
    webinar_id: w.id, webinar_title: w.title,
    attended: lead.signals.attended ? 'yes' : 'no', minutes_watched: Math.round(s.watch_s / 60), watch_pct: lead.signals.watch_pct,
    clicked_cta: lead.signals.cta_clicks > 0 ? 'yes' : 'no', cta_clicks: lead.signals.cta_clicks,
    heat, tag: `webinar-${heat.replace('_', '-')}`, score: lead.score, reasons: lead.reasons.map((x) => x.text).join('; '),
    registration_source: r.source,
    utm_source: s.utm.source ?? '', utm_medium: s.utm.medium ?? '', utm_campaign: s.utm.campaign ?? '',
    utm_term: s.utm.term ?? '', utm_content: s.utm.content ?? '',
  };
}

export function registerFollowups(app: Hono<Env>, ctx: AgenticCtx): void {
  const { sql, now } = ctx;
  const draftCols = () => sql`d.id, d.registration_id, d.webinar_id, d.subject, d.body, d.status, d.skip_reason, d.drafted_by,
    d.approved_by, d.approved_at, d.created_at, d.updated_at`;
  const webinarOf = async (c: Context<Env>) => {
    const id = c.req.param('id') ?? '';
    if (!UUID.test(id)) return undefined;
    const [w] = await sql<Webinar[]>`select * from webinars where id = ${id} and tenant_id = ${c.var.tenantId}`;
    return w;
  };
  const registrationOf = async (c: Context<Env>) => {
    const id = c.req.param('id') ?? '';
    if (!UUID.test(id)) return undefined;
    const [r] = await sql<{ id: string; webinar_id: string }[]>`select id, webinar_id from registrations where id = ${id} and tenant_id = ${c.var.tenantId}`;
    return r;
  };
  const draftOf = async (tenantId: string, registrationId: string) => {
    const [d] = await sql<Draft[]>`select ${draftCols()} from followup_drafts d where d.registration_id = ${registrationId} and d.tenant_id = ${tenantId}`;
    return d;
  };
  const who = (c: Context<Env>) => c.var.keyId ?? (c.var.actor === 'agent' ? 'agent' : 'session');

  app.get('/v1/webinars/:id/call-list', async (c) => {
    const w = await webinarOf(c);
    if (!w) return err(c, 404, 'not_found', 'Webinar not found');
    const lang = langOf(c.req.query('lang'), w);
    if (!lang) return err(c, 400, 'invalid_request', 'lang must be en or nl');
    const tiers = c.req.query('tier')?.split(',').map((t) => t.trim()).filter(Boolean);
    if (tiers && !tiers.every((t) => (TIERS as readonly string[]).includes(t))) return err(c, 400, 'invalid_request', 'tier must be hot, warm, cold or a comma list of them');
    const limitQ = c.req.query('limit');
    const limit = limitQ === undefined ? 100 : Number(limitQ);
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) return err(c, 400, 'invalid_request', 'limit must be an integer from 1 to 500');
    const at = now();
    const scored = scoreCallList(await loadSignals(sql, c.var.tenantId, w, at), lang);
    const counts: Record<Tier, number> = { hot: 0, warm: 0, cold: 0 };
    for (const s of scored) counts[s.tier]++;
    const data = scored.filter((s) => !tiers || tiers.includes(s.tier)).slice(0, limit);
    return c.json({ webinar_id: w.id, scored_at: at.toISOString(), weights_version: WEIGHTS_VERSION, lang, total: scored.length, counts, data });
  });

  app.get('/v1/registrations/:id/context', async (c) => {
    const reg = await registrationOf(c);
    if (!reg) return err(c, 404, 'not_found', 'Registration not found');
    const t = c.var.tenantId;
    const [w] = await sql<Webinar[]>`select * from webinars where id = ${reg.webinar_id} and tenant_id = ${t}`;
    const lang = langOf(c.req.query('lang'), w!);
    if (!lang) return err(c, 400, 'invalid_request', 'lang must be en or nl');
    const at = now();
    const [r] = await sql`
      select id, webinar_id, email, name, answers, utm, referrer, ref, ref_code, source, notify, consent_at, unsubscribed_at, created_at
      from registrations where id = ${reg.id} and tenant_id = ${t}`;
    // Offsets count from the moment the webinar went live, or its planned start when it never did.
    const [live] = await sql<{ at: Date }[]>`
      select created_at as at from live_events where webinar_id = ${w!.id} and tenant_id = ${t} and type = 'webinar.live' order by id limit 1`;
    const start = live?.at ?? w!.starts_at;
    const [sessions, funnel, chat, polls, outbox, suppressed, others, signals] = await Promise.all([
      sql<{ joined_at: Date; left_at: Date | null; seconds: number | null }[]>`
        select joined_at, left_at, seconds from attendance where registration_id = ${reg.id} and tenant_id = ${t} order by joined_at`,
      sql<{ type: string; data: Record<string, unknown>; created_at: Date }[]>`
        select type, data, created_at from funnel_events where registration_id = ${reg.id} and tenant_id = ${t} order by created_at, id`,
      sql<{ id: string; data: { text?: string; hidden?: boolean }; created_at: Date }[]>`
        select id::text, data, created_at from live_events
        where registration_id = ${reg.id} and tenant_id = ${t} and type = 'chat.message' and actor = 'viewer' order by id`,
      sql<{ poll_id: string; question: string; options: string[]; choices: number[]; created_at: Date }[]>`
        select p.id as poll_id, p.question, p.options, a.choices, a.created_at from poll_answers a join polls p on p.id = a.poll_id
        where a.registration_id = ${reg.id} and a.tenant_id = ${t} order by a.created_at`,
      sql<{ kind: string; status: string; send_at: Date; sent_at: Date | null; last_error: string | null }[]>`
        select kind, status, send_at, sent_at, last_error from mail_outbox where registration_id = ${reg.id} and tenant_id = ${t} order by send_at, kind`,
      sql<{ n: number }[]>`
        select count(*)::int as n from mail_suppressions where email = lower(${r!.email as string}) and (tenant_id is null or tenant_id = ${t})`,
      sql`
        select r.id as registration_id, r.webinar_id, w.title as webinar_title, w.starts_at, r.created_at,
               exists (select 1 from attendance a where a.registration_id = r.id) as attended
        from registrations r join webinars w on w.id = r.webinar_id and w.tenant_id = r.tenant_id
        where r.tenant_id = ${t} and lower(r.email) = lower(${r!.email as string}) and r.id <> ${reg.id} order by w.starts_at desc limit 50`,
      loadSignals(sql, t, w!, at, reg.id),
    ]);
    const score = scoreLead(signals[0]!, lang);
    const watchS = score.signals.watch_s;
    return c.json({
      registration: r,
      webinar: { id: w!.id, title: w!.page.title ?? w!.title, starts_at: w!.starts_at, duration_min: w!.duration_min, status: w!.status, ended_at: w!.ended_at, went_live_at: live?.at ?? null },
      sessions,
      watch: { seconds: watchS, minutes: Math.round(watchS / 60), pct: watchPct(watchS, w!.duration_min), duration_min: w!.duration_min, sessions: sessions.length },
      timeline: funnel.map((e) => ({ type: e.type, data: e.data, at: e.created_at, offset: offset(e.created_at, start) })),
      chat: chat.map((m) => ({ event_id: m.id, text: m.data.text ?? '', hidden: m.data.hidden === true, at: m.created_at, offset: offset(m.created_at, start) })),
      polls: polls.map((p) => ({ poll_id: p.poll_id, question: p.question, answers: p.choices.map((i) => p.options[i] ?? null).filter((x) => x !== null), at: p.created_at })),
      cta_clicks: funnel.filter((e) => e.type === 'cta_click').map((e) => ({ key: e.data.cta ?? null, at: e.created_at, offset: offset(e.created_at, start) })),
      score: { score: score.score, tier: score.tier, next_step: score.next_step, reasons: score.reasons, signals: score.signals, weights_version: WEIGHTS_VERSION, lang },
      mail: {
        emails_enabled: w!.emails_enabled, notify: r!.notify, unsubscribed: r!.unsubscribed_at !== null, suppressed: suppressed[0]!.n > 0,
        confirmation_sent: outbox.some((m) => m.kind === 'confirmation' && m.status === 'sent'),
        outbox, followup: (await draftOf(t, reg.id)) ?? null,
      },
      other_registrations: others,
    });
  });

  app.put('/v1/registrations/:id/followup', async (c) => {
    const reg = await registrationOf(c);
    if (!reg) return err(c, 404, 'not_found', 'Registration not found');
    const body = await parseBody(c, draftBody);
    if (!body.ok) return body.res;
    const { subject, body: text } = body.data;
    const t = c.var.tenantId;
    const d = await draftOf(t, reg.id);
    if (d && (d.status === 'queued' || d.status === 'sent')) return err(c, 409, 'already_sent', `This follow-up is already ${d.status}; it cannot change any more`);
    if (!d) {
      const [n] = await sql`insert into followup_drafts (tenant_id, webinar_id, registration_id, subject, body, drafted_by)
                            values (${t}, ${reg.webinar_id}, ${reg.id}, ${subject}, ${text}, ${who(c)})
                            on conflict (registration_id) do nothing returning id`;
      if (!n) return err(c, 409, 'conflict', 'Another request created this draft at the same time; try again');
      return c.json(await draftOf(t, reg.id), 201);
    }
    // Any content change takes the approval away: an admin approves exactly the text that goes out.
    const changed = d.subject !== subject || d.body !== text;
    const [u] = await sql`
      update followup_drafts set subject = ${subject}, body = ${text},
        drafted_by = ${changed ? who(c) : d.drafted_by},
        status = ${changed || d.status === 'skipped' ? 'draft' : d.status},
        skip_reason = ${changed || d.status === 'skipped' ? null : d.skip_reason},
        approved_by = ${changed ? null : d.approved_by}, approved_at = ${changed ? null : d.approved_at},
        updated_at = ${changed || d.status === 'skipped' ? sql`now()` : sql`updated_at`}
      where id = ${d.id} and tenant_id = ${t} and status not in ('queued', 'sent') returning id`;
    if (!u) return err(c, 409, 'already_sent', 'This follow-up was queued meanwhile; it cannot change any more');
    return c.json(await draftOf(t, reg.id));
  });

  app.post('/v1/registrations/:id/followup/approve', async (c) => {
    if (c.var.scope !== 'admin') return err(c, 403, 'insufficient_scope', 'Approving a follow-up needs an admin key or the host app', { required: 'admin', scope: c.var.scope });
    const reg = await registrationOf(c);
    if (!reg) return err(c, 404, 'not_found', 'Registration not found');
    const body = await parseBody(c, approveBody);
    if (!body.ok) return body.res;
    const t = c.var.tenantId;
    const d = await draftOf(t, reg.id);
    if (!d) return err(c, 404, 'not_found', 'This registration has no follow-up draft; create one with PUT /v1/registrations/{id}/followup');
    if (d.status === 'queued' || d.status === 'sent') return err(c, 409, 'already_sent', `This follow-up is already ${d.status}`);
    const expected = body.data?.expected_updated_at;
    if (expected && new Date(expected).getTime() !== d.updated_at.getTime()) {
      return err(c, 409, 'conflict', 'The draft changed after you looked at it; read it again before approving', { updated_at: d.updated_at });
    }
    if (d.status === 'approved') return c.json(d);
    // Approve exactly the content read above: a draft edited in between stays unapproved.
    const [u] = await sql`
      update followup_drafts set status = 'approved', approved_by = ${who(c)}, approved_at = now(), skip_reason = null, updated_at = now()
      where id = ${d.id} and tenant_id = ${t} and status = ${d.status} and subject = ${d.subject} and body = ${d.body} returning id`;
    if (!u) return err(c, 409, 'conflict', 'The draft changed while approving; read it again');
    return c.json(await draftOf(t, reg.id));
  });

  app.get('/v1/webinars/:id/followups', async (c) => {
    const w = await webinarOf(c);
    if (!w) return err(c, 404, 'not_found', 'Webinar not found');
    const status = c.req.query('status');
    if (status !== undefined && !(DRAFT_STATUSES as readonly string[]).includes(status)) return err(c, 400, 'invalid_request', `status must be one of ${DRAFT_STATUSES.join(', ')}`);
    const rows = await sql<(Draft & { email: string; name: string })[]>`
      select ${draftCols()}, r.email, r.name from followup_drafts d join registrations r on r.id = d.registration_id
      where d.webinar_id = ${w.id} and d.tenant_id = ${c.var.tenantId} order by d.created_at, d.id`;
    const counts = Object.fromEntries(DRAFT_STATUSES.map((s) => [s, rows.filter((d) => d.status === s).length]));
    return c.json({ webinar_id: w.id, counts, data: status ? rows.filter((d) => d.status === status) : rows });
  });

  app.post('/v1/webinars/:id/followups/send', async (c) => {
    const w = await webinarOf(c);
    if (!w) return err(c, 404, 'not_found', 'Webinar not found');
    const body = await parseBody(c, sendBody);
    if (!body.ok) return body.res;
    // A "thanks for joining" mail must never go out before or during the webinar (code review L6).
    if (w.status !== 'ended') return err(c, 409, 'not_ended', `Follow-ups can be sent once the webinar has ended (status ${w.status}); drafts and approvals can be prepared meanwhile`);
    const ids = body.data?.registration_ids ? [...new Set(body.data.registration_ids.map((x) => x.toLowerCase()))] : undefined;
    const t = c.var.tenantId;
    const at = now();
    type Result = { registration_id: string; status: 'queued' | 'skipped'; reason?: string };
    const results = await sql.begin(async (tx) => {
      // Only drafts of this webinar whose registration is of this webinar and tenant: never anyone else's address.
      const drafts = await tx<{ id: string; registration_id: string; status: string; notify: boolean; unsubscribed: boolean; suppressed: boolean }[]>`
        select d.id, d.registration_id, d.status, r.notify, r.unsubscribed_at is not null as unsubscribed,
               exists (select 1 from mail_suppressions s where s.email = lower(r.email) and (s.tenant_id is null or s.tenant_id = r.tenant_id)) as suppressed
        from followup_drafts d join registrations r on r.id = d.registration_id and r.tenant_id = d.tenant_id and r.webinar_id = d.webinar_id
        where d.webinar_id = ${w.id} and d.tenant_id = ${t} ${ids ? tx`and d.registration_id in ${tx(ids)}` : tx`and d.status = 'approved'`}
        order by d.created_at, d.id for update of d`;
      const out: Result[] = [];
      const found = new Set(drafts.map((d) => d.registration_id));
      for (const id of ids ?? []) if (!found.has(id)) out.push({ registration_id: id, status: 'skipped', reason: 'no_draft' });
      for (const d of drafts) {
        const skip = (reason: string) => out.push({ registration_id: d.registration_id, status: 'skipped', reason });
        if (d.status === 'queued' || d.status === 'sent') { skip('already_sent'); continue; }
        if (d.status !== 'approved') { skip('not_approved'); continue; }
        if (!w.emails_enabled) { skip('emails_disabled'); continue; } // the draft stays approved: mails can be switched on
        const why = !d.notify ? 'notify_off' : d.unsubscribed ? 'unsubscribed' : d.suppressed ? 'suppressed' : null;
        if (why) {
          await tx`update followup_drafts set status = 'skipped', skip_reason = ${why}, updated_at = now() where id = ${d.id}`;
          skip(why);
          continue;
        }
        // One follow-up mail row per registration (unique registration_id, kind): a skipped or failed one is reused.
        const [m] = await tx<{ id: string }[]>`
          insert into mail_outbox (tenant_id, registration_id, kind, send_at, next_attempt_at, meta)
          values (${t}, ${d.registration_id}, 'followup', ${at}, ${at}, ${tx.json({ draft_id: d.id })})
          on conflict (registration_id, kind) do update
            set status = 'pending', send_at = excluded.send_at, next_attempt_at = excluded.next_attempt_at, attempts = 0,
                last_error = null, provider_id = null, sent_at = null, meta = excluded.meta
            where mail_outbox.status in ('skipped', 'failed')
          returning id`;
        if (!m) { skip('already_sent'); continue; }
        await tx`update followup_drafts set status = 'queued', outbox_id = ${m.id}, skip_reason = null, updated_at = now() where id = ${d.id}`;
        out.push({ registration_id: d.registration_id, status: 'queued' });
      }
      return out;
    });
    return c.json({
      webinar_id: w.id, queued: results.filter((r) => r.status === 'queued').length,
      skipped: results.filter((r) => r.status === 'skipped').length, results,
    });
  });
}

type Draft = {
  id: string; registration_id: string; webinar_id: string; subject: string; body: string; status: (typeof DRAFT_STATUSES)[number];
  skip_reason: string | null; drafted_by: string; approved_by: string | null; approved_at: Date | null; created_at: Date; updated_at: Date;
};
