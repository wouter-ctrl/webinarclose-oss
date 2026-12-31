import type { Context, Hono } from 'hono';
import { getCookie, setCookie } from 'hono/cookie';
import { z } from 'zod';
import type { Sql } from './db.js';
import { err, INTERNAL_KEY_MODE, INTERNAL_TENANT, type Env } from './http.js';
import { hashKey, unseal } from './keys.js';
import { mintHostToken, UUID, type Config } from './app.js';
import { roomName } from './live.js';
import { mediaOrigin, type Storage } from './storage.js';
import { clientIpOf, limiter } from './embed.js';
import { enqueueAccountMail } from './mail.js';
import { APP_LOGIN_STATUSES, billingOk, maxViewersFor } from './plans.js';
import { mergePage, pagePatch, renderRegistrationPage, type WebinarRow } from './page.js';
import { hostCopyFor } from './host-copy.js';
import { MAIL_KINDS } from './emails-api.js';
import { renderMail } from './mail-templates.js';
import { takeOAuthReturn } from './oauth.js';
import { SCHEDULE_KINDS, scheduleOf } from './mail-schedule.js';
import { askPanelFor, pendingCount, registerAgentHost, type HostKit } from './agent-host.js';
import { agentCard, platformWhere } from './agent-views.js';
import { agentOf } from './agent.js';
import {
  consumeLoginToken, createLoginToken, csrfToken, csrfValid, currentSession, endAllSessions, endSession, peekLoginToken, sameOrigin, startSession,
  isToken, SESSION_COOKIE, type Session,
} from './session.js';
import {
  accountPage, authConfirmPage, billingPage, connectPage, dashboardPage, duplicatePage, emailSettingsPage, emailsPage, generalPage, privacyPage, UNIT_MIN,
  type FormResult, type ListTab, type WebinarStats, loginPage, messagePage, pageEditorPage, registrantPage, registrantsPage, resultsPage,
  sendPage, studioPage, webinarPage, REG_FILTERS, TIER_LIST, type AccountInfo, type EmailsView, type LeadContextView, type RegFilter, type ApiWebinar, type CallFlash, type CallList, type FollowupDraft, type Funnel, type LoginState,
  type Nav, type PresenterList, type RecordingInfo, type Registrant, type Report, type Tier,
} from './host-views.js';

// Login limits. Per address: enough for typos. Per email and address: a hard block (429) for one sender asking for one
// inbox. Per email, whoever asks: no inbox flooding, silently, and high enough that strangers cannot lock the owner out.
const LOGIN_IP_MAX = 10, LOGIN_EMAIL_IP_MAX = 3, LOGIN_EMAIL_MAX = 10;
const TEN_MIN = 10 * 60_000, HOUR = 60 * 60_000;
const DELETE_LOGIN_MAX_AGE_MS = 15 * 60_000;
const emailSchema = z.email().max(320);

/**
 * Proxy allowlist: what the app's scripts may call on /v1 for the session's tenant, in-process.
 * Everything else (refunds, raw registrations, join tokens) stays API-only or goes through a page route.
 */
