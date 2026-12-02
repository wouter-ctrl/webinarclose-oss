import type { Context, Hono, MiddlewareHandler } from 'hono';
import { serveStatic } from '@hono/node-server/serve-static';
import { getConnInfo } from '@hono/node-server/conninfo';
import { z } from 'zod';
import type { Sql } from './db.js';
import { err, errorLog, invalid, parseBody, type Env } from './http.js';
import { mintViewerToken, isUniqueViolation, withRefCodeRetry, SLUG, UUID, type Config } from './app.js';
import {
  DEFAULT_BRAND, copyFor, googleCalendarUrl, ics, mergePage, pagePatch, renderJoin, renderRegistrationPage, renderReplay, replayOpen, replaySettings, replayUntil,
  resolveFields, textOn, validateAnswers, type FormState, type JoinState, type Links, type Person, type ReplayState, type Source, type WebinarRow,
} from './page.js';
import { HLS_SCRIPT, HLS_SRC, readyRecording, replayGoneAt, replayGoneSql } from './replays.js';
import { mediaOrigin } from './storage.js';
import { answersField, sourceFields, sourceFrom, trackReg, trackView } from './funnel.js';
import { enqueueRegistration, requeueConfirmation } from './mail.js';
import { renderGonePage, renderUnsubscribePage } from './mail-templates.js';
import { badgeOn, billingOk, canHideBadge, type Plan } from './plans.js';
import { errorPage } from './errors.js';
import { applySchedule, fromName, mailFooter, mailSchedule, replyTo, sameTimeReminders, scheduleOf } from './mail-schedule.js';
import { pageDefaults } from './page.js';

// Pinned livekit-client, served by us (no CDN that can be down or blocked by a corporate proxy).
// Same bytes as npm livekit-client@2.25.0 dist/livekit-client.umd.js; SRI still guards the file. test/embed.test.ts checks the hash.
export const LIVEKIT_SRC = '/assets/vendor/livekit-client-2.25.0.umd.js';
export const LIVEKIT_SRI = 'sha384-eouj+XYEvNyK57uIXG6Mm8ezzAFObb0/f4uMNWsZdQT2cghns/Mvq7QWCnzv6T/B';
export const LIVEKIT_SCRIPT = `<script src="${LIVEKIT_SRC}" integrity="${LIVEKIT_SRI}" defer></script>`;
/** script-src of every HTML page: our own files, plus exact external script URLs if a feature ever needs one. */
export const SCRIPT_SOURCES: string[] = ["'self'"];

const RATE_MAX = 5;
const RATE_WINDOW_MS = 10 * 60_000;
const REPEAT_MAX = 3;
const REPEAT_WINDOW_MS = 60 * 60_000;
const STARTS_SOON_MS = 15 * 60_000;
const LIMITER_KEYS = 50_000; // memory cap per limiter; the least recently hit keys go first
export const DEFAULT_PUBLIC_DAILY_CAP = 5_000;

/** Rate-limit key for an address. IPv6 by /64: one host usually owns a whole /64, so a full address is free to rotate. */
export function ipKey(addr: string): string {
  const v4 = /^(?:::ffff:)?(\d+\.\d+\.\d+\.\d+)$/i.exec(addr);
  if (v4) return v4[1]!;
  if (!addr.includes(':')) return addr;
  const [head, tail] = addr.split('%')[0]!.toLowerCase().split('::') as [string, string | undefined];
  const left = head ? head.split(':') : [], right = tail ? tail.split(':') : [];
  const groups = tail === undefined ? left : [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right];
  return `${groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, '')).join(':')}::/64`;
}

const origin = z.string().max(200).refine((s) => {
  try {
    const u = new URL(s);
    return u.origin === s && (u.protocol === 'https:' || (u.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(u.hostname)));
  } catch { return false; }
}, 'must be an exact origin like https://www.example.com (no path, no trailing slash)');
const tenantPatch = z.object({
  hide_badge: z.boolean(),
  assistant_name: z.string().trim().min(1).max(40).nullable(), // label of AI messages in the live chat; null = "Assistant"
  allowed_origins: z.array(origin).max(20), // same as PUT /v1/embed
  // Settings (host app round 2). name: the company name in mails and pages. null resets a setting.
  name: z.string().trim().min(1).max(100).refine((x) => !/[\u0000-\u001f\u007f]/.test(x), 'one line, no control characters'),
  mail_from_name: fromName.nullable(), mail_reply_to: replyTo.nullable(), mail_footer: mailFooter.nullable(),
  mail_schedule: mailSchedule.nullable(), // default for new webinars; null = 24 h, 1 h and at the start
  page_defaults: pageDefaults.nullable(), // logo_url, brand_color, language, timezone for new webinars
}).partial().strict()
  .refine((b) => Object.keys(b).length > 0, 'give at least one setting');
/** Settings as GET /v1/tenant and PATCH /v1/tenant answer them. */
export const TENANT_SETTINGS = ['name', 'mail_from_name', 'mail_reply_to', 'mail_footer', 'mail_schedule', 'page_defaults'] as const;
const embedSettings = z.object({ allowed_origins: z.array(origin).max(20) }).strict();

