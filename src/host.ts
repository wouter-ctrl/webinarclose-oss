import type { Context, Hono } from 'hono';
import { getCookie, setCookie } from 'hono/cookie';
import { z } from 'zod';
import type { Sql } from './db.js';
import { err, INTERNAL_KEY_MODE, INTERNAL_TENANT, type Env } from './http.js';
import { hashKey } from './keys.js';
import { UUID, type Config } from './app.js';
import { mediaOrigin, type Storage } from './storage.js';
import { clientIpOf, limiter } from './embed.js';
import { enqueueAccountMail } from './mail.js';
import { APP_LOGIN_STATUSES, billingOk, maxViewersFor } from './plans.js';
import { mergePage, pagePatch, renderRegistrationPage, type WebinarRow } from './page.js';
import { hostCopyFor } from './host-copy.js';
import { takeOAuthReturn } from './oauth.js';
import {
  consumeLoginToken, createLoginToken, csrfToken, csrfValid, currentSession, endAllSessions, endSession, peekLoginToken, sameOrigin, startSession,
  type Session,
} from './session.js';
import {
  accountPage, authConfirmPage, dashboardPage, loginPage, messagePage, pageEditorPage, registrantsPage, resultsPage, sendPage, studioPage,
  webinarPage, TIER_LIST, type AccountInfo, type ApiWebinar, type CallFlash, type CallList, type FollowupDraft, type Funnel, type LoginState,
  type Nav, type RecordingInfo, type Registrant, type Report, type Tier,
} from './host-views.js';

// Login limits. Per address: enough for typos. Per email and address: a hard block (429) for one sender asking for one
// inbox. Per email, whoever asks: no inbox flooding, silently, and high enough that strangers cannot lock the owner out.
const LOGIN_IP_MAX = 10, LOGIN_EMAIL_IP_MAX = 3, LOGIN_EMAIL_MAX = 10;
const TEN_MIN = 10 * 60_000, HOUR = 60 * 60_000;
const emailSchema = z.email().max(320);

/**
 * Proxy allowlist: what the app's scripts may call on /v1 for the session's tenant, in-process.
 * Everything else (refunds, raw registrations, join tokens) stays API-only or goes through a page route.
 */
export const PROXY: [string, RegExp][] = [
  ['GET', /^\/v1\/webinars$/], ['POST', /^\/v1\/webinars$/], ['GET', /^\/v1\/webinars\/[^/]+$/], ['PATCH', /^\/v1\/webinars\/[^/]+$/],
  ['PATCH', /^\/v1\/webinars\/[^/]+\/page$/], ['POST', /^\/v1\/webinars\/[^/]+\/end$/],
  ['GET', /^\/v1\/keys$/], ['POST', /^\/v1\/keys$/], ['DELETE', /^\/v1\/keys\/[^/]+$/],
  ['GET', /^\/v1\/embed$/], ['PUT', /^\/v1\/embed$/], ['GET', /^\/v1\/billing$/],
  // Studio: notices history (?types=host.notice). Results: follow-up drafts, approval (admin = the host session), send.
  ['GET', /^\/v1\/webinars\/[^/]+\/live\/events$/],
  ['PUT', /^\/v1\/registrations\/[^/]+\/followup$/], ['POST', /^\/v1\/registrations\/[^/]+\/followup\/approve$/],
  ['POST', /^\/v1\/webinars\/[^/]+\/followups\/send$/],
  // Account: webhooks (create shows the secret once, delete) and connected apps (revoke).
  ['POST', /^\/v1\/webhooks$/], ['DELETE', /^\/v1\/webhooks\/[^/]+$/], ['DELETE', /^\/v1\/oauth\/connections\/[^/]+$/],
];

export type Lang = 'en' | 'nl';
export const langOf = (c: Context): Lang => {
  const chosen = getCookie(c, 'wc_lang');
  if (chosen === 'en' || chosen === 'nl') return chosen;
  return /^nl\b/i.test(c.req.header('Accept-Language') ?? '') ? 'nl' : 'en';
};