export const PROXY: [string, RegExp][] = [
  ['GET', /^\/v1\/webinars$/], ['POST', /^\/v1\/webinars$/], ['GET', /^\/v1\/webinars\/[^/]+$/], ['PATCH', /^\/v1\/webinars\/[^/]+$/],
  ['PATCH', /^\/v1\/webinars\/[^/]+\/page$/], ['POST', /^\/v1\/webinars\/[^/]+\/end$/], ['POST', /^\/v1\/webinars\/[^/]+\/duplicate$/],
  // Emails tab: mail texts (page.mail via the emails API) and a test to the account's own address.
  ['PATCH', /^\/v1\/webinars\/[^/]+\/emails$/], ['POST', /^\/v1\/webinars\/[^/]+\/emails\/test$/],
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

export function registerHostApp(app: Hono<Env>, sql: Sql, cfg: Config, deps: { now?: () => Date; storage?: Storage; fetch?: typeof fetch }) {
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

  // Hoisted below: guard, notFound and webinarOf are declared further down; the routes only call them per request.
  const kit: HostKit = {
    sql, cfg, now, fetch: deps.fetch ?? fetch,
    guard: (c) => guard(c), nav, page: (c, body, status) => page(c, body, status), notFound: (c, s) => notFound(c, s), webinarOf: (s, id) => webinarOf(s, id),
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
    // All of the tenant's webinars (pages of 100, at most 1,000): the tabs count and the search runs over all of them.
    const list: ApiWebinar[] = [];
    for (let cursor: string | null = null, i = 0; i < 10; i++) {
      const r = await v1(s, 'GET', `/v1/webinars?limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
      if (r.status !== 200) break;
      list.push(...(r.json.data as ApiWebinar[]));
      cursor = r.json.next_cursor;
      if (!cursor) break;
    }
    const tab: ListTab = c.req.query('tab') === 'past' ? 'past' : 'upcoming';
    const q = (c.req.query('q') ?? '').slice(0, 200);
    // Right after the claim redirect: the checkout's API key, once. Taken and cleared in one statement.
    const [flash] = await sql<{ k: string }[]>`
      with old as (select welcome_key_sealed as k from app_sessions where token_hash = ${s.tokenHash} and welcome_key_sealed is not null for update)
      update app_sessions set welcome_key_sealed = null from old where token_hash = ${s.tokenHash} returning old.k`;
    let apiKey: string | undefined;
    try { apiKey = flash ? unseal(flash.k, getCookie(c, SESSION_COOKIE) ?? '') : undefined; } catch { apiKey = undefined; }
    const welcome = apiKey || !list.length
      ? { name: (await sql<{ contact_name: string | null }[]>`select contact_name from tenants where id = ${s.tenantId}`)[0]?.contact_name ?? null, apiKey }
      : undefined;
    return page(c, dashboardPage(nav(c, s), list, maxViewersFor(s.plan, cfg.planMaxViewers, cfg.maxConcurrentViewers), {
      tab, q, stats: await listStats(s, list.map((w) => w.id)), agent: await askPanelFor(kit, c, s), welcome,
    }));
  });
  /** Registrations, attended (joined the room at least once, like the funnel) and a ready recording per webinar. Tenant-filtered. */
  const listStats = async (s: Session, ids: string[]): Promise<Record<string, WebinarStats>> => {
    if (!ids.length) return {};
    const rows = await sql<{ id: string; regs: number; attended: number; recording: boolean }[]>`
      select w.id,
        (select count(*)::int from registrations r where r.webinar_id = w.id and r.tenant_id = w.tenant_id) as regs,
        (select count(distinct f.registration_id)::int from funnel_events f where f.webinar_id = w.id and f.tenant_id = w.tenant_id and f.type = 'joined') as attended,
        exists (select 1 from recordings rc where rc.webinar_id = w.id and rc.tenant_id = w.tenant_id and rc.status = 'ready'
                and (rc.expires_at is null or rc.expires_at > ${now()})) as recording
      from webinars w where w.tenant_id = ${s.tenantId} and w.id in ${sql(ids)}`;
    return Object.fromEntries(rows.map((r) => [r.id, { regs: r.regs, attended: r.attended, recording: r.recording }]));
  };
  app.get('/app/webinars/:id/duplicate', async (c) => {
    const s = await guard(c);
    if (s instanceof Response) return s;
    const w = await webinarOf(s, c.req.param('id'));
    return w ? page(c, duplicatePage(nav(c, s), w)) : notFound(c, s);
  });
  app.get('/app/', (c) => c.redirect('/app', 301));

  app.get('/app/webinars/:id', async (c) => {
    const s = await guard(c);
    if (s instanceof Response) return s;
    const w = await webinarOf(s, c.req.param('id'));
    if (!w) return notFound(c, s);
    return overview(c, s, w);
  });

  /** fresh: the presenter link just made (shown once), or why making one failed. */
  const overview = async (c: Context, s: Session, w: ApiWebinar, fresh: Omit<PresenterList, 'list'> = {}) => {
    const [t] = await sql<{ publishable_key: string }[]>`select publishable_key from tenants where id = ${s.tenantId}`;
    const b = base(c);
    const presenters = await v1(s, 'GET', `/v1/webinars/${w.id}/presenters`);
    // back: the language toggle must not return to the POST-only presenters path.
    return page(c, webinarPage({ ...nav(c, s), back: `/app/webinars/${w.id}` }, w, {
      pageUrl: `${b}/w/${w.slug}`, icsUrl: `/w/${w.slug}/event.ics`,
      embedSnippet: `<div data-webinarclose-register="${w.id}" data-key="${t!.publishable_key}"></div>\n<script src="${b}/embed.js" async></script>`,
    }, maxViewersFor(s.plan, cfg.planMaxViewers, cfg.maxConcurrentViewers), await recordingOf(s, w), await setupOf(s, w), await askPanelFor(kit, c, s, w.id),
    presenters.status === 200 ? { list: presenters.json.presenters, ...fresh } : undefined));
  };

  app.post('/app/webinars/:id/presenters', async (c) => {
    const s = await guard(c);
    if (s instanceof Response) return s;
    const w = await webinarOf(s, c.req.param('id'));
    if (!w) return notFound(c, s);
    const name = String((await c.req.parseBody()).name ?? '');
    const r = await v1(s, 'POST', `/v1/webinars/${w.id}/presenters`, JSON.stringify({ name }));
    const t = nav(c, s).t;
    return overview(c, s, w, r.status === 201 ? { link: r.json } : { error: r.json?.error?.code === 'presenter_limit' ? t.pres_full : t.pres_error });
  });
  app.post('/app/webinars/:id/presenters/:pid/revoke', async (c) => {
    const s = await guard(c);
    if (s instanceof Response) return s;
    const w = await webinarOf(s, c.req.param('id'));
    const pid = c.req.param('pid');
    if (!w || !UUID.test(pid)) return notFound(c, s);
    await v1(s, 'DELETE', `/v1/webinars/${w.id}/presenters/${pid}`);
    return c.redirect(`/app/webinars/${w.id}#presenters`, 303);
  });

  // ---------- presenter invite link: this one webinar's studio, no account, no cookie ----------
  const studioLimit = limiter(60, TEN_MIN);
  app.get('/studio/:token', async (c) => {
    const bare: Nav = { lang: langOf(c), t: hostCopyFor(langOf(c)), csrf: '', back: '/', hideLang: true }; // no nav(c): it sets a cookie
    const ip = clientIpOf(c, cfg.trustProxy);
    const over = studioLimit.over(ip);
    studioLimit.hit(ip);
    if (over) return page(c, messagePage(bare, bare.t.pres_bad_title, bare.t.pres_error), 429, false, true);
    const token = c.req.param('token');
    const [r] = isToken(token) ? await sql<{ link_id: string; name: string; id: string; tenant_id: string; title: string; status: string; page: { language?: string }; billing_status: string; past_due_since: Date | null; deletion_requested_at: Date | null }[]>`
      select p.id as link_id, p.name, w.id, w.tenant_id, w.title, w.status, w.page, t.billing_status, t.past_due_since, t.deletion_requested_at
      from presenter_links p join webinars w on w.id = p.webinar_id join tenants t on t.id = w.tenant_id
      where p.token_hash = ${hashKey(token)} and p.revoked_at is null` : [];
    if (!r || r.status === 'ended' || r.deletion_requested_at || !billingOk(r, now())) {
      return page(c, messagePage(bare, bare.t.pres_bad_title, bare.t.pres_bad_body), 404, false, true);
    }
    const lang = r.page.language === 'nl' ? 'nl' : 'en';
    const join = { livekit_url: cfg.livekitUrl, token: await mintHostToken(cfg, roomName(r.tenant_id, r.id), `host:${r.link_id}`, r.name) };
    return page(c, studioPage({ ...bare, lang, t: hostCopyFor(lang) }, r as unknown as ApiWebinar, join, r.name), 200, true, true);
  });

  /** Overview checklist: page content, a test mail for this webinar, first registration. Tenant-filtered like every query here. */
  const setupOf = async (s: Session, w: ApiWebinar) => {
    const [r] = await sql<{ regs: number; tests: number }[]>`
      select (select count(*)::int from registrations where webinar_id = ${w.id} and tenant_id = ${s.tenantId}) as regs,
             (select count(*)::int from mail_outbox where tenant_id = ${s.tenantId} and kind = 'test' and status not in ('failed', 'skipped') and meta->>'webinar_id' = ${w.id}) as tests`;
    return { pageDone: !!(w.page.description?.trim() || w.page.learn?.length), testSent: r!.tests > 0, registrations: r!.regs };
  };

  app.get('/app/webinars/:id/emails', async (c) => {
    const s = await guard(c);
    if (s instanceof Response) return s;
    const w = await webinarOf(s, c.req.param('id'));
    if (!w) return notFound(c, s);
    const r = await v1(s, 'GET', `/v1/webinars/${w.id}/emails`);
    if (r.status !== 200 || !Array.isArray(r.json?.kinds)) return notFound(c, s);
    return page(c, emailsPage(nav(c, s), w, r.json as EmailsView));
  });

  // Mail preview: the draft subject and intro go through the same validation as PATCH /emails (mergePage), then the real
  // mail renderer with example values. Nothing is saved or sent.
  const mailPreviewBody = z.object({ kind: z.enum(MAIL_KINDS), subject: z.string().max(1000).optional(), intro: z.string().max(5000).optional() }).strict();
  app.post('/app/webinars/:id/emails/preview', async (c) => {
    const s = await currentSession(c, sql, now());
    if (!s) return err(c, 401, 'unauthorized', 'Log in again');
    const w = await webinarOf(s, c.req.param('id'));
    if (!w) return err(c, 404, 'not_found', 'Webinar not found');
    const parsed = mailPreviewBody.safeParse(await c.req.json().catch(() => undefined));
    if (!parsed.success) return c.json({ error: { code: 'invalid_request', message: 'Request body is invalid', details: z.flattenError(parsed.error) } }, 400);
    const { kind, subject, intro } = parsed.data;
    const own = { ...(subject?.trim() ? { subject } : {}), ...(intro?.trim() ? { intro } : {}) };
    const mail = { ...(w.page.mail ?? {}) } as Record<string, unknown>;
    if (Object.keys(own).length) mail[kind] = own; else delete mail[kind];
    const merged = mergePage(w.page, { mail: Object.keys(mail).length ? mail : null });
    if (!merged.success) return c.json({ error: { code: 'invalid_request', message: 'Request body is invalid', details: z.flattenError(merged.error) } }, 400);
    const [t] = await sql<{ name: string; plan: string | null; hide_badge: boolean; mail_footer: string | null }[]>`select name, plan, hide_badge, mail_footer from tenants where id = ${s.tenantId}`;
    const row = { ...w, tenant_id: s.tenantId, starts_at: new Date(w.starts_at), page: merged.data, plan: t!.plan, hide_badge: t!.hide_badge } as WebinarRow;
    const sample = row.page.language === 'nl' ? 'Sanne de Boer' : 'Alex Morgan'; // example registrant in the mail's language, never a real one
    const m = renderMail({ kind, w: row, name: sample, host: t!.name, footer: t!.mail_footer, links: { join: '#', ics: '#', gcal: '#', unsubscribe: '#' } });
    c.header('Cache-Control', 'no-store');
    return c.json({ subject: m.subject, html: m.html });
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
    const joined = new Set((rep.json.attendees as { registration_id: string; sessions: number }[]).filter((a) => a.sessions > 0).map((a) => a.registration_id));
    return (regs.json.data as Registrant[]).map((r) => ({ ...r, seconds_watched: watched.get(r.id) ?? 0, attended: joined.has(r.id) }));
  };

  app.get('/app/webinars/:id/registrants', async (c) => {
    const s = await guard(c);
    if (s instanceof Response) return s;
    const w = await webinarOf(s, c.req.param('id'));
    if (!w) return notFound(c, s);
    const show = c.req.query('show');
    const filter = (REG_FILTERS as readonly string[]).includes(show ?? '') ? show as RegFilter : undefined;
    return page(c, registrantsPage(nav(c, s), w, await registrants(s, w), filter));
  });

  // One person: GET /v1/registrations/:rid/context in-process (tenant-filtered), and only when it belongs to this webinar.
  app.get('/app/webinars/:id/registrants/:rid', async (c) => {
    const s = await guard(c);
    if (s instanceof Response) return s;
    const w = await webinarOf(s, c.req.param('id'));
    const rid = c.req.param('rid');
    if (!w || !UUID.test(rid)) return notFound(c, s);
    const n = nav(c, s);
    const r = await v1(s, 'GET', `/v1/registrations/${rid}/context?lang=${n.lang}`);
    if (r.status !== 200 || r.json?.registration?.webinar_id !== w.id) return notFound(c, s);
    return page(c, registrantPage(n, w, r.json as LeadContextView));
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
    const back = { href: '/app/settings/billing', label: n.t.back_account };
    if (r.status === 409) return page(c, messagePage(n, n.t.portal_manual_title, n.t.portal_manual_body, back), 409);
    return page(c, messagePage(n, n.t.portal_down_title, n.t.portal_down_body, back), r.status === 503 ? 503 : 502);
  });

  // ---------- settings (round 2) ----------
  // General and Email are plain forms (no JS needed): the route builds the PATCH /v1/tenant body, /v1 validates it
  // (header values: one line, no control characters, a valid reply-to), and the page shows the field errors.
  type Tenant = {
    name: string; billing_email: string | null; billing_status: string; past_due_since: Date | null; mail_from_name: string | null; mail_reply_to: string | null;
    mail_footer: string | null; mail_schedule: unknown; page_defaults: Record<string, string>;
  };
  const tenantOf = async (s: Session) => (await sql<Tenant[]>`
    select name, billing_email, billing_status, past_due_since, mail_from_name, mail_reply_to, mail_footer, mail_schedule, page_defaults
    from tenants where id = ${s.tenantId}`)[0]!;
  const fieldErrors = (json: any): string[] => {
    const d = json?.error?.details ?? {};
    const fe = Object.entries(d.fieldErrors ?? {}).map(([k, v]) => `${k}: ${[].concat(v as never).join(', ')}`);
    return [...(d.formErrors ?? []), ...fe].length ? [...(d.formErrors ?? []), ...fe] : [json?.error?.message ?? 'Error'];
  };
  const formStrings = async (c: Context) => Object.fromEntries(Object.entries(await c.req.parseBody()).flatMap(([k, v]) => (typeof v === 'string' && k !== '_csrf' ? [[k, v]] : [])));
  const generalView = (t: Tenant) => ({ name: t.name, email: t.billing_email, page_defaults: t.page_defaults ?? {}, billing_status: t.billing_status, paused: !billingOk(t, now()) });

  app.get('/app/settings', async (c) => {
    const s = await guard(c);
    if (s instanceof Response) return s;
    return page(c, generalPage(nav(c, s), generalView(await tenantOf(s)), c.req.query('saved') === '1' ? { saved: true } : undefined));
  });
  app.post('/app/settings', async (c) => {
    const s = await guard(c);
    if (s instanceof Response) return s;
    const f = await formStrings(c);
    const pd = Object.fromEntries(['logo_url', 'brand_color', 'timezone', 'language'].flatMap((k) => (f[k]?.trim() ? [[k, f[k]!.trim()]] : [])));
    const r = await v1(s, 'PATCH', '/v1/tenant', JSON.stringify({ name: f.name ?? '', page_defaults: Object.keys(pd).length ? pd : null }));
    if (r.status === 200) return c.redirect('/app/settings?saved=1', 303);
    return page(c, generalPage(nav(c, s), generalView(await tenantOf(s)), { errors: fieldErrors(r.json) }, f), 400);
  });

  const emailView = async (s: Session, t: Tenant) => {
    const [latest] = await sql<{ id: string; title: string }[]>`
      select id, title from webinars where tenant_id = ${s.tenantId} order by created_at desc limit 1`;
    return { email: t.billing_email, mail_from_name: t.mail_from_name, mail_reply_to: t.mail_reply_to, mail_footer: t.mail_footer,
      mail_schedule: scheduleOf(t.mail_schedule), latest, billing_status: t.billing_status, paused: !billingOk(t, now()) };
  };
  app.get('/app/settings/email', async (c) => {
    const s = await guard(c);
    if (s instanceof Response) return s;
    return page(c, emailSettingsPage(nav(c, s), await emailView(s, await tenantOf(s)), c.req.query('saved') === '1' ? { saved: true } : undefined));
  });
  app.post('/app/settings/email', async (c) => {
    const s = await guard(c);
    if (s instanceof Response) return s;
    const f = await formStrings(c);
    const opt = (k: string) => (f[k]?.trim() ? f[k] : null);
    // Schedule from the form: {kind}.enabled (checkbox), {kind}.amount + {kind}.unit (reminders). A bad number goes to /v1 as is and comes back as a field error.
    const sched: Record<string, Record<string, unknown>> = {};
    for (const k of SCHEDULE_KINDS) {
      const x: Record<string, unknown> = { enabled: f[`${k}.enabled`] === '1' };
      if (k !== 'live') {
        const unit = UNIT_MIN[(f[`${k}.unit`] ?? 'minutes') as keyof typeof UNIT_MIN] ?? 1;
        x.offset_minutes = -Math.round(Number(f[`${k}.amount`] ?? 'NaN') * unit);
        if (!Number.isFinite(x.offset_minutes as number)) x.offset_minutes = f[`${k}.amount`] ?? '';
      }
      sched[k] = x;
    }
    const r = await v1(s, 'PATCH', '/v1/tenant', JSON.stringify({
      mail_from_name: opt('mail_from_name'), mail_reply_to: opt('mail_reply_to'), mail_footer: opt('mail_footer'), mail_schedule: sched,
    }));
    if (r.status === 200) return c.redirect('/app/settings/email?saved=1', 303);
    return page(c, emailSettingsPage(nav(c, s), await emailView(s, await tenantOf(s)), { errors: fieldErrors(r.json) }, f), 400);
  });

  app.get('/app/settings/billing', async (c) => {
    const s = await guard(c);
    if (s instanceof Response) return s;
    const [b, t] = await Promise.all([v1(s, 'GET', '/v1/billing'), tenantOf(s)]);
    const addon = c.req.query('addon');
    return page(c, billingPage(nav(c, s), {
      plan: b.json.plan, billing_status: b.json.billing_status, refundable_until: b.json.refund === 'eligible' ? b.json.refundable_until : null, paused: !billingOk(t, now()),
      addon: b.json.agent_addon_available ? {
        on: b.json.agent_plan === 'included', flash: addon === 'on' || addon === 'off' ? addon : undefined, where: platformWhere(nav(c, s).t, cfg.agent?.platformProvider),
      } : undefined,
    }));
  });

  // The agent add-on on or off (POST /v1/billing/agent-addon). A plain form: CSRF via the /app/* middleware.
  app.post('/app/billing/agent-addon', async (c) => {
    const s = await guard(c);
    if (s instanceof Response) return s;
    const f = await c.req.parseBody();
    const enabled = f.enabled === '1';
    const r = await v1(s, 'POST', '/v1/billing/agent-addon', JSON.stringify({ enabled }));
    if (r.status === 200) return c.redirect(`/app/settings/billing?addon=${enabled ? 'on' : 'off'}`, 303);
    const n = nav(c, s);
    const back = { href: '/app/settings/billing', label: n.t.back_account };
    const code = String(r.json?.error?.code ?? '');
    const body = code === 'payment_failed' ? n.t.addon_err_payment : code === 'billing_not_active' ? n.t.addon_err_billing : n.t.portal_down_body;
    return page(c, messagePage(n, n.t.addon_err_title, body, back), r.status === 400 || r.status === 409 || r.status === 503 ? r.status : 502);
  });

  // Privacy: GET /v1/tenant/export streamed through as a download, DELETE /v1/tenant behind a typed DELETE.
  const privacy = async (c: Context, s: Session, error?: string, status: 200 | 400 | 403 | 409 = 200) => {
    const t = await tenantOf(s);
    return page(c, privacyPage(nav(c, s), { billing_status: t.billing_status, paused: !billingOk(t, now()), canDelete: s.keyMode === 'live' }, error), status);
  };
  app.get('/app/settings/privacy', async (c) => {
    const s = await guard(c);
    if (s instanceof Response) return s;
    return privacy(c, s);
  });
  app.get('/app/settings/privacy/export', async (c) => {
    const s = await guard(c);
    if (s instanceof Response) return s;
    return app.fetch(new Request('http://in-process/v1/tenant/export'), { [INTERNAL_TENANT]: s.tenantId, [INTERNAL_KEY_MODE]: s.keyMode } as never);
  });
  app.post('/app/settings/privacy/delete', async (c) => {
    const s = await guard(c);
    if (s instanceof Response) return s;
    const n = nav(c, s);
    const f = await c.req.parseBody();
    if (f.confirm !== 'DELETE') return privacy(c, s, n.t.pv_delete_bad, 400);
    // A stolen or forgotten session must not end the account: only within 15 minutes of logging in (security review L2).
    if (now().getTime() - s.loggedInAt.getTime() > DELETE_LOGIN_MAX_AGE_MS) return privacy(c, s, n.t.pv_delete_reauth, 403);
    const r = await v1(s, 'DELETE', '/v1/tenant', JSON.stringify({ confirm: 'DELETE' }));
    if (r.status === 409) return privacy(c, s, n.t.pv_delete_live, 409);
    if (r.status !== 202) return privacy(c, s, n.t.pv_delete_key, 403);
    await endSession(c, sql, now()); // the DELETE revoked every session; drop the cookie too
    const date = new Date(r.json.erase_after).toLocaleDateString(n.lang === 'nl' ? 'nl-NL' : 'en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
    return page(c, messagePage({ ...n, tenantName: undefined }, n.t.pv_deleted_title, n.t.pv_deleted_body.replace('{date}', date)), 200);
  });

  app.get('/app/account/connect', async (c) => {
    const s = await guard(c);
    if (s instanceof Response) return s;
    const [k, apps] = await Promise.all([v1(s, 'GET', '/v1/keys'), v1(s, 'GET', '/v1/oauth/connections')]);
    const list = (r: { status: number; json: any }) => (r.status === 200 && Array.isArray(r.json?.data) ? r.json.data : []);
    return page(c, connectPage(nav(c, s), { keys: list(k), connections: list(apps) }));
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
    const ag = await agentOf(sql, s.tenantId);
    return page(c, accountPage(nav(c, s), { ...info, agent: agentCard(nav(c, s), { enabled: !!ag?.enabled, pending: await pendingCount(sql, s.tenantId) }) }));
  });

  // ---------- the dashboard agent (round 3, src/agent-host.ts) ----------
  registerAgentHost(app, kit);
}

/** CSV cell: quoted, and a leading = + - @ (spreadsheet formula) is defused with a quote mark. */
export const csvCell = (v: unknown) => {
  let s = String(v ?? '');
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return `"${s.replace(/"/g, '""')}"`;
};