const publicRegistration = z.object({
  name: z.string().trim().min(1).max(200),
  email: z.email().max(320).transform((e) => e.toLowerCase()),
  consent: z.boolean().optional(),
  website: z.string().max(0).optional(), // honeypot from embed.js; a filled one never reaches this schema
  answers: answersField,
  ...sourceFields,
}).strict();
const VIEW_MAX = 30; // page views logged per address per webinar per 10 minutes; more are served but not counted

type PublicWebinar = WebinarRow & { publishable_key: string; allowed_origins: string[]; tenant_name?: string; billing_status: string; past_due_since: Date | null; replay_expired_at?: Date | null };

/** Client address for rate limits. Behind our own proxy the last X-Forwarded-For hop is the one it appended; earlier entries are client-supplied. */
export function clientIpOf(c: Context, trustProxy?: boolean): string {
  if (trustProxy) {
    const hop = c.req.header('x-forwarded-for')?.split(',').at(-1)?.trim();
    if (hop) return ipKey(hop);
  }
  try { return ipKey(getConnInfo(c).remote.address ?? 'unknown'); } catch { return 'unknown'; }
}

// shortcut: in-memory, per process, lost on restart and not shared between instances;
// move to Postgres or Redis when more than one API process serves public traffic.
export const limiter = (max: number, windowMs: number, cap = LIMITER_KEYS) => {
  const hits = new Map<string, number[]>(); // insertion order = least recently hit first
  const recent = (key: string) => (hits.get(key) ?? []).filter((x) => Date.now() - x < windowMs);
  return {
    over: (key: string) => recent(key).length >= max,
    hit: (key: string) => {
      const r = [...recent(key), Date.now()];
      hits.delete(key);
      // Under a flood drop the stalest keys, never everyone's (a clear() would reset the attacker too).
      while (hits.size >= cap) hits.delete(hits.keys().next().value!);
      hits.set(key, r);
    },
    size: () => hits.size,
  };
};

