import type { Context, Hono } from 'hono';
import { z } from 'zod';
import type { TransactionSql } from 'postgres';
import type { Sql } from './db.js';

type Q = Sql | TransactionSql; // works inside sql.begin() too
import { err, type Env } from './http.js';
import { UUID, type Config } from './app.js';
import { clientIpOf, limiter } from './embed.js';
import { renderGonePage } from './mail-templates.js';
import { billingOk } from './plans.js';
import type { Source, WebinarRow } from './page.js';
import { errorPage, pageHeaders } from './errors.js';

// ---------- source (utm, ref, referrer) ----------

export const UTM_KEYS = ['source', 'medium', 'campaign', 'content', 'term'] as const;
const REF = /^[A-Za-z0-9_-]{1,64}$/;
const httpUrl = (s: string) => { try { return ['http:', 'https:'].includes(new URL(s).protocol); } catch { return false; } };

/** JSON body fields for the API and the public API. Strict: a bad value is a 400 the caller can fix. */
export const sourceFields = {
  utm: z.object(Object.fromEntries(UTM_KEYS.map((k) => [k, z.string().trim().min(1).max(200)])) as Record<(typeof UTM_KEYS)[number], z.ZodString>)
    .partial().strict().optional(),
  ref: z.string().regex(REF, 'letters, digits, _ and -, max 64').optional(),
  referrer: z.string().max(500).refine(httpUrl, 'must be an http(s) URL').optional(),
};
export const answersField = z.record(z.string(), z.unknown()).optional();

/**
 * From a query string or form post: lenient, because ad and newsletter links carry messy values.
 * Anything that does not fit is dropped instead of failing the page.
 */
export function sourceFrom(get: (k: string) => string | undefined, referrerHeader?: string): Source {
  const utm: Record<string, string> = {};
  for (const k of UTM_KEYS) {
    const v = get(`utm_${k}`)?.trim();
    if (v) utm[k] = v.slice(0, 200);
  }
  const ref = get('ref')?.trim();
  const referrer = (get('referrer') ?? referrerHeader)?.trim().slice(0, 500);
  return { utm, ref: ref && REF.test(ref) ? ref : undefined, referrer: referrer && httpUrl(referrer) ? referrer : undefined };
}

// ---------- events ----------

export type FunnelType = 'page_view' | 'registered' | 'joined' | 'left' | 'watched' | 'cta_click' | 'calendar' | 'replay_view' | 'replay_watched';
type Reg = { id: string; tenant_id: string; webinar_id: string; utm?: Record<string, string>; ref?: string | null };

/** Registration-bound event: carries the registration's utm_source and ref, so breakdowns need no join. */
export const trackReg = (sql: Q, r: Reg, type: FunnelType, data: Record<string, unknown> = {}) =>
  sql`insert into funnel_events (tenant_id, webinar_id, registration_id, type, data)
      values (${r.tenant_id}, ${r.webinar_id}, ${r.id}, ${type},
              ${sql.json({ ...data, utm_source: r.utm?.source ?? null, ref: r.ref ?? null } as never)})`;

export const trackView = (sql: Sql, w: Pick<WebinarRow, 'id' | 'tenant_id'>, s: Source, surface: 'hosted' | 'embed') =>
  sql`insert into funnel_events (tenant_id, webinar_id, type, data)
      values (${w.tenant_id}, ${w.id}, 'page_view', ${sql.json({ surface, utm_source: s.utm.source ?? null, ref: s.ref ?? null, referrer: s.referrer ?? null } as never)})`;

/**
 * Watched buckets: 25/50/75/100 % of the planned duration, from closed attendance sessions.
 * Called whenever sessions close (participant_left, room_finished, POST /end); the unique index makes it idempotent.
 */
export const recordWatched = (sql: Q, webinarId: string) => sql`
  insert into funnel_events (tenant_id, webinar_id, registration_id, type, data)
  select r.tenant_id, r.webinar_id, r.id, 'watched',
         jsonb_build_object('pct', b.pct, 'seconds', a.s, 'utm_source', r.utm->>'source', 'ref', r.ref)
  from (select registration_id, sum(seconds)::int as s from attendance
        where webinar_id = ${webinarId} and seconds is not null group by registration_id) a
  join registrations r on r.id = a.registration_id
  join webinars w on w.id = r.webinar_id and w.tenant_id = r.tenant_id
  cross join (values (25), (50), (75), (100)) as b(pct)
  where a.s * 100 >= w.duration_min * 60 * b.pct
  on conflict do nothing`;