/** This request's path and query: where the language toggle on the page sends the browser back to. */
export const backOf = (c: Context) => { const u = new URL(c.req.url); return u.pathname + u.search; };

export function registerHostApp(app: Hono<Env>, sql: Sql, cfg: Config, deps: { now?: () => Date; storage?: Storage }) {
  const now = deps.now ?? (() => new Date());
  const base = (c: Context) => cfg.publicUrl ?? new URL(c.req.url).origin;
  const nav = (c: Context, s?: Session): Nav => {
    const lang = langOf(c);
    return { lang, t: hostCopyFor(lang), csrf: csrfToken(c), back: backOf(c), tenantName: s?.tenantName };
  };
  const page = (c: Context, body: string, status?: Parameters<typeof sendPage>[3], studio = false, noReferrer = false) =>
    sendPage(c, cfg.livekitUrl, body, status, studio, noReferrer);

  /** /v1 in-process for the session's tenant and key mode: same route code, same tenant filter, same strict validation. */
  const v1 = async (s: Session, method: string, path: string, body?: string) => {
    const res = await app.fetch(new Request(`http://in-process${path}`, {
      method, headers: body === undefined ? {} : { 'Content-Type': 'application/json' }, body,
    }), { [INTERNAL_TENANT]: s.tenantId, [INTERNAL_KEY_MODE]: s.keyMode } as never);
    return { status: res.status, json: await res.json().catch(() => null) as any };
  };

  const ipLimit = limiter(LOGIN_IP_MAX, TEN_MIN);
  const emailIpLimit = limiter(LOGIN_EMAIL_IP_MAX, HOUR);
  const emailLimit = limiter(LOGIN_EMAIL_MAX, HOUR);
  const keyLimit = limiter(LOGIN_IP_MAX, TEN_MIN);

  // ---------- CSRF: every state-changing /app request (and the claim page has none) ----------
  app.use('/app/*', async (c, next) => {
    if (['GET', 'HEAD', 'OPTIONS'].includes(c.req.method)) return next();
    const formToken = async () => {
      if (!/^application\/x-www-form-urlencoded|^multipart\/form-data/.test(c.req.header('Content-Type') ?? '')) return undefined;
      const f = await c.req.parseBody();
      return typeof f._csrf === 'string' ? f._csrf : undefined;
    };
    if (!sameOrigin(c, cfg.publicUrl) || !csrfValid(c, c.req.header('X-CSRF-Token') ?? await formToken())) {
      if (c.req.path.startsWith('/app/api/') || c.req.header('Accept')?.includes('application/json')) return err(c, 403, 'csrf_failed', 'Cross-site request refused');
      const n = nav(c);
      return page(c, messagePage(n, n.t.csrf_failed, '', { href: '/app', label: n.t.back }), 403);
    }
    return next();
  });

  /** Session or a redirect to the login page. */
  const guard = async (c: Context): Promise<Session | Response> => (await currentSession(c, sql, now())) ?? c.redirect('/app/login', 302);
  const notFound = (c: Context, s?: Session) => {
    const n = nav(c, s);
    return page(c, messagePage(n, n.t.not_found, n.t.not_found_body, { href: '/app', label: n.t.back }), 404);
  };
  /** The webinar, only when it belongs to the session's tenant (via GET /v1/webinars/:id). */
  const webinarOf = async (s: Session, id: string) => {
    if (!UUID.test(id)) return undefined;
    const r = await v1(s, 'GET', `/v1/webinars/${id}`);
    return r.status === 200 ? r.json as ApiWebinar : undefined;
  };

  /** Recording block state. The webinar was already checked against the session's tenant; the query filters on it again. */
  const recordingOf = async (s: Session, w: ApiWebinar): Promise<RecordingInfo> => {
    const rows = await sql<{ id: string | null; status: string | null; has_master: boolean; master_bytes: string | null; expires_at: Date | null; expired: boolean; tombstone: Date | null }[]>`
      select r.id, r.status, r.master_key is not null as has_master, r.master_bytes, r.expires_at,
        coalesce(r.expires_at <= ${now()}, false) as expired, w.replay_expired_at as tombstone
      from webinars w left join recordings r on r.webinar_id = w.id and r.tenant_id = w.tenant_id
      where w.id = ${w.id} and w.tenant_id = ${s.tenantId}
      order by r.ready_at desc nulls last, r.created_at desc`;
    const ready = rows.find((r) => r.status === 'ready' && r.has_master && !r.expired);
    if (ready) return { state: 'ready', id: ready.id!, size_bytes: ready.master_bytes === null ? null : Number(ready.master_bytes), expires_at: ready.expires_at };
    if (rows.some((r) => ['starting', 'recording', 'uploading', 'processing'].includes(r.status ?? ''))) return { state: 'processing' };
    // Expired: the date it went (purge tombstone, a lapsed ready recording or one being purged, newest wins) for "Deleted on {date}".
    const gone = rows.flatMap((r) => [r.tombstone, (r.status === 'ready' && r.expired) || r.status === 'purging' ? r.expires_at : null]).filter((d): d is Date => d !== null);
    if (gone.length) return { state: 'expired', at: new Date(Math.max(...gone.map((d) => d.getTime()))) };
    return { state: 'none' };
  };

  // ---------- language ----------
  app.post('/app/lang', async (c) => {
    const f = await c.req.parseBody();
    const lang = f.lang === 'nl' ? 'nl' : 'en';
    setCookie(c, 'wc_lang', lang, { httpOnly: true, secure: true, sameSite: 'Lax', path: '/', maxAge: 365 * 24 * 3600 });
    // The page posts its own path; only a same-origin /app or /billing path is followed.
    const back = new URL(typeof f.back === 'string' && f.back.startsWith('/') ? f.back : '/app', c.req.url);
    return c.redirect(back.origin === new URL(c.req.url).origin && /^\/(app|billing)\b/.test(back.pathname) ? back.pathname + back.search : '/app', 303);
  });

  // ---------- login ----------
  app.get('/app/login', async (c) => {
    if (await currentSession(c, sql, now())) return c.redirect('/app', 302);
    return page(c, loginPage(nav(c)));
  });

  app.post('/app/login', async (c) => {
    const n = nav(c);
    const f = await c.req.parseBody();
    const raw = typeof f.email === 'string' ? f.email.trim().toLowerCase() : '';
    const ip = clientIpOf(c, cfg.trustProxy);
    if (ipLimit.over(ip)) {
      c.header('Retry-After', String(TEN_MIN / 1000));
      return page(c, loginPage(n, { email: raw, notice: n.t.login_rate }), 429);
    }
    ipLimit.hit(ip);
    if (!emailSchema.safeParse(raw).success) return page(c, loginPage(n, { email: raw, error: n.t.err_email }), 400);
    // Keyed on what the sender controls, so it says nothing about whether the email has an account.
    if (emailIpLimit.over(`${raw}|${ip}`)) {
      c.header('Retry-After', String(HOUR / 1000));
      return page(c, loginPage(n, { email: raw, notice: n.t.login_rate }), 429);
    }
    emailIpLimit.hit(`${raw}|${ip}`);
    // Same page whether or not the email has an account, and whether or not the per-email limit hit.
    if (!emailLimit.over(raw)) {
      emailLimit.hit(raw);
      const tenants = await sql<{ id: string }[]>`
        select id from tenants where lower(billing_email) = ${raw} and billing_status in ${sql(APP_LOGIN_STATUSES)} and deletion_requested_at is null
        order by created_at desc limit 5`;
      for (const t of tenants) {
        const token = await createLoginToken(sql, t.id, now());
        await enqueueAccountMail(sql, { tenantId: t.id, kind: 'login', to: raw, lang: n.lang, secret: token }, now());
      }
    }
    return page(c, loginPage(n, { sent: raw }));
  });

  app.post('/app/login/key', async (c) => {
    const n = nav(c);
    const ip = clientIpOf(c, cfg.trustProxy);
    if (keyLimit.over(ip)) return page(c, loginPage(n, { notice: n.t.login_rate }), 429);
    keyLimit.hit(ip);
    const f = await c.req.parseBody();
    const key = typeof f.api_key === 'string' ? f.api_key.trim() : '';
    const [row] = /^wc_(?:live|test)_\S{10,}$/.test(key) ? await sql<{ id: string; tenant_id: string; scope: string; oauth_client_id: string | null }[]>`
      select k.id, k.tenant_id, k.scope, k.oauth_client_id from api_keys k join tenants t on t.id = k.tenant_id
      where k.key_hash = ${hashKey(key)} and k.revoked_at is null and (k.expires_at is null or k.expires_at > now())
        and t.billing_status in ${sql(APP_LOGIN_STATUSES)} and t.deletion_requested_at is null` : [];
    if (!row) return page(c, loginPage(n, { keyError: n.t.login_key_bad }), 401);
    // A host session is admin (approves follow-ups, mints keys): a read or write key, or an OAuth token, cannot become one.
    if (row.scope !== 'admin' || row.oauth_client_id) return page(c, loginPage(n, { keyError: n.t.login_key_scope }), 403);
    await startSession(c, sql, row.tenant_id, 'api_key', now(), row.id);
    return c.redirect(takeOAuthReturn(c) ?? '/app', 303);
  });

  // GET only shows a button: mail scanners (Outlook Safe Links and others) open links before the person does,
  // and a GET that used the token would log them in and burn it. The POST uses it.
  const authError = (c: Context, reason: 'invalid' | 'expired' | 'used') => {
    const n = nav(c);
    const msg = reason === 'expired' ? n.t.auth_expired : reason === 'used' ? n.t.auth_used : n.t.auth_invalid;
    return page(c, loginPage(n, { notice: `${msg} ${n.t.auth_again}` } as LoginState), reason === 'invalid' ? 404 : 410, false, true);
  };
  app.get('/app/auth/:token', async (c) => {
    const token = c.req.param('token');
    const st = await peekLoginToken(sql, token, now());
    if (!st.ok) return authError(c, st.reason);
    const [t] = await sql<{ name: string }[]>`select name from tenants where id = ${st.tenantId}`;
    return page(c, authConfirmPage(nav(c), token, t?.name ?? ''), 200, false, true);
  });
  app.post('/app/auth/:token', async (c) => {
    const st = await consumeLoginToken(sql, c.req.param('token'), now());
    if (!st.ok) return authError(c, st.reason);
    await startSession(c, sql, st.tenantId, 'magic_link', now());
    // Logged in from an OAuth authorize request (src/oauth.ts): back to its consent screen.
    return c.redirect(takeOAuthReturn(c) ?? '/app', 303);
  });

  app.post('/app/logout', async (c) => {
    await endSession(c, sql, now());
    return c.redirect('/app/login', 303);
  });

  app.post('/app/logout-all', async (c) => {
    const s = await guard(c);
    if (s instanceof Response) return s;
    await endAllSessions(c, sql, s.tenantId, now());
    return c.redirect('/app/login', 303);
  });

  // ---------- JSON proxy for the app's scripts ----------
  app.all('/app/api/v1/*', async (c) => {
    const s = await currentSession(c, sql, now());
    if (!s) return err(c, 401, 'unauthorized', 'Log in again');
    const path = c.req.path.slice('/app/api'.length);
    // c.req.path is already decoded: %5C became a backslash, which URL parsing turns into / and then resolves `..`.
    // Only a path that parses back to itself may pass the allowlist.
    if (/[\\%]/.test(path) || new URL(`http://in-process${path}`).pathname !== path) return err(c, 404, 'not_found', 'Not found');
    if (!PROXY.some(([m, re]) => m === c.req.method && re.test(path))) return err(c, 404, 'not_found', 'Not found');
    const body = ['GET', 'DELETE'].includes(c.req.method) ? undefined : await c.req.text();
    const r = await v1(s, c.req.method, path + (new URL(c.req.url).search), body);
    c.header('Cache-Control', 'no-store');
    // /v1 enforces the plan cap on live viewers (POST and PATCH). The app's forms show it as a field error, in the user's language.
    if (r.status === 400 && r.json?.error?.code === 'max_viewers_too_high') {
      const lang = langOf(c), limit = Number(r.json.error.details?.limit);
      const n = Number.isFinite(limit) ? new Intl.NumberFormat(lang).format(limit) : '?';
      return err(c, 400, 'invalid_request', hostCopyFor(lang).over_plan.replace('{n}', n), { fieldErrors: { max_viewers: [`max ${n} on this plan`] } });
    }
    return c.json(r.json, r.status as 200);
  });

  // ---------- pages ----------
  app.get('/app', async (c) => {
    const s = await guard(c);
    if (s instanceof Response) return s;
    const r = await v1(s, 'GET', '/v1/webinars');
    return page(c, dashboardPage(nav(c, s), r.json.data as ApiWebinar[], maxViewersFor(s.plan, cfg.planMaxViewers, cfg.maxConcurrentViewers)));
  });
  app.get('/app/', (c) => c.redirect('/app', 301));

  app.get('/app/webinars/:id', async (c) => {
    const s = await guard(c);
    if (s instanceof Response) return s;
    const w = await webinarOf(s, c.req.param('id'));
    if (!w) return notFound(c, s);
    const [t] = await sql<{ publishable_key: string }[]>`select publishable_key from tenants where id = ${s.tenantId}`;
    const b = base(c);
    return page(c, webinarPage(nav(c, s), w, {
      pageUrl: `${b}/w/${w.slug}`, icsUrl: `/w/${w.slug}/event.ics`,
      embedSnippet: `<div data-webinarclose-register="${w.id}" data-key="${t!.publishable_key}"></div>\n<script src="${b}/embed.js" async></script>`,
    }, maxViewersFor(s.plan, cfg.planMaxViewers, cfg.maxConcurrentViewers), await recordingOf(s, w)));
  });

  app.get('/app/webinars/:id/page', async (c) => {
    const s = await guard(c);
    if (s instanceof Response) return s;
    const w = await webinarOf(s, c.req.param('id'));
    return w ? page(c, pageEditorPage(nav(c, s), w)) : notFound(c, s);
  });

  // Live preview: the draft goes through the same validation as PATCH /page, then the real page renderer. Nothing is saved.
  app.post('/app/webinars/:id/preview', async (c) => {
    const s = await currentSession(c, sql, now());
    if (!s) return err(c, 401, 'unauthorized', 'Log in again');
    const w = await webinarOf(s, c.req.param('id'));
    if (!w) return err(c, 404, 'not_found', 'Webinar not found');
    const parsed = pagePatch.safeParse(await c.req.json().catch(() => undefined));
    if (!parsed.success) return c.json({ error: { code: 'invalid_request', message: 'Request body is invalid', details: z.flattenError(parsed.error) } }, 400);
    const { slug: _slug, ...patch } = parsed.data as Record<string, unknown>;
    const merged = mergePage(w.page, patch);
    if (!merged.success) return c.json({ error: { code: 'invalid_request', message: 'Request body is invalid', details: z.flattenError(merged.error) } }, 400);
    // GET /v1/webinars/:id has no plan or hide_badge: take them from the tenant so the preview shows the badge as the page will.
    const [t] = await sql<{ plan: string | null; hide_badge: boolean }[]>`select plan, hide_badge from tenants where id = ${s.tenantId}`;
    const row = { ...w, tenant_id: s.tenantId, starts_at: new Date(w.starts_at), page: merged.data, plan: t!.plan, hide_badge: t!.hide_badge } as WebinarRow;
    const b = base(c);
    c.header('Cache-Control', 'no-store');
    return c.html(renderRegistrationPage(row, { page: `/w/${w.slug}` }, (p) => (p.startsWith('/') ? b + p : p)));
  });

  const registrants = async (s: Session, w: ApiWebinar): Promise<Registrant[]> => {
    const [regs, rep] = await Promise.all([
      v1(s, 'GET', `/v1/webinars/${w.id}/registrations`), v1(s, 'GET', `/v1/webinars/${w.id}/report`),
    ]);
    const watched = new Map((rep.json.attendees as { registration_id: string; seconds_watched: number }[]).map((a) => [a.registration_id, a.seconds_watched]));
    return (regs.json.data as Registrant[]).map((r) => ({ ...r, seconds_watched: watched.get(r.id) ?? 0 }));
  };

  app.get('/app/webinars/:id/registrants', async (c) => {
    const s = await guard(c);
    if (s instanceof Response) return s;
    const w = await webinarOf(s, c.req.param('id'));
    return w ? page(c, registrantsPage(nav(c, s), w, await registrants(s, w))) : notFound(c, s);
  });

  app.get('/app/webinars/:id/registrants.csv', async (c) => {
    const s = await guard(c);
    if (s instanceof Response) return s;
    const w = await webinarOf(s, c.req.param('id'));
    if (!w) return notFound(c, s);
    const rows = await registrants(s, w);
    const keys = [...new Set([...(w.page.fields ?? []).map((f) => f.key), ...rows.flatMap((r) => Object.keys(r.answers))])];
    const header = ['name', 'email', ...keys, 'utm_source', 'utm_medium', 'utm_campaign', 'registered_at', 'minutes_watched'];
    const lines = [header, ...rows.map((r) => [r.name, r.email, ...keys.map((k) => r.answers[k] ?? ''), r.utm.source ?? '', r.utm.medium ?? '', r.utm.campaign ?? '',
      r.created_at, String(Math.round(r.seconds_watched / 60))])];
    c.header('Content-Type', 'text/csv; charset=utf-8');
    c.header('Content-Disposition', `attachment; filename="${w.slug}-registrants.csv"`);
    c.header('Cache-Control', 'no-store');
    return c.body('﻿' + lines.map((l) => l.map(csvCell).join(',')).join('\r\n') + '\r\n');
  });

  app.get('/app/webinars/:id/results', async (c) => {
    const s = await guard(c);
    if (s instanceof Response) return s;
    const w = await webinarOf(s, c.req.param('id'));
    if (!w) return notFound(c, s);
    const n = nav(c, s);
    const q = c.req.query();
    const tier = (TIER_LIST as string[]).includes(q.tier ?? '') ? q.tier as Tier : undefined;
    const [f, r, cl, fu, rec] = await Promise.all([
      v1(s, 'GET', `/v1/webinars/${w.id}/funnel`), v1(s, 'GET', `/v1/webinars/${w.id}/report`),
      v1(s, 'GET', `/v1/webinars/${w.id}/call-list?lang=${n.lang}&limit=500${tier ? `&tier=${tier}` : ''}`),
      v1(s, 'GET', `/v1/webinars/${w.id}/followups`), recordingOf(s, w),
    ]);
    const drafts = Object.fromEntries(((fu.status === 200 ? fu.json.data : []) as FollowupDraft[]).map((d) => [d.registration_id, d]));
    const count = (x: string | undefined) => (x !== undefined && /^\d{1,4}$/.test(x) ? Number(x) : undefined);
    let flash: CallFlash | undefined;
    if (count(q.sent) !== undefined) flash = { kind: 'sent', queued: count(q.sent)!, skipped: count(q.skipped) ?? 0 };
    else if (q.fu && UUID.test(q.r ?? '') && /^[a-z_]{1,40}$/.test(q.fu)) flash = { kind: 'lead', rid: q.r!.toLowerCase(), code: q.fu };
    const calls = cl.status === 200 ? { list: cl.json as CallList, drafts, tier, flash } : undefined;
    return page(c, resultsPage(n, w, f.json as Funnel, r.json as Report, calls, rec));
  });

  // Follow-ups without JS (app.js does the same through the proxy, in place). Approval is admin: the host session.
  app.post('/app/webinars/:id/followups/send', async (c) => {
    const s = await guard(c);
    if (s instanceof Response) return s;
    const w = await webinarOf(s, c.req.param('id'));
    if (!w) return notFound(c, s);
    const r = await v1(s, 'POST', `/v1/webinars/${w.id}/followups/send`, '{}');
    const back = `/app/webinars/${w.id}/results`;
    if (r.status !== 200) return c.redirect(`${back}#call-list`, 303);
    return c.redirect(`${back}?sent=${Number(r.json.queued)}&skipped=${Number(r.json.skipped)}#call-list`, 303);
  });

  app.post('/app/webinars/:id/followups/:rid', async (c) => {
    const s = await guard(c);
    if (s instanceof Response) return s;
    const w = await webinarOf(s, c.req.param('id'));
    const rid = c.req.param('rid').toLowerCase();
    if (!w || !UUID.test(rid)) return notFound(c, s);
    const f = await c.req.parseBody();
    const str = (v: unknown) => (typeof v === 'string' ? v : '');
    let r = await v1(s, 'PUT', `/v1/registrations/${rid}/followup`, JSON.stringify({ subject: str(f.subject), body: str(f.body) }));
    if (r.status < 300 && f.action === 'approve') {
      r = await v1(s, 'POST', `/v1/registrations/${rid}/followup/approve`, JSON.stringify({ expected_updated_at: new Date(r.json.updated_at).toISOString() }));
    }
    const code = r.status < 300 ? (f.action === 'approve' ? 'approved' : 'saved') : String(r.json?.error?.code ?? 'error');
    return c.redirect(`/app/webinars/${w.id}/results?fu=${encodeURIComponent(code)}&r=${rid}#lead-${rid}`, 303);
  });

  // MP4 download: the /v1 route in-process (same tenant checks), then a 302 to its fresh 5-minute URL. Only a URL on
  // our own storage origin is followed (no open redirect). Not in the JSON PROXY: the browser never sees the /v1 answer.
  app.get('/app/webinars/:id/recordings/:rid/download', async (c) => {
    const s = await guard(c);
    if (s instanceof Response) return s;
    const id = c.req.param('id'), rid = c.req.param('rid');
    const r = UUID.test(id) && UUID.test(rid) ? await v1(s, 'GET', `/v1/webinars/${id}/recordings/${rid}/download`) : { status: 404, json: null };
    const url = typeof r.json?.url === 'string' ? r.json.url : '';
    const origin = deps.storage ? mediaOrigin(deps.storage.cfg) : undefined;
    if (r.status === 200 && origin && URL.canParse(url) && new URL(url).origin === origin) {
      c.header('Cache-Control', 'no-store');
      c.header('Referrer-Policy', 'no-referrer');
      return c.redirect(url, 302);
    }
    if (r.status === 404) return notFound(c, s);
    const n = nav(c, s);
    const back = { href: `/app/webinars/${id}`, label: n.t.rec_back };
    if (r.status === 410 && r.json?.error?.code === 'recording_expired') return page(c, messagePage(n, n.t.rec_gone_title, n.t.rec_gone_body, back), 410, false, true);
    if (r.status === 409) return page(c, messagePage(n, n.t.rec_wait_title, n.t.rec_wait_body, back), 409, false, true);
    return page(c, messagePage(n, n.t.rec_down_title, n.t.rec_down_body, back), 503, false, true);
  });

  // Host token minted server-side from the session; it never goes through the browser's own API calls.
  app.get('/app/webinars/:id/studio', async (c) => {
    const s = await guard(c);
    if (s instanceof Response) return s;
    const w = await webinarOf(s, c.req.param('id'));
    if (!w) return notFound(c, s);
    const name = w.page.hosts?.[0]?.name ?? s.tenantName.slice(0, 200);
    const j = w.status === 'ended' ? undefined : await v1(s, 'POST', `/v1/webinars/${w.id}/join`, JSON.stringify({ role: 'host', name }));
    return page(c, studioPage(nav(c, s), w, j?.status === 200 ? j.json : undefined), 200, true);
  });

  // Stripe Billing Portal (card, plan, invoices, cancel). A plain form, no JS: CSRF via the /app/* middleware above,
  // then a 303 to Stripe. Not in the PROXY list. Gated tenants reach it too (/v1/billing stays open past the billing gate).
  app.post('/app/billing/portal', async (c) => {
    const s = await guard(c);
    if (s instanceof Response) return s;
    const r = await v1(s, 'POST', '/v1/billing/portal');
    const url = typeof r.json?.portal_url === 'string' ? r.json.portal_url : '';
    if (r.status === 201 && /^https:\/\//.test(url)) return c.redirect(url, 303);
    const n = nav(c, s);
    const back = { href: '/app/account', label: n.t.back_account };
    if (r.status === 409) return page(c, messagePage(n, n.t.portal_manual_title, n.t.portal_manual_body, back), 409);
    return page(c, messagePage(n, n.t.portal_down_title, n.t.portal_down_body, back), r.status === 503 ? 503 : 502);
  });

  app.get('/app/account', async (c) => {
    const s = await guard(c);
    if (s instanceof Response) return s;
    // Activity log filters: a key id and an MCP tool name, ignored when malformed.
    const fk = c.req.query('audit_key'), ft = c.req.query('audit_tool')?.trim();
    const auditFilter = { key: fk && UUID.test(fk) ? fk.toLowerCase() : undefined, tool: ft && /^[a-z_]{3,40}$/.test(ft) ? ft : undefined, all: c.req.query('audit_all') === '1' };
    const aq = new URLSearchParams({ limit: '50', ...(auditFilter.key ? { key_id: auditFilter.key } : {}), ...(auditFilter.tool ? { tool: auditFilter.tool } : {}) });
    const [b, k, e, [g], hooks, apps, audit] = await Promise.all([v1(s, 'GET', '/v1/billing'), v1(s, 'GET', '/v1/keys'), v1(s, 'GET', '/v1/embed'),
      sql<{ billing_status: string; past_due_since: Date | null }[]>`select billing_status, past_due_since from tenants where id = ${s.tenantId}`,
      v1(s, 'GET', '/v1/webhooks'), v1(s, 'GET', '/v1/oauth/connections'), v1(s, 'GET', `/v1/audit?${aq}`)]);
    const list = (r: { status: number; json: any }) => (r.status === 200 && Array.isArray(r.json?.data) ? r.json.data : []);
    const info: AccountInfo = {
      name: s.tenantName, email: s.email, plan: b.json.plan, billing_status: b.json.billing_status,
      refundable_until: b.json.refund === 'eligible' ? b.json.refundable_until : null, paused: g ? !billingOk(g, now()) : false,
      keys: k.json.data, publishable_key: e.json.publishable_key, allowed_origins: e.json.allowed_origins,
      webhooks: list(hooks), connections: list(apps), audit: list(audit), auditFilter,
    };
    return page(c, accountPage(nav(c, s), info));
  });
}

/** CSV cell: quoted, and a leading = + - @ (spreadsheet formula) is defused with a quote mark. */
export const csvCell = (v: unknown) => {
  let s = String(v ?? '');
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return `"${s.replace(/"/g, '""')}"`;
};