export function registerEmbed(app: Hono<Env>, sql: Sql, cfg: Config, deps: { now?: () => Date }) {
  const now = deps.now ?? (() => new Date());
  const base = (c: Context) => cfg.publicUrl ?? new URL(c.req.url).origin;
  const absolute = (c: Context) => (p: string) => (p.startsWith('/') ? base(c) + p : p);
  const lk = new URL(cfg.livekitUrl);
  const lkOrigins = [`${lk.protocol}//${lk.host}`, `${lk.protocol.replace('ws', 'http')}//${lk.host}`].join(' ');

  const general = limiter(RATE_MAX, RATE_WINDOW_MS);
  const views = limiter(VIEW_MAX, RATE_WINDOW_MS);
  /** Logs a page view; never fails the page. */
  const view = async (c: Context, w: WebinarRow, s: Source, surface: 'hosted' | 'embed') => {
    const k = `${clientIp(c)}|${w.id}`;
    if (views.over(k)) return;
    views.hit(k);
    await trackView(sql, w, s, surface).catch((e) => console.error('page_view not logged', ...errorLog(e)));
  };
  // Email enumeration guard: a known email answers differently from a new one (the new one gets its link
  // straight away). After REPEAT_MAX known emails from one address, that address is locked out of the
  // webinar for an hour for every email, so the lock itself tells nothing about the next email tried.
  const repeats = limiter(REPEAT_MAX, REPEAT_WINDOW_MS);
  // Per email: at most REPEAT_MAX re-sent confirmations an hour, whoever asks (no mail bombing an inbox).
  const resends = limiter(REPEAT_MAX, REPEAT_WINDOW_MS);
  /** True when this address may not register for this webinar right now. Counts the attempt. */
  const rateLimited = (key: string) => {
    if (repeats.over(key) || general.over(key)) return true;
    general.hit(key);
    return false;
  };
  const clientIp = (c: Context) => clientIpOf(c, cfg.trustProxy);

  const links = (c: Context, w: WebinarRow, reg?: { id: string; join_token: string; ref_code?: string }): Links => {
    const page = `/w/${w.slug}`;
    if (!reg) return { page };
    const join = `${base(c)}/w/${w.slug}/join?r=${reg.join_token}`;
    return {
      page, join, ics: `${base(c)}/public/v1/registrations/${reg.id}.ics`, gcal: googleCalendarUrl(w, join),
      share: w.page.share && reg.ref_code ? `${base(c)}/w/${w.slug}?ref=${reg.ref_code}` : undefined,
      // Only the first CTA is the thank-you next step; slice 6 places the others in the player.
      ctas: (w.page.ctas ?? []).slice(0, 1).map((x) => ({ label: x.label, href: `${base(c)}/c/${w.id}/${x.key}?r=${reg.join_token}` })),
      replay: replayOpen(w, now()) ? `${base(c)}/w/${w.slug}/replay?r=${reg.join_token}` : undefined,
    };
  };

  // Replay pages also load hls.js (exact file) and media from the bucket origin (presigned redirects).
  const media = cfg.storage ? mediaOrigin(cfg.storage) : '';
  const csp = (ancestors: string[], replay = false) => [
    "default-src 'self'", `script-src ${[...SCRIPT_SOURCES, ...(replay ? [HLS_SRC] : [])].join(' ')}`, "style-src 'self' 'unsafe-inline'",
    `img-src 'self' https: data:${replay && media ? ` ${media}` : ''}`, `connect-src 'self' ${replay ? media : lkOrigins}`.trim(),
    `media-src 'self' blob:${replay && media ? ` ${media}` : ''}`, "object-src 'none'", "base-uri 'none'",
    `frame-ancestors ${ancestors.length ? ancestors.join(' ') : "'none'"}`,
  ].join('; ');
  const htmlPage = (c: Context, body: string, ancestors: string[], status: 200 | 400 | 404 | 410 | 429 = 200, personal = false, replay = false) => {
    c.header('Content-Security-Policy', csp(ancestors, replay));
    c.header('X-Content-Type-Options', 'nosniff');
    // Personal pages carry the registration token in the URL: never cache them or send it on as a referrer.
    c.header('Referrer-Policy', personal ? 'no-referrer' : 'strict-origin-when-cross-origin');
    c.header('Cache-Control', personal ? 'no-store' : 'no-cache');
    if (personal) c.header('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    return c.html(body, status);
  };

  /** Public registrations for this webinar in the last 24 h are at the cap (spam or a runaway script). */
  const overDailyCap = async (w: WebinarRow) => {
    const [r] = await sql<{ n: number }[]>`select count(*)::int as n from registrations
      where webinar_id = ${w.id} and source = 'public' and created_at > now() - interval '24 hours'`; // db clock, like created_at
    return r!.n >= (cfg.publicDailyCap ?? DEFAULT_PUBLIC_DAILY_CAP);
  };

  /** What a public caller learns: the link now, "check your inbox", or (no mail will come) "use your link or ask the host". */
  type Outcome = { kind: 'link'; reg: { id: string; join_token: string; ref_code: string } } | { kind: 'inbox' } | { kind: 'no_mail' };

  const insertRegistration = async (w: WebinarRow & { link_delivery?: string }, b: z.infer<typeof publicRegistration> & { answers: Record<string, unknown> }, rateKey: string, surface: 'hosted' | 'embed'): Promise<Outcome> => {
    // Idempotent on (webinar, email). Public callers never overwrite the stored name.
    // An existing registration never gets its link back in the response (whoever knows an email could
    // read it): the confirmation mail with the link is sent again instead.
    // Answers and source are first touch too: a repeat cannot change what the registrant gave.
    const [r] = await withRefCodeRetry((refCode) => sql<{ id: string; tenant_id: string; webinar_id: string; join_token: string; notify: boolean; utm: Record<string, string>; ref: string | null; ref_code: string; created: boolean }[]>`
      insert into registrations (tenant_id, webinar_id, email, name, consent_at, source, answers, utm, ref, referrer, ref_code)
      values (${w.tenant_id}, ${w.id}, ${b.email}, ${b.name}, ${b.consent ? now() : null}, 'public',
              ${sql.json(b.answers as never)}, ${sql.json((b.utm ?? {}) as never)}, ${b.ref ?? null}, ${b.referrer ?? null}, ${refCode ?? sql`default`})
      on conflict (webinar_id, email) do update set consent_at = coalesce(registrations.consent_at, excluded.consent_at)
      returning id, tenant_id, webinar_id, join_token, notify, utm, ref, ref_code, (xmax = 0) as created`);
    if (r!.created) {
      await enqueueRegistration(sql, r!, w, now());
      await trackReg(sql, r!, 'registered', { surface });
      return w.link_delivery === 'email_only' ? { kind: 'inbox' } : { kind: 'link', reg: r! };
    }
    repeats.hit(rateKey);
    if (w.emails_enabled === false || !r!.notify) return { kind: 'no_mail' };
    const mailKey = `${w.id}|${b.email}`;
    if (!resends.over(mailKey)) {
      resends.hit(mailKey);
      await requeueConfirmation(sql, r!, now());
    }
    return { kind: 'inbox' };
  };
  // The honeypot answers what a known email would, so a bot cannot tell it was caught.
  const noMailBody = { accepted: true, email_sent: false, message: 'Already registered, and this webinar sends no emails. Use the link from your confirmation or contact the host.' };
  const acceptedBody = (w: WebinarRow, o?: Outcome) =>
    (o ? o.kind === 'no_mail' : w.emails_enabled === false) ? noMailBody : { accepted: true };

  // ---------- tenant settings (API key) ----------

  app.get('/v1/embed', async (c) => {
    const [t] = await sql`select publishable_key, allowed_origins from tenants where id = ${c.var.tenantId}`;
    return c.json(t);
  });
  app.put('/v1/embed', async (c) => {
    const body = await parseBody(c, embedSettings);
    if (!body.ok) return body.res;
    const [t] = await sql`update tenants set allowed_origins = ${[...new Set(body.data.allowed_origins)]}
                          where id = ${c.var.tenantId} returning publishable_key, allowed_origins`;
    return c.json(t);
  });

  // The badge stays on for starter and for tenants without a plan; only pro, business and scale may hide it.
  // Answers hide_badge and badge (as before), plus each other field that was sent, with its new value.
  app.patch('/v1/tenant', async (c) => {
    const body = await parseBody(c, tenantPatch);
    if (!body.ok) return body.res;
    const b = body.data;
    const [cur] = await sql<{ plan: Plan | null; hide_badge: boolean; assistant_name: string | null; allowed_origins: string[] }[]>`
      select plan, hide_badge, assistant_name, allowed_origins from tenants where id = ${c.var.tenantId}`;
    const clash = b.mail_schedule ? sameTimeReminders(scheduleOf(b.mail_schedule)) : undefined;
    if (clash) return err(c, 400, 'invalid_request', clash);
    if (b.hide_badge && !canHideBadge(cur!.plan)) return err(c, 403, 'plan_required', 'Hiding the Webinarclose badge needs the pro, business or scale plan');
    const origins = b.allowed_origins ? [...new Set(b.allowed_origins)] : cur!.allowed_origins;
    const set = (k: (typeof TENANT_SETTINGS)[number]) => (b[k] === undefined ? sql`${sql(k)}` : sql`${b[k] === null ? null : typeof b[k] === 'object' ? sql.json(b[k] as never) : b[k] as string}`);
    const [t] = await sql<({ plan: Plan | null; hide_badge: boolean; assistant_name: string | null; allowed_origins: string[] } & Record<string, unknown>)[]>`
      update tenants set hide_badge = ${b.hide_badge ?? cur!.hide_badge},
        assistant_name = ${b.assistant_name === undefined ? cur!.assistant_name : b.assistant_name}, allowed_origins = ${origins},
        name = ${set('name')}, mail_from_name = ${set('mail_from_name')}, mail_reply_to = ${set('mail_reply_to')}, mail_footer = ${set('mail_footer')},
        mail_schedule = ${b.mail_schedule === undefined ? sql`mail_schedule` : sql.json(applySchedule({}, b.mail_schedule ?? {}) as never)},
        page_defaults = ${b.page_defaults === undefined ? sql`page_defaults` : sql.json((b.page_defaults ?? {}) as never)}
      where id = ${c.var.tenantId} returning plan, hide_badge, assistant_name, allowed_origins, ${sql(TENANT_SETTINGS as unknown as string[])}`;
    return c.json({
      ...Object.fromEntries(TENANT_SETTINGS.filter((k) => b[k] !== undefined).map((k) => [k, t![k]])),
      hide_badge: t!.hide_badge, badge: badgeOn(t!),
      ...(b.assistant_name !== undefined ? { assistant_name: t!.assistant_name } : {}),
      ...(b.allowed_origins ? { allowed_origins: t!.allowed_origins } : {}),
    });
  });

  // Stored page (what PATCH wrote) and the values the hosted page uses where a field is not set.
  app.get('/v1/webinars/:id/page', async (c) => {
    const id = c.req.param('id');
    const [w] = UUID.test(id) ? await sql<WebinarRow[]>`select * from webinars where id = ${id} and tenant_id = ${c.var.tenantId}` : [];
    if (!w) return err(c, 404, 'not_found', 'Webinar not found');
    const p = w.page, t = copyFor(p.language), brand = p.brand_color ?? DEFAULT_BRAND;
    return c.json({
      webinar_id: w.id, slug: w.slug, page_url: `${base(c)}/w/${w.slug}`, page: p,
      resolved: {
        title: p.title ?? w.title, language: p.language ?? 'en', timezone: p.timezone ?? 'UTC', brand_color: brand, on_brand_color: textOn(brand),
        fields: resolveFields(p), share: p.share ?? false, consent_text: p.consent_text ?? null, thank_you_title: p.thank_you_title ?? t.registered,
        // The first CTA is the thank-you next step; all are offers during the live webinar. Clicks go through click_url (logged).
        ctas: (p.ctas ?? []).map((x) => ({ ...x, click_url: `${base(c)}/c/${w.id}/${x.key}` })),
      },
    });
  });

  app.patch('/v1/webinars/:id/page', async (c) => {
    const id = c.req.param('id');
    const [w] = UUID.test(id) ? await sql<WebinarRow[]>`select * from webinars where id = ${id} and tenant_id = ${c.var.tenantId}` : [];
    if (!w) return err(c, 404, 'not_found', 'Webinar not found');
    const body = await parseBody(c, pagePatch);
    if (!body.ok) return body.res;
    const { slug, ...patch } = body.data as Record<string, unknown> & { slug?: string };
    if (slug !== undefined && !SLUG.test(slug)) {
      return err(c, 400, 'invalid_request', 'Request body is invalid', { fieldErrors: { slug: ['lowercase letters, digits and dashes, max 64'] } });
    }
    const checked = mergePage(w.page, patch); // cross-field rules (merge fields against page.fields)
    if (!checked.success) return invalid(c, checked.error);
    const page = checked.data;
    try {
      const [u] = await sql<WebinarRow[]>`update webinars set page = ${sql.json(page as never)}, slug = ${slug ?? w.slug}
                            where id = ${w.id} and tenant_id = ${c.var.tenantId} returning *`;
      return c.json({ webinar_id: u!.id, slug: u!.slug, page: u!.page, page_url: `${base(c)}/w/${u!.slug}` });
    } catch (e) {
      if (isUniqueViolation(e)) return err(c, 409, 'slug_taken', 'This slug is already in use');
      throw e;
    }
  });

  // ---------- public JSON API (publishable key + CORS) ----------

  const publicApi: MiddlewareHandler<Env> = async (c, next) => {
    c.header('Vary', 'Origin');
    const id = c.req.param('id') ?? '';
    const [w] = UUID.test(id) ? await sql<PublicWebinar[]>`
      select w.*, t.publishable_key, t.allowed_origins, t.billing_status, t.past_due_since, ${replayGoneSql(sql, now())} from webinars w join tenants t on t.id = w.tenant_id
      where w.id = ${id} and t.deletion_requested_at is null` : [];
    const reqOrigin = c.req.header('Origin');
    // Browsers always send Origin cross-site. Refuse unknown sites outright (also blocks no-preflight text/plain posts).
    // Requests without Origin (curl, a server) are allowed: the publishable key is public anyway.
    if (reqOrigin) {
      if (!w || !w.allowed_origins.includes(reqOrigin)) return err(c, 403, 'origin_not_allowed', 'This origin is not in the allowed origins of this webinar');
      c.header('Access-Control-Allow-Origin', reqOrigin);
    }
    if (c.req.method === 'OPTIONS') {
      c.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      c.header('Access-Control-Allow-Headers', 'Authorization, Content-Type');
      c.header('Access-Control-Max-Age', '600');
      return c.body(null, 204);
    }
    const key = c.req.header('Authorization')?.match(/^Bearer (wc_pub_\S+)$/)?.[1];
    if (!key) return err(c, 401, 'unauthorized', 'Missing or malformed publishable key');
    // Same 404 for a wrong key and a missing webinar: no hint that another tenant's webinar exists.
    if (!w || key !== w.publishable_key) return err(c, 404, 'not_found', 'Webinar not found');
    if (!billingOk(w, now())) return err(c, 410, 'webinar_unavailable', 'This webinar is no longer available');
    c.set('webinar', w);
    await next();
  };
  app.use('/public/v1/webinars/:id', publicApi);
  app.use('/public/v1/webinars/:id/*', publicApi);

  const publicView = (c: Context, w: WebinarRow) => {
    const { mail: _mail, ...page } = w.page; // mail templates are the tenant's business, not the visitor's
    return {
      id: w.id, title: w.page.title ?? w.title, starts_at: w.starts_at, duration_min: w.duration_min, status: w.status,
      registration_open: w.status !== 'ended' || replayOpen(w, now()), page_url: `${base(c)}/w/${w.slug}`,
      brand_color: w.page.brand_color ?? DEFAULT_BRAND, on_brand_color: textOn(w.page.brand_color ?? DEFAULT_BRAND), page,
      fields: resolveFields(w.page), // labels resolved (built-ins in the page language)
    };
  };
  const webinarOf = (c: Context) => c.get('webinar') as PublicWebinar;

  // embed.js passes the host page's utm_*, ref and referrer as query parameters, so this GET is the embed's page view.
  app.get('/public/v1/webinars/:id', async (c) => {
    const w = webinarOf(c);
    await view(c, w, sourceFrom((k) => c.req.query(k)), 'embed');
    return c.json(publicView(c, w));
  });

  app.post('/public/v1/webinars/:id/registrations', async (c) => {
    const w = webinarOf(c);
    const raw = await c.req.json().catch(() => undefined);
    // Honeypot: a filled hidden field is a bot. Answer like success so it learns nothing; store nothing.
    if (raw && typeof raw === 'object' && 'website' in raw && raw.website) return c.json(acceptedBody(w), 202);
    const rateKey = `${clientIp(c)}|${w.id}`;
    if (rateLimited(rateKey)) {
      c.header('Retry-After', String(RATE_WINDOW_MS / 1000));
      return err(c, 429, 'rate_limited', 'Too many registrations from this address, try again later');
    }
    const parsed = publicRegistration.safeParse(raw);
    if (!parsed.success) return invalid(c, parsed.error);
    const checked = validateAnswers(resolveFields(w.page), parsed.data.answers ?? {});
    if (!checked.ok) return err(c, 400, 'invalid_request', 'Invalid answers', { answers: checked.errors });
    if (w.status === 'ended' && !replayOpen(w, now())) return err(c, 409, 'webinar_ended', 'Webinar has ended');
    if (await overDailyCap(w)) {
      c.header('Retry-After', '3600');
      return err(c, 429, 'daily_cap', 'This webinar takes no more registrations today');
    }
    const o = await insertRegistration(w, { ...parsed.data, answers: checked.answers }, rateKey, 'embed');
    // Same answer as the honeypot: the caller cannot tell an existing registration from a bot trap.
    if (o.kind !== 'link') return c.json(acceptedBody(w, o), 202);
    const reg = o.reg;
    const l = links(c, w, reg);
    return c.json({
      registration_id: reg.id, webinar_id: w.id, token: reg.join_token, starts_at: w.starts_at,
      join_url: l.join, embed_url: `${base(c)}/embed/${w.id}?r=${reg.join_token}`, ics_url: l.ics, google_calendar_url: l.gcal,
      next_step: l.ctas?.[0] ? { label: l.ctas[0].label, url: l.ctas[0].href } : null, share_url: l.share ?? null, replay_url: l.replay ?? null,
    }, 201);
  });

  // The registration id is a random UUID only the registrant (and the tenant) knows; it is the capability here.
  app.get('/public/v1/registrations/:id{[0-9a-f-]{36}\\.ics}', async (c) => {
    const id = c.req.param('id').slice(0, -4);
    const [row] = UUID.test(id) ? await sql<(WebinarRow & { reg_id: string; join_token: string; utm: Record<string, string>; ref: string | null; billing_status: string; past_due_since: Date | null })[]>`
      select w.*, r.id as reg_id, r.join_token, r.utm, r.ref, t.billing_status, t.past_due_since from registrations r
      join webinars w on w.id = r.webinar_id and w.tenant_id = r.tenant_id join tenants t on t.id = r.tenant_id
      where r.id = ${id} and t.deletion_requested_at is null` : [];
    if (!row) return err(c, 404, 'not_found', 'Registration not found');
    if (!billingOk(row, now())) return err(c, 410, 'webinar_unavailable', 'This webinar is no longer available');
    await trackReg(sql, { id: row.reg_id, tenant_id: row.tenant_id, webinar_id: row.id, utm: row.utm, ref: row.ref }, 'calendar', { kind: 'ics' });
    c.header('Content-Type', 'text/calendar; charset=utf-8');
    c.header('Content-Disposition', `attachment; filename="${row.slug}.ics"`);
    c.header('Cache-Control', 'no-store');
    return c.body(ics(row, row.reg_id, links(c, row, { id: row.reg_id, join_token: row.join_token }).join!, now()));
  });

  // ---------- hosted pages ----------

  const bySlug = async (slug: string) => {
    if (!SLUG.test(slug)) return undefined;
    const [w] = await sql<PublicWebinar[]>`
      select w.*, t.allowed_origins, t.name as tenant_name, t.billing_status, t.past_due_since, t.plan, t.hide_badge, ${replayGoneSql(sql, now())}
      from webinars w join tenants t on t.id = w.tenant_id where w.slug = ${slug} and t.deletion_requested_at is null`;
    return w;
  };
  /** Billing gate for public pages: canceled, refunded, unpaid (or past_due after the grace) answer 410, in the page language. */
  const gone = (c: Context, w: PublicWebinar) => (billingOk(w, now()) ? undefined
    : htmlPage(c, renderGonePage(w.page.language, w.page.title ?? w.title, w.tenant_name), w.allowed_origins, 410)); // framable where the live page was

  app.get('/w/:slug', async (c) => {
    const w = await bySlug(c.req.param('slug'));
    if (!w) return errorPage(c, 404, 'webinar_not_found');
    const closed = gone(c, w);
    if (closed) return closed;
    const source = sourceFrom((k) => c.req.query(k), c.req.header('Referer'));
    await view(c, w, source, 'hosted');
    return htmlPage(c, renderRegistrationPage(w, links(c, w), absolute(c), {}, source, now()), w.allowed_origins);
  });

  // Webinar-level calendar file with the registration page as the link (no personal token), for the host to share.
  app.get('/w/:slug/event.ics', async (c) => {
    const w = await bySlug(c.req.param('slug'));
    if (!w) return errorPage(c, 404, 'webinar_not_found');
    const closed = gone(c, w);
    if (closed) return closed;
    c.header('Content-Type', 'text/calendar; charset=utf-8');
    c.header('Content-Disposition', `attachment; filename="${w.slug}.ics"`);
    c.header('Cache-Control', 'no-cache');
    return c.body(ics(w, `webinar-${w.id}`, `${base(c)}/w/${w.slug}`, now()));
  });

  app.post('/w/:slug', async (c) => {
    const w = await bySlug(c.req.param('slug'));
    if (!w) return errorPage(c, 404, 'webinar_not_found');
    const closed = gone(c, w);
    if (closed) return closed;
    const t = copyFor(w.page.language);
    const f = await c.req.parseBody();
    const str = (k: string) => (typeof f[k] === 'string' ? (f[k] as string) : '');
    if (str('website')) return c.redirect(`/w/${w.slug}`, 303); // honeypot
    const fieldsDef = resolveFields(w.page);
    const answersIn = Object.fromEntries(fieldsDef.map((x) => [x.key, str(`f_${x.key}`)]));
    const values = { name: str('name'), email: str('email'), answers: answersIn };
    const source = sourceFrom(str); // hidden inputs from the GET
    const again = (form: FormState, status: 400 | 429) => htmlPage(c, renderRegistrationPage(w, links(c, w), absolute(c), form, source, now()), w.allowed_origins, status);
    const rateKey = `${clientIp(c)}|${w.id}`;
    if (rateLimited(rateKey)) return again({ values, errors: { form: t.err_rate } }, 429);
    if (w.status === 'ended' && !replayOpen(w, now())) return c.redirect(`/w/${w.slug}`, 303);
    const parsed = publicRegistration.safeParse({ name: values.name, email: values.email, consent: str('consent') === '1' });
    const checked = validateAnswers(fieldsDef, Object.fromEntries(Object.entries(answersIn).filter(([, x]) => x !== '')));
    if (!parsed.success || !checked.ok) {
      const bad = parsed.success ? {} : z.flattenError(parsed.error).fieldErrors;
      const fe = checked.ok ? undefined : Object.fromEntries(Object.entries(checked.errors).map(([k, e]) => [k, e === 'required' ? t.err_required : t.err_invalid]));
      return again({ values, errors: { name: bad.name ? t.err_name : undefined, email: bad.email ? t.err_email : undefined, fields: fe } }, 400);
    }
    if (await overDailyCap(w)) return again({ values, errors: { form: t.err_cap } }, 429);
    const o = await insertRegistration(w, { ...parsed.data, answers: checked.answers, utm: source.utm, ref: source.ref, referrer: source.referrer }, rateKey, 'hosted');
    if (o.kind !== 'link') {
      return htmlPage(c, renderRegistrationPage(w, links(c, w), absolute(c), { notice: o.kind === 'inbox' ? t.check_inbox : t.no_mail }, undefined, now()), w.allowed_origins);
    }
    const reg = o.reg;
    if (replayOpen(w, now())) return c.redirect(`/w/${w.slug}/replay?r=${reg.join_token}`, 303); // registered for the replay: watch right away
    if (w.page.redirect_url) {
      const u = new URL(absolute(c)(w.page.redirect_url));
      u.searchParams.set('wc_token', reg.join_token);
      for (const [k, x] of Object.entries(source.utm)) u.searchParams.set(`utm_${k}`, x); // the client's own analytics keep the source
      return c.redirect(u.href, 303);
    }
    return c.redirect(`/w/${w.slug}/join?r=${reg.join_token}&new=1`, 303);
  });

  /** Picks the screen for a registration: waiting room, live player, full, ended, or not found. */
  const joinState = async (w: PublicWebinar, token: string | undefined, fresh: boolean) => {
    if (!token) return { state: { kind: 'register' } as JoinState };
    const [reg] = UUID.test(token) ? await sql<(Person & { id: string; join_token: string; ref_code: string })[]>`
      select id, name, answers, join_token, ref_code from registrations where join_token = ${token} and webinar_id = ${w.id} and tenant_id = ${w.tenant_id}` : [];
    if (!reg) return { state: { kind: 'not_found' } as JoinState };
    if (w.status === 'ended') return { state: { kind: 'ended' } as JoinState, reg };
    // Host away (room closed under us, or no host in it): "right back" until they rejoin or the 30 minutes run out.
    if (w.status === 'live' && w.paused_at) return { state: { kind: 'paused' } as JoinState, reg };
    if (w.status === 'live') {
      const t = await mintViewerToken(sql, cfg, w.tenant_id, w, reg);
      return { state: (t === 'full' || t === 'server_full' ? { kind: 'full' } : { kind: 'live', livekitUrl: cfg.livekitUrl, token: t }) as JoinState, reg };
    }
    const startsSoon = w.starts_at.getTime() - now().getTime() <= STARTS_SOON_MS;
    return { state: { kind: 'waiting', fresh, startsSoon } as JoinState, reg };
  };

  app.get('/w/:slug/join', async (c) => {
    const w = await bySlug(c.req.param('slug'));
    if (!w) return errorPage(c, 404, 'webinar_not_found');
    const closed = gone(c, w);
    if (closed) return closed;
    const { state, reg } = await joinState(w, c.req.query('r'), c.req.query('new') === '1');
    const body = renderJoin(w, state.kind === 'register' ? { kind: 'not_found' } : state, links(c, w, reg), { absolute: absolute(c), livekitScript: LIVEKIT_SCRIPT, person: reg, host: w.tenant_name });
    return htmlPage(c, body, w.allowed_origins, state.kind === 'not_found' || state.kind === 'register' ? 404 : 200, true);
  });

  // Replay: personal (?r=join_token, tracked) or, when page.replay.gated is false, open to anyone.
  app.get('/w/:slug/replay', async (c) => {
    const w = await bySlug(c.req.param('slug'));
    if (!w) return errorPage(c, 404, 'webinar_not_found');
    const closed = gone(c, w);
    if (closed) return closed;
    const r = replaySettings(w), token = c.req.query('r');
    let reg: (Person & { id: string; join_token: string }) | undefined;
    const l = links(c, w);
    const page = (state: ReplayState, status: 200 | 404 | 410 = 200) =>
      htmlPage(c, renderReplay(w, state, l, { scripts: [HLS_SCRIPT, '<script src="/assets/replay.js" defer></script>'], person: reg, host: w.tenant_name }), w.allowed_origins, status, true, true);
    if (!r.enabled) return page({ kind: 'unavailable' }, 404);
    if (token) {
      [reg] = UUID.test(token) ? await sql<(Person & { id: string; join_token: string })[]>`
        select id, name, answers, join_token from registrations where join_token = ${token} and webinar_id = ${w.id} and tenant_id = ${w.tenant_id}` : [];
      if (!reg) return page({ kind: 'not_found' }, 404);
    } else if (r.gated) return c.redirect(`/w/${w.slug}`, 303); // register first
    if (r.deadline && r.deadline <= now()) return page({ kind: 'expired', until: r.deadline }, 410);
    const rec = cfg.storage ? await readyRecording(sql, w.tenant_id, w.id, now()) : undefined;
    if (!rec) {
      // Expired (or already purged, see the webinars.replay_expired_at tombstone): "no longer available", never "processing".
      const goneAt = await replayGoneAt(sql, w, now());
      return goneAt ? page({ kind: 'expired', until: goneAt }, 410) : page({ kind: 'processing' });
    }
    const q = reg ? `?r=${reg.join_token}` : '';
    const cta = (w.page.ctas ?? []).find((x) => x.key === (r.cta ?? w.page.ctas?.[0]?.key));
    return page({
      kind: 'player', recordingId: rec.id, token: reg?.join_token, until: replayUntil(r.deadline, rec.expires_at), beacon: `/replay/${rec.id}/beacon`,
      hls: `/replay/${rec.id}/hls/master.m3u8${q}`, mp4: `/replay/${rec.id}/video.mp4${q}`, poster: `/replay/${rec.id}/poster.jpg${q}`,
      cta: cta ? { label: cta.label, href: `${base(c)}/c/${w.id}/${cta.key}?${reg ? `r=${reg.join_token}&` : ''}s=replay` } : undefined,
    });
  });

  // Player for an iframe on the client's own site. frame-ancestors = the tenant's allowed origins only.
  app.get('/embed/:id', async (c) => {
    const id = c.req.param('id');
    const [w] = UUID.test(id) ? await sql<PublicWebinar[]>`
      select w.*, t.allowed_origins, t.name as tenant_name, t.billing_status, t.past_due_since, t.plan, t.hide_badge, ${replayGoneSql(sql, now())}
      from webinars w join tenants t on t.id = w.tenant_id where w.id = ${id} and t.deletion_requested_at is null` : [];
    if (!w) return errorPage(c, 404, 'webinar_not_found');
    const closed = gone(c, w);
    if (closed) return closed;
    const { state, reg } = await joinState(w, c.req.query('r'), false);
    const body = renderJoin(w, state, links(c, w, reg), { embed: true, absolute: absolute(c), livekitScript: LIVEKIT_SCRIPT, person: reg, host: w.tenant_name });
    return htmlPage(c, body, w.allowed_origins, state.kind === 'not_found' ? 404 : 200, true);
  });

  // ---------- unsubscribe (reminders only) ----------

  const unsubTarget = async (token: string) => {
    if (!UUID.test(token)) return undefined;
    const [r] = await sql<{ id: string; title: string; page: WebinarRow['page'] }[]>`
      select r.id, w.title, w.page from registrations r join webinars w on w.id = r.webinar_id join tenants t on t.id = r.tenant_id
      where r.unsub_token = ${token} and t.deletion_requested_at is null`;
    return r;
  };
  const unsubPage = (c: Context, r: Awaited<ReturnType<typeof unsubTarget>>, state: 'confirm' | 'done') => {
    if (!r) return errorPage(c, 404, 'unsub_invalid');
    c.header('Referrer-Policy', 'no-referrer');
    c.header('Cache-Control', 'no-store');
    c.header('X-Content-Type-Options', 'nosniff');
    return c.html(renderUnsubscribePage(r.page.language, r.page.title ?? r.title, state, new URL(c.req.url).pathname));
  };
  // GET only asks (mail scanners prefetch links); POST stops. RFC 8058 one-click also POSTs here.
  app.get('/u/:token', async (c) => unsubPage(c, await unsubTarget(c.req.param('token')), 'confirm'));
  app.post('/u/:token', async (c) => {
    const r = await unsubTarget(c.req.param('token'));
    if (r) await sql`update registrations set unsubscribed_at = coalesce(unsubscribed_at, ${now()}) where id = ${r.id}`;
    return unsubPage(c, r, 'done');
  });

  // ---------- static ----------
  const cached: MiddlewareHandler = async (c, next) => { await next(); c.header('Cache-Control', 'public, max-age=300'); };
  app.get('/embed.js', cached, serveStatic({ path: './public/embed.js' }));
  // Vendored files carry their version in the name, so they never change under a URL.
  app.get('/assets/vendor/*', async (c, next) => { await next(); c.header('Cache-Control', 'public, max-age=31536000, immutable'); }, serveStatic({ root: './public' }));
  app.get('/assets/*', cached, serveStatic({ root: './public' }));
}