// ---------- routes ----------

const STEPS = ['page_view', 'registered', 'joined', 'watched_50', 'cta_click'] as const;
type Counts = Record<(typeof STEPS)[number], number>;
const zero = (): Counts => ({ page_view: 0, registered: 0, joined: 0, watched_50: 0, cta_click: 0 });
const ANON_CLICK_MAX = 30; // anonymous CTA clicks logged per address per webinar per 10 minutes; more still redirect
const ANON_CLICK_WINDOW_MS = 10 * 60_000;
const rate = (n: number, d: number) => (d ? Math.round((n / d) * 1000) / 1000 : null);

export function registerFunnel(app: Hono<Env>, sql: Sql, cfg: Pick<Config, 'publicUrl' | 'trustProxy'>, deps: { now?: () => Date }) {
  const anonClicks = limiter(ANON_CLICK_MAX, ANON_CLICK_WINDOW_MS);
  const owned = async (c: Context<Env>) => {
    const id = c.req.param('id') ?? '';
    if (!UUID.test(id)) return undefined;
    const [w] = await sql<WebinarRow[]>`select * from webinars where id = ${id} and tenant_id = ${c.var.tenantId}`;
    return w;
  };

  app.get('/v1/webinars/:id/funnel', async (c) => {
    const w = await owned(c);
    if (!w) return err(c, 404, 'not_found', 'Webinar not found');
    // Page views count every view; the other steps count people (distinct registrations).
    const rows = await sql<{ step: string; utm_source: string | null; ref: string | null; n: number }[]>`
      select step, utm_source, ref, (case when step = 'page_view' then count(*) else count(distinct registration_id) end)::int as n
      from (select case when type = 'watched' then (case when (data->>'pct')::int >= 50 then 'watched_50' end) else type end as step,
                   data->>'utm_source' as utm_source, data->>'ref' as ref, registration_id
            from funnel_events where webinar_id = ${w.id} and tenant_id = ${c.var.tenantId}) e
      where step in ${sql([...STEPS])}
      group by step, utm_source, ref`;
    const total = zero();
    const bySource = new Map<string, Counts>(), byRef = new Map<string, Counts>();
    for (const r of rows) {
      const s = r.step as keyof Counts;
      total[s] += r.n;
      for (const [map, k] of [[bySource, r.utm_source ?? ''], [byRef, r.ref ?? '']] as const) {
        if (!map.has(k)) map.set(k, zero());
        map.get(k)![s] += r.n;
      }
    }
    // A ref that is a registrant's own share code is a referral: name who brought them.
    const refs = [...byRef.keys()].filter(Boolean);
    const owners = new Map((refs.length ? await sql<{ ref_code: string; id: string; email: string }[]>`
      select ref_code, id, email from registrations where webinar_id = ${w.id} and tenant_id = ${c.var.tenantId} and ref_code in ${sql(refs)}` : [])
      .map((o) => [o.ref_code, o]));
    const list = <K extends string>(map: Map<string, Counts>, key: K, extra: (k: string) => object = () => ({})) =>
      [...map].map(([k, v]) => ({ [key]: k || null, ...extra(k), ...v })).sort((a, b) => b.registered - a.registered || b.page_view - a.page_view);
    // Replay: people who pressed play, how far they got (25/50/75/100 % actually played) and CTA clicks on the replay page.
    const [rp] = await sql<Record<string, number>[]>`
      select count(distinct registration_id) filter (where type = 'replay_view')::int as replay_view,
             count(*) filter (where type = 'replay_view' and registration_id is null)::int as anonymous_views,
             count(*) filter (where type = 'replay_watched' and data->>'pct' = '25')::int as replay_watched_25,
             count(*) filter (where type = 'replay_watched' and data->>'pct' = '50')::int as replay_watched_50,
             count(*) filter (where type = 'replay_watched' and data->>'pct' = '75')::int as replay_watched_75,
             count(*) filter (where type = 'replay_watched' and data->>'pct' = '100')::int as replay_watched_100,
             count(distinct coalesce(registration_id::text, id::text)) filter (where type = 'cta_click' and data->>'surface' = 'replay')::int as replay_cta_click
      from funnel_events where webinar_id = ${w.id} and tenant_id = ${c.var.tenantId}`;
    const RSTEPS = ['replay_view', 'replay_watched_25', 'replay_watched_50', 'replay_watched_75', 'replay_watched_100', 'replay_cta_click'] as const;
    return c.json({
      webinar_id: w.id,
      replay_steps: RSTEPS.map((step, i) => ({ step, count: rp![step]!, conversion_from_previous: i ? rate(rp![step]!, rp![RSTEPS[i - 1]!]!) : rate(rp!.replay_view!, total.registered) })),
      replay_anonymous_views: rp!.anonymous_views,
      steps: STEPS.map((step, i) => ({
        step, count: total[step],
        conversion_from_previous: i ? rate(total[step], total[STEPS[i - 1]!]) : null,
        conversion_from_views: i ? rate(total[step], total.page_view) : null,
      })),
      by_utm_source: list(bySource, 'utm_source'),
      by_ref: list(byRef, 'ref', (k) => {
        const o = owners.get(k);
        return o ? { referred_by: { registration_id: o.id, email: o.email } } : {};
      }),
    });
  });

  app.get('/v1/registrations/:id/timeline', async (c) => {
    const id = c.req.param('id');
    const [r] = UUID.test(id) ? await sql`
      select id, webinar_id, email, name, answers, utm, referrer, ref, ref_code, source, created_at from registrations
      where id = ${id} and tenant_id = ${c.var.tenantId}` : [];
    if (!r) return err(c, 404, 'not_found', 'Registration not found');
    const events = await sql`
      select type, data, created_at from funnel_events
      where registration_id = ${r.id} and tenant_id = ${c.var.tenantId} order by created_at, id`;
    const [ref] = await sql<{ n: number }[]>`
      select count(*)::int as n from registrations where webinar_id = ${r.webinar_id} and ref = ${r.ref_code}`;
    const [watch] = await sql<{ s: number }[]>`
      select coalesce(sum(coalesce(seconds, extract(epoch from ${deps.now?.() ?? new Date()} - joined_at)::int)), 0)::int as s
      from attendance where registration_id = ${r.id}`;
    return c.json({ registration: r, seconds_watched: watch!.s, referrals: ref!.n, events });
  });

  // CTA click: log, then 302 to the URL configured on the webinar. The target never comes from the
  // request, so this cannot be used as an open redirect.
  app.get('/c/:id/:key', async (c) => {
    const id = c.req.param('id'), key = c.req.param('key');
    const [w] = UUID.test(id) ? await sql<(WebinarRow & { tenant_name: string; billing_status: string; past_due_since: Date | null })[]>`
      select w.*, t.name as tenant_name, t.billing_status, t.past_due_since from webinars w join tenants t on t.id = w.tenant_id where w.id = ${id} and t.deletion_requested_at is null` : [];
    const cta = w?.page.ctas?.find((x) => x.key === key);
    if (!w || !cta) return errorPage(c, 404, 'link_not_found', w?.page.language);
    // Billing gate, like the public pages: no redirect and nothing logged for a tenant without an active subscription.
    // Deleted tenants were a 404 above (deletion before billing). Same safe headers as the branded error pages.
    if (!billingOk(w, deps.now?.() ?? new Date())) {
      pageHeaders(c);
      return c.html(renderGonePage(w.page.language, w.page.title ?? w.title, w.tenant_name), 410);
    }
    const token = c.req.query('r');
    const [reg] = token && UUID.test(token) ? await sql<Reg[]>`
      select id, tenant_id, webinar_id, utm, ref from registrations where join_token = ${token} and webinar_id = ${w.id}` : [];
    const surface = c.req.query('s') === 'replay' ? { surface: 'replay' } : {};
    if (reg) await trackReg(sql, reg, 'cta_click', { cta: cta.key, ...surface });
    else {
      // Without a registration anyone can call this URL in a loop: log a bounded number per address, always redirect.
      const k = `${clientIpOf(c, cfg.trustProxy)}|${w.id}`;
      if (!anonClicks.over(k)) {
        anonClicks.hit(k);
        await sql`insert into funnel_events (tenant_id, webinar_id, type, data) values (${w.tenant_id}, ${w.id}, 'cta_click', ${sql.json({ cta: cta.key, ...surface } as never)})`;
      }
    }
    c.header('Cache-Control', 'no-store');
    c.header('Referrer-Policy', 'no-referrer'); // the personal token is in this URL
    const target = cta.url.startsWith('/') ? (cfg.publicUrl ?? new URL(c.req.url).origin) + cta.url : cta.url;
    return c.redirect(target, 302);
  });
}
