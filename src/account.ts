import type { Hono } from 'hono';
import type { AgenticCtx } from './agentic.js';
import type { Env } from './http.js';
import { redactUrl } from './webhooks.js';
import {
  DEFAULT_MAX_CONCURRENT_VIEWERS, PLAN_MAX_VIEWERS, apiRegDailyCap, badgeOn, billingOk, canHideBadge, mailDailyCap, maxViewersFor,
  refundableUntil, type Plan,
} from './plans.js';

import { scheduleOf } from './mail-schedule.js';

const PROBE_TIMEOUT_MS = 5000;

/** GET /v1/tenant (account summary) and GET /v1/health (tenant view). Owner: WPB (PLAN.md section 7). */
export function registerAccount(app: Hono<Env>, ctx: AgenticCtx): void {
  const { sql, cfg, rooms } = ctx;

  app.get('/v1/tenant', async (c) => {
    const t = c.var.tenantId;
    const [row] = await sql<{
      name: string; created_at: Date; plan: Plan | null; billing_status: string; paid_at: Date | null; refunded_at: Date | null;
      past_due_since: Date | null; stripe_customer_id: string | null; hide_badge: boolean; assistant_name: string | null;
      publishable_key: string; allowed_origins: string[]; billing_email: string | null; regs_24h: number;
      mail_from_name: string | null; mail_reply_to: string | null; mail_footer: string | null; mail_schedule: unknown; page_defaults: unknown;
    }[]>`
      select name, created_at, mail_from_name, mail_reply_to, mail_footer, mail_schedule, page_defaults, plan, billing_status, paid_at, refunded_at, past_due_since, stripe_customer_id, hide_badge,
             assistant_name, publishable_key, allowed_origins, billing_email,
             (select count(*)::int from registrations where tenant_id = ${t} and source = 'api' and created_at > now() - interval '24 hours') as regs_24h
      from tenants where id = ${t}`;
    const r = row!;
    const server = cfg.maxConcurrentViewers ?? DEFAULT_MAX_CONCURRENT_VIEWERS;
    return c.json({
      tenant_id: t, name: r.name, created_at: r.created_at, plan: r.plan, account_email: r.billing_email,
      billing: {
        status: r.billing_status, ok: billingOk(r, ctx.now()), paid_at: r.paid_at, refunded_at: r.refunded_at, past_due_since: r.past_due_since,
        refundable_until: r.paid_at ? refundableUntil(r.paid_at) : null, portal_available: Boolean(r.stripe_customer_id && cfg.stripe),
      },
      hide_badge: r.hide_badge, badge: badgeOn(r), can_hide_badge: canHideBadge(r.plan),
      // Settings > General and Email. The sending address is always ours; mail_from_name is only its display name.
      mail_from_name: r.mail_from_name, mail_reply_to: r.mail_reply_to, mail_footer: r.mail_footer,
      mail_schedule: scheduleOf(r.mail_schedule), page_defaults: r.page_defaults,
      assistant_name: r.assistant_name, // null: the live chat labels AI messages "Assistant" ("Assistent" in Dutch)
      publishable_key: r.publishable_key, allowed_origins: r.allowed_origins,
      caps: {
        max_viewers: maxViewersFor(r.plan, cfg.planMaxViewers ?? PLAN_MAX_VIEWERS, server), server_max_viewers: server,
        api_registrations_per_day: apiRegDailyCap(r.plan), api_registrations_last_24h: r.regs_24h, mails_per_day: mailDailyCap(r.plan),
      },
      // The credential of this call. Host app sessions have no key id.
      key: { id: c.var.keyId, scope: c.var.scope, mode: c.var.keyMode, actor: c.var.actor },
    });
  });

  // Like /health/deep, but only this tenant's data: own outbox, own webhooks, own live webinars. Always 200; read `ok`.
  app.get('/v1/health', async (c) => {
    const t = c.var.tenantId, now = ctx.now();
    const timed = <T>(p: Promise<T>) => Promise.race([p, new Promise<never>((_, no) => setTimeout(() => no(new Error('timeout after 5 s')), PROBE_TIMEOUT_MS).unref())]);
    const probe = async <T>(fn: () => Promise<T>) => {
      const s = Date.now();
      try { return { ok: true, ms: Date.now() - s, value: await timed(fn()) }; } catch (e) { return { ok: false, ms: Date.now() - s, error: String((e as Error).message ?? e), value: undefined }; }
    };
    const db = await probe(() => sql`select 1`);
    const livekit = await probe(async () => (rooms.listRooms ? (await rooms.listRooms()).length : 0));
    const outbox = await probe(async () => (await sql<{ failed_24h: number; backlog: number }[]>`
      select count(*) filter (where status = 'failed' and next_attempt_at > ${now}::timestamptz - interval '24 hours')::int as failed_24h,
             count(*) filter (where status = 'pending' and next_attempt_at < ${now}::timestamptz - interval '10 minutes')::int as backlog
      from mail_outbox where tenant_id = ${t}`)[0]!);
    const webhooks = await probe(() => sql<{ id: string; url: string; consecutive_failures: number; disabled_at: Date | null }[]>`
      select id, url, consecutive_failures, disabled_at from webhooks
      where tenant_id = ${t} and (consecutive_failures > 0 or disabled_at is not null) order by created_at`);
    const live = await probe(() => sql<{ id: string; title: string; paused_at: Date | null; host_track_at: Date | null }[]>`
      select id, title, paused_at, host_track_at from webinars where tenant_id = ${t} and status = 'live' order by starts_at`);
    const webinars = (live.value ?? []).map((w) => {
      const missing = w.host_track_at ? Math.round((now.getTime() - w.host_track_at.getTime()) / 1000) : null;
      return { id: w.id, title: w.title, paused_at: w.paused_at, host_track_missing_s: missing, ok: !w.paused_at && missing !== null && missing <= 60 };
    });
    const checks = {
      db: { ok: db.ok, ms: db.ms, error: db.error },
      livekit: { ok: livekit.ok, ms: livekit.ms, error: livekit.error },
      outbox: { ok: outbox.ok && outbox.value!.failed_24h === 0 && outbox.value!.backlog === 0, ...outbox.value, error: outbox.error },
      // Only admin callers see the full URL (it may hold the receiver's token); others get the origin.
      webhooks: {
        ok: webhooks.ok && (webhooks.value ?? []).length === 0, error: webhooks.error,
        failing: (webhooks.value ?? []).map((h) => (c.var.scope === 'admin' ? h : { ...h, url: redactUrl(h.url), url_redacted: true })),
      },
    };
    const ok = Object.values(checks).every((x) => x.ok) && live.ok && webinars.every((w) => w.ok);
    return c.json({ ok, at: now.toISOString(), checks, live: webinars });
  });
}
