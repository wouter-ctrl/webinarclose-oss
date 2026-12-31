import type { Context } from 'hono';
import { SITE_URL, html, raw, resolveFields, chatPanel, formatDay, FIELD_TYPES, type Page } from './page.js';
import { fill } from './mail-templates.js';
import { type HostCopy } from './host-copy.js';
import { LIVEKIT_SCRIPT, SCRIPT_SOURCES } from './embed.js';
import { MAX_PRESENTER_LINKS } from './presenters.js';

// Server-rendered host app pages (/app) and the post-payment claim page. Mobile first, dark brand theme
// (public/assets/app.css). Every value goes through the html`` tag, so it is escaped. No inline scripts:
// behaviour lives in /assets/app.js and /assets/studio.js, data in data-* attributes or JSON blocks.

type H = ReturnType<typeof html>;
/** Remote MCP endpoint of this install, shown in the copy-paste snippets (WC_PUBLIC_URL, read at startup). */
export const MCP_URL = `${(process.env.WC_PUBLIC_URL || 'http://127.0.0.1:3150').replace(/\/+$/, '')}/mcp`;
/** Bump when app.js or app.css changes in a way old cached copies must not outlive (/assets is cached 5 minutes):
 *  host-app-v2 stopped the page editor sending page.mail, and an old app.js would send mail: null and wipe the texts. */
const ASSET_V = 'host-app-v3-agent';

export interface ApiWebinar {
  id: string; title: string; slug: string; starts_at: string; duration_min: number; max_viewers: number;
  status: 'scheduled' | 'live' | 'ended'; emails_enabled: boolean; link_delivery: 'instant' | 'email_only'; page: Page;
}
/** back: this page's path, where the language toggle returns to. hideLang: no toggle (the claim key view shows the key once). */
export interface Nav { lang: 'en' | 'nl'; t: HostCopy; csrf: string; back: string; tenantName?: string; active?: 'webinars' | 'account'; hideLang?: boolean }

// ---------- headers ----------

export function hostCsp(livekitUrl: string) {
  const lk = new URL(livekitUrl);
  const lkOrigins = [`${lk.protocol}//${lk.host}`, `${lk.protocol.replace('ws', 'http')}//${lk.host}`].join(' ');
  return [
    "default-src 'self'", `script-src ${SCRIPT_SOURCES.join(' ')}`, "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    'font-src https://fonts.gstatic.com', "img-src 'self' https: data: blob:", `connect-src 'self' ${lkOrigins}`,
    "media-src 'self' blob: mediastream:", "object-src 'none'", "base-uri 'none'", "form-action 'self'", "frame-ancestors 'none'",
  ].join('; ');
}

/**
 * Every /app and claim page: strict CSP, never cached (CSRF tokens, keys). Referrer only to this site (same-origin):
 * with no-referrer browsers send `Origin: null` on the page's own form posts and fetches. noReferrer for pages with a
 * secret in their URL (magic link, claim); their forms rely on Sec-Fetch-Site (see sameOrigin in src/session.ts).
 */
export function sendPage(c: Context, livekitUrl: string, body: string, status: 200 | 400 | 401 | 403 | 404 | 409 | 410 | 429 | 500 | 502 | 503 = 200, studio = false, noReferrer = false) {
  c.header('Content-Security-Policy', hostCsp(livekitUrl));
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('Referrer-Policy', noReferrer ? 'no-referrer' : 'same-origin');
  c.header('Cache-Control', 'no-store');
  c.header('Permissions-Policy', studio ? 'camera=(self), microphone=(self), display-capture=(self)' : 'camera=(), microphone=(), display-capture=()');
  return c.html(body, status);
}

// ---------- layout ----------

/** JSON for scripts, in a non-executing script block. `<` is escaped so the JSON cannot close the tag. */
const jsonBlock = (id: string, data: unknown) =>
  raw(`<script type="application/json" id="${id}">${JSON.stringify(data).replace(/</g, '\\u003c')}</script>`);

/** Logged out, the logo goes to the website: /app would only show the login again. */
const FONTS = '<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>'
  + '<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Outfit:wght@500;700&family=Onest:wght@400;500;600&family=JetBrains+Mono:wght@400&display=swap">';

export function layout(n: Nav, title: string, main: H, extra: { scripts?: string[]; data?: Record<string, unknown>; wide?: boolean; refresh?: string } = {}) {
  const t = n.t;
  const navLink = (href: string, label: string, key: Nav['active']) =>
    html`<a href="${href}"${n.active === key ? raw(' aria-current="page"') : ''}>${label}</a>`;
  return html`<!doctype html>
<html lang="${n.lang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="robots" content="noindex">
<meta name="csrf-token" content="${n.csrf}">
<meta name="theme-color" content="#22101F">
${extra.refresh ? html`<meta http-equiv="refresh" content="${extra.refresh}">` : ''}
<title>${title} | Webinarclose</title>
<link rel="icon" href="/brand/favicon.svg" type="image/svg+xml">
${raw(FONTS)}
<link rel="stylesheet" href="/assets/app.css?v=${ASSET_V}">
${Object.entries(extra.data ?? {}).map(([k, v]) => jsonBlock(k, v))}
<script src="/assets/page.js" defer></script>
<script src="/assets/app.js?v=${ASSET_V}" defer></script>
${(extra.scripts ?? []).map((s) => raw(s))}
</head>
<body>
<a class="skip" href="#main">${t.skip}</a>
<header class="bar"><div class="wrap bar__in">
<a class="logo" href="${n.tenantName ? '/app' : SITE_URL || '/'}"><img src="/brand/webinarclose-lockup-app-dark.svg" alt="Webinarclose" width="200" height="21"></a>
<nav class="nav" aria-label="Webinarclose">
${n.tenantName ? html`${navLink('/app', t.nav_webinars, 'webinars')}${navLink('/app/settings', t.nav_account, 'account')}` : ''}
${n.tenantName ? html`<form method="post" action="/app/logout"><input type="hidden" name="_csrf" value="${n.csrf}"><button class="link" type="submit">${t.logout}</button></form>` : ''}
${n.hideLang ? '' : html`<form method="post" action="/app/lang"><input type="hidden" name="_csrf" value="${n.csrf}"><input type="hidden" name="back" value="${n.back}"><input type="hidden" name="lang" value="${n.lang === 'nl' ? 'en' : 'nl'}"><button class="link" type="submit" lang="${n.lang === 'nl' ? 'en' : 'nl'}">${t.other_lang}</button></form>`}
</nav>
</div></header>
<main id="main" class="wrap${extra.wide ? ' wide' : ''}">
${main}
</main>
</body>
</html>`.s;
}


const copyBox = (id: string, value: string, t: HostCopy, label: string, multiline = false) => html`<div class="copybox${multiline ? ' copybox--multi' : ''}">
<label for="${id}">${label}</label>
${multiline ? html`<textarea id="${id}" readonly rows="${Math.min(12, value.split('\n').length + 1)}" class="mono" spellcheck="false">${value}</textarea>` : html`<input id="${id}" readonly class="mono" value="${value}" type="text" spellcheck="false">`}
<button type="button" class="btn btn--quiet" data-copy="${id}" data-done="${t.copied}">${t.copy}</button>
</div>`;

const when = (iso: string, lang: string) => html`<time datetime="${iso}" data-local="${lang}">${new Date(iso).toUTCString()}</time>`;
const MONTHS: Record<string, string[]> = {
  en: ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'],
  nl: ['jan', 'feb', 'mrt', 'apr', 'mei', 'jun', 'jul', 'aug', 'sep', 'okt', 'nov', 'dec'],
};
/** Compact UTC date for tables ("28 Nov 17:33", the year only when it is not this year); the full date in title. */
const shortLabel = (iso: string, lang: string) => {
  const d = new Date(iso);
  const pad = (x: number) => String(x).padStart(2, '0');
  const year = d.getUTCFullYear() === new Date().getUTCFullYear() ? '' : ` ${d.getUTCFullYear()}`;
  return `${d.getUTCDate()} ${(MONTHS[lang] ?? MONTHS.en!)[d.getUTCMonth()]}${year} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
};
export const whenShort = (iso: string, lang: string) => html`<time datetime="${iso}" title="${new Date(iso).toUTCString()}">${shortLabel(iso, lang)}</time>`;
const statusLabel = (t: HostCopy, s: ApiWebinar['status']) => html`<span class="status status--${s}">${t[`status_${s}`]}</span>`;
const formError = html`<p class="form-msg" role="status" aria-live="polite"></p>`;
export const csrfInput = (n: Nav) => html`<input type="hidden" name="_csrf" value="${n.csrf}">`;

// ---------- simple pages ----------

export function messagePage(n: Nav, title: string, body: string, link?: { href: string; label: string }) {
  return layout(n, title, html`<section class="card narrow"><h1>${title}</h1><p class="muted">${body}</p>${link ? html`<a class="btn btn--call" href="${link.href}">${link.label}</a>` : ''}</section>`);
}

export interface LoginState { email?: string; error?: string; keyError?: string; sent?: string; notice?: string }
export function loginPage(n: Nav, s: LoginState = {}) {
  const t = n.t;
  const main = s.sent
    ? html`<section class="card narrow"><h1>${t.login_sent_title}</h1><p>${fill(t.login_sent_body, { email: s.sent })}</p></section>`
    : html`<section class="card narrow">
<h1>${t.login_title}</h1>
${s.notice ? html`<p class="alert" role="alert">${s.notice}</p>` : ''}
<p class="muted">${t.login_intro}</p>
<form method="post" action="/app/login" novalidate>
${csrfInput(n)}
<label for="login-email">${t.email}</label>
<input type="email" id="login-email" name="email" autocomplete="email" inputmode="email" required maxlength="320" value="${s.email ?? ''}"${s.error ? raw(' aria-invalid="true" aria-describedby="login-email-err"') : ''}>
${s.error ? html`<p class="field-err" id="login-email-err">${s.error}</p>` : ''}
<button class="btn btn--call" type="submit">${t.login_send}</button>
</form>
</section>
<details class="card narrow login-key"${s.keyError ? raw(' open') : ''}>
<summary>${t.login_key_title}</summary>
<p class="muted">${t.login_key_intro}</p>
<form method="post" action="/app/login/key" novalidate>
${csrfInput(n)}
<label for="login-key">${t.api_key}</label>
<input type="password" id="login-key" name="api_key" autocomplete="off" spellcheck="false" class="mono" required maxlength="200"${s.keyError ? raw(' aria-invalid="true" aria-describedby="login-key-err"') : ''}>
${s.keyError ? html`<p class="field-err" id="login-key-err">${s.keyError}</p>` : ''}
<button class="btn" type="submit">${t.login_key_submit}</button>
</form>
</details>`;
  return layout(n, t.login_title, main);
}

/** GET/POST /app/signup: the profile before Stripe Checkout. plans: the plans this server can sell (a Stripe price is set). */
export interface SignupState { plan: string; agent?: boolean; name?: string; email?: string; company?: string; errors?: Partial<Record<'name' | 'email' | 'company' | 'plan', string>>; notice?: string }
export function signupPage(n: Nav, plans: { id: string; cents: number }[], s: SignupState) {
  const t = n.t, e = s.errors ?? {};
  const eur = new Intl.NumberFormat(n.lang, { style: 'currency', currency: 'EUR', maximumFractionDigits: 0 });
  const label = (id: string) => id.charAt(0).toUpperCase() + id.slice(1);
  const invalid = (k: keyof NonNullable<SignupState['errors']>) => (e[k] ? raw(` aria-invalid="true" aria-describedby="su-${k}-err"`) : '');
  const errP = (k: keyof NonNullable<SignupState['errors']>) => (e[k] ? html`<p class="field-err" id="su-${k}-err">${e[k]}</p>` : '');
  const main = html`<section class="card narrow">
<h1>${t.su_title}</h1>
${s.notice ? html`<p class="alert" role="alert">${s.notice}</p>` : ''}
<p class="muted">${t.su_intro}</p>
<form method="post" action="/app/signup" novalidate>
${csrfInput(n)}
${s.agent ? html`<input type="hidden" name="agent" value="1">` : ''}
<label for="su-plan">${t.su_plan}</label>
<select id="su-plan" name="plan"${invalid('plan')}>${plans.map((p) => html`<option value="${p.id}"${p.id === s.plan ? raw(' selected') : ''}>${fill(t.su_plan_option, { plan: label(p.id), price: eur.format(p.cents / 100) })}</option>`)}</select>
${errP('plan')}
<label for="su-name">${t.su_name}</label>
<input type="text" id="su-name" name="name" autocomplete="name" required maxlength="100" value="${s.name ?? ''}"${invalid('name')}>
${errP('name')}
<label for="su-email">${t.email}</label>
<input type="email" id="su-email" name="email" autocomplete="email" inputmode="email" required maxlength="320" value="${s.email ?? ''}"${invalid('email')}>
${errP('email')}
<label for="su-company">${t.su_company}</label>
<input type="text" id="su-company" name="company" autocomplete="organization" required maxlength="100" value="${s.company ?? ''}"${invalid('company')}>
${errP('company')}
<button class="btn btn--call btn--block" type="submit">${t.su_submit}</button>
<p class="hint">${t.su_hint}</p>
</form>
<p class="login-join">${t.su_have_account} <a href="/app/login">${t.login_cta}</a></p>
</section>`;
  return layout(n, t.su_title, main);
}

export function authConfirmPage(n: Nav, token: string, account: string) {
  const t = n.t;
  return layout(n, t.auth_title, html`<section class="card narrow">
<h1>${t.auth_title}</h1>
<p class="lead">${account}</p>
<p class="muted">${t.auth_body}</p>
<form method="post" action="/app/auth/${token}">${csrfInput(n)}<button class="btn btn--call" type="submit">${t.auth_button}</button></form>
</section>`);
}

// ---------- dashboard ----------

/** Per webinar on the list: registrations, joined at least once, a ready recording (src/host.ts listStats). */
export interface WebinarStats { regs: number; attended: number; recording: boolean }
export type ListTab = 'upcoming' | 'past';
/**
 * Webinars: live ones pinned on top, then Upcoming or Past (there is no draft state in the data model: a webinar is
 * scheduled, live or ended), a title search, counts per row and a Duplicate link.
 */
/** First visit after signup: a welcome with the next step, and the API key from checkout (shown once, folded away). */
export interface Welcome { name: string | null; apiKey?: string }
export function dashboardPage(n: Nav, webinars: ApiWebinar[], maxViewers: number, o: { tab?: ListTab; q?: string; stats?: Record<string, WebinarStats>; agent?: H; welcome?: Welcome } = {}) {
  const t = n.t, tab = o.tab ?? 'upcoming', q = (o.q ?? '').trim(), stats = o.stats ?? {};
  const hit = (w: ApiWebinar) => !q || w.title.toLowerCase().includes(q.toLowerCase());
  const live = webinars.filter((w) => w.status === 'live' && hit(w));
  const upcoming = webinars.filter((w) => w.status === 'scheduled' && hit(w)).sort((a, b) => a.starts_at.localeCompare(b.starts_at));
  const past = webinars.filter((w) => w.status === 'ended' && hit(w)).sort((a, b) => b.starts_at.localeCompare(a.starts_at));
  const list = tab === 'past' ? past : upcoming;
  const nf = new Intl.NumberFormat(n.lang);
  const facts = (w: ApiWebinar) => {
    const st = stats[w.id];
    if (!st) return '';
    const regs = html`<span>${fill(t.wl_regs, { n: nf.format(st.regs) })}</span>`;
    if (w.status !== 'ended') return html`<span class="row__facts">${regs}</span>`;
    const pct = st.regs ? Math.round((st.attended / st.regs) * 100) : 0;
    return html`<span class="row__facts">${regs}<span>${fill(t.wl_att, { n: String(pct) })}</span><span>${st.recording ? t.wl_rec_yes : t.wl_rec_no}</span></span>`;
  };
  const item = (w: ApiWebinar) => html`<li class="row-wrap"><a class="row" href="/app/webinars/${w.id}">
<span class="row__main"><strong>${w.title}</strong><span class="muted">${when(w.starts_at, n.lang)}</span>${facts(w)}</span>
${statusLabel(t, w.status)}</a><a class="row__act" href="/app/webinars/${w.id}/duplicate" aria-label="${t.wl_duplicate}: ${w.title}">${t.wl_duplicate}</a></li>`;
  const href = (k: ListTab) => `/app?${new URLSearchParams({ tab: k, ...(q ? { q } : {}) })}`;
  const tabLink = (k: ListTab, label: string, count: number) =>
    html`<a href="${href(k)}"${k === tab ? raw(' aria-current="page"') : ''}>${label} <span class="count">${nf.format(count)}</span></a>`;
  const wel = o.welcome;
  const welcome = wel && (wel.apiKey || !webinars.length) ? html`<section class="card welcome" aria-labelledby="welcome-h">
<h2 id="welcome-h">${wel.name ? fill(t.welcome_title_name, { name: wel.name }) : t.welcome_title}</h2>
<p>${t.welcome_body}</p>
${webinars.length ? '' : html`<a class="btn btn--call" href="#new">${t.welcome_cta}</a>`}
${wel.apiKey ? html`<details class="welcome-key">
<summary>${t.welcome_key_title}</summary>
<p class="muted">${t.welcome_key_intro}</p>
${copyBox('welcome-key', wel.apiKey, t, t.api_key, true)}
<p class="muted">${t.claim_mcp_hint}</p>
${copyBox('welcome-mcp', mcpSnippet(wel.apiKey), t, 'JSON', true)}
${copyBox('welcome-cli', mcpCli(wel.apiKey), t, t.claim_cli)}
</details>` : ''}
</section>` : '';
  const main = html`<h1>${t.webinars_title}</h1>
${welcome}
${live.length ? html`<section class="group" data-group="live"><h2>${t.group_live}</h2><ul class="rows">${live.map(item)}</ul></section>` : ''}
<form method="get" action="/app" class="search" role="search">
<input type="hidden" name="tab" value="${tab}">
<label for="wl-q" class="vh">${t.wl_search}</label>
<input type="search" id="wl-q" name="q" value="${q}" maxlength="200" placeholder="${t.wl_search}">
<button class="btn btn--quiet" type="submit">${t.wl_search_btn}</button>${q ? html`<a class="btn btn--quiet" href="/app?tab=${tab}">${t.wl_clear}</a>` : ''}
</form>
<nav class="tabs" aria-label="${t.wl_tabs}">${tabLink('upcoming', t.wl_upcoming, upcoming.length)}${tabLink('past', t.wl_past, past.length)}</nav>
<section class="group" data-group="${tab}">
${list.length ? html`<ul class="rows">${list.map(item)}</ul>` : html`<p class="muted">${q ? t.wl_none : webinars.length ? (tab === 'past' ? t.wl_none_past : t.wl_none_upcoming) : t.empty}</p>`}
</section>
${o.agent ?? ''}
<section class="card" id="new">
<h2>${t.new_webinar}</h2>
${webinarForm(n, undefined, maxViewers)}
</section>`;
  return layout({ ...n, active: 'webinars' }, t.webinars_title, main);
}

/** Duplicate: a new start (and title) for a copy via POST /v1/webinars/:id/duplicate; then to the new webinar. */
export function duplicatePage(n: Nav, w: ApiWebinar) {
  const t = n.t;
  const main = html`<p class="crumb"><a href="/app">${t.nav_webinars}</a> / <a href="/app/webinars/${w.id}">${w.title}</a></p>
<h1>${t.wl_dup_title}</h1>
<section class="card narrow"><p class="muted">${t.wl_dup_intro}</p>
<form class="api-form" data-api="POST /app/api/v1/webinars/${w.id}/duplicate" data-then="/app/webinars/{id}" novalidate>
<label for="dup-title">${t.f_title}</label>
<input type="text" id="dup-title" name="title" required maxlength="200" value="${`${w.title} (${t.wl_copy})`.slice(0, 200)}">
<label for="dup-start">${t.wl_dup_start}</label>
<input type="datetime-local" id="dup-start" name="starts_at" data-type="datetime" required value="">
<button class="btn btn--call" type="submit" data-busy="${t.saving}">${t.wl_dup_create}</button>
${formError}
</form></section>`;
  return layout({ ...n, active: 'webinars' }, t.wl_dup_title, main);
}

function webinarForm(n: Nav, w: ApiWebinar | undefined, maxViewers: number) {
  const t = n.t;
  const api = w ? `PATCH /app/api/v1/webinars/${w.id}` : 'POST /app/api/v1/webinars';
  return html`<form class="api-form" data-api="${api}"${w ? raw(` data-done="saved"`) : raw(' data-then="/app/webinars/{id}"')} novalidate>
<label for="wf-title">${t.f_title}</label>
<input type="text" id="wf-title" name="title" required maxlength="200" value="${w?.title ?? ''}">
<div class="cols">
<div><label for="wf-start">${t.f_starts}</label>
<input type="datetime-local" id="wf-start" name="starts_at" data-type="datetime" required value=""${w ? html` data-iso="${w.starts_at}"` : ''}></div>
<div><label for="wf-dur">${t.f_duration}</label>
<input type="number" id="wf-dur" name="duration_min" data-type="number" min="1" max="1440" required value="${w?.duration_min ?? 60}"></div>
</div>
<label for="wf-max">${t.f_max}</label>
<input type="number" id="wf-max" name="max_viewers" data-type="number" min="1" max="${maxViewers}" required value="${w?.max_viewers ?? Math.min(100, maxViewers)}" aria-describedby="wf-max-hint">
<p class="hint" id="wf-max-hint">${fill(t.f_max_hint, { n: new Intl.NumberFormat(n.lang).format(maxViewers) })}</p>
<label class="check"><input type="checkbox" name="emails_enabled" data-type="boolean"${w?.emails_enabled === false ? '' : raw(' checked')}> <span>${t.f_emails}</span></label>
<label for="wf-ld">${t.f_link_delivery}</label>
<select id="wf-ld" name="link_delivery">
<option value="instant"${w?.link_delivery !== 'email_only' ? raw(' selected') : ''}>${t.ld_instant}</option>
<option value="email_only"${w?.link_delivery === 'email_only' ? raw(' selected') : ''}>${t.ld_email}</option>
</select>
<button class="btn${w ? '' : ' btn--call'}" type="submit" data-busy="${t.saving}" data-saved="${t.saved}">${w ? t.save : t.create}</button>
${formError}
</form>`;
}

// ---------- webinar pages ----------

type Tab = 'overview' | 'page' | 'emails' | 'registrants' | 'results' | 'studio';
function webinarHead(n: Nav, w: ApiWebinar, tab: Tab, studio = false) {
  const t = n.t;
  const tabs: [Tab, string, string][] = [
    ['overview', t.tab_overview, ''], ['page', t.tab_page, '/page'], ['emails', t.tab_emails, '/emails'], ['registrants', t.tab_registrants, '/registrants'],
    ['results', t.tab_results, '/results'], ['studio', t.tab_studio, '/studio'],
  ];
  return html`<p class="crumb"><a href="/app">${t.nav_webinars}</a></p>
<div class="head"><h1>${w.title}</h1>${studio
    // In the studio the pill follows the host's own broadcast, like the stage (studio.js flips it on Go live).
    ? html`<span class="status status--scheduled" data-studio-status>${t.status_off_air}</span>`
    : statusLabel(t, w.status)}</div>
<p class="muted">${when(w.starts_at, n.lang)} · <span class="nowrap">${w.duration_min} min</span></p>
<nav class="tabs" aria-label="${w.title}">${tabs.map(([k, label, path]) =>
    html`<a href="/app/webinars/${w.id}${path}"${k === tab ? raw(' aria-current="page"') : ''}>${label}</a>`)}</nav>`;
}

/** The webinar's recording as the host sees it: the newest ready one that has not expired, else what is going on. */
export type RecordingInfo =
  | { state: 'none' } | { state: 'processing' } | { state: 'expired'; at: Date | null }
  | { state: 'ready'; id: string; size_bytes: number | null; expires_at: Date | null };

const fileSize = (bytes: number, lang: string) => {
  const [v, unit] = bytes >= 1e9 ? [bytes / 1e9, 'GB'] : [bytes / 1e6, 'MB'];
  return `${new Intl.NumberFormat(lang, { maximumFractionDigits: 1 }).format(v)} ${unit}`;
};
/** Plain link, no script: the route answers with a 302 to a fresh 5-minute storage URL that saves the file.
 *  primary: the download is the screen's one butter button (only when no other call button, like Go to studio, is on it). */
function recordingBlock(n: Nav, w: ApiWebinar, rec: RecordingInfo, primary: boolean, autoRefresh = false) {
  const t = n.t;
  // Same day as the warning mail: formatted in the webinar page's time zone, not UTC.
  const day = (d: Date, tpl: string) => {
    const [before, after = ''] = tpl.split('{date}');
    return html`${before}<time class="nowrap" datetime="${d.toISOString()}">${formatDay(d, n.lang, w.page.timezone || 'UTC')}</time>${after}`;
  };
  let body: H; // .rec__state is a flex row (dot + text): its text sits in one <span> so a <time> does not split it into columns
  if (rec.state === 'ready') {
    const kept = rec.expires_at ? day(rec.expires_at, t.rec_kept_until) : t.rec_kept_active;
    body = html`<div class="rec__ready">
<div class="rec__file">${rec.size_bytes ? html`<p class="rec__size">${fill(t.rec_size, { size: fileSize(rec.size_bytes, n.lang) })}</p>` : ''}<p class="hint">${kept}</p></div>
<a class="btn${primary ? ' btn--call' : ''}" href="/app/webinars/${w.id}/recordings/${rec.id}/download" download>${t.rec_download}</a>
</div>`;
  } else if (rec.state === 'processing') {
    body = html`<p class="rec__state" role="status"><span>${autoRefresh ? t.rec_processing_refresh : t.rec_processing}</span></p>`;
  } else if (rec.state === 'expired') {
    body = html`<p class="rec__state"><span>${rec.at ? day(rec.at, t.rec_expired_on) : t.rec_expired}</span></p>`;
  } else {
    body = html`<p class="rec__state"><span>${t.rec_none}</span></p>`;
  }
  return html`<section class="card rec rec--${rec.state}" data-recording="${rec.state}"><h2>${t.rec_title}</h2>${body}</section>`;
}

export interface ShareInfo { pageUrl: string; icsUrl: string; embedSnippet: string }
/** Overview checklist facts, computed from the tenant's own rows (src/host.ts). */
export interface Setup { pageDone: boolean; testSent: boolean; registrations: number }
function setupCard(n: Nav, w: ApiWebinar, s: Setup) {
  const t = n.t, base = `/app/webinars/${w.id}`;
  const items: [boolean | null, string, string][] = [
    [s.pageDone, t.ck_page, `${base}/page`],
    [!w.emails_enabled || s.testSent, w.emails_enabled ? t.ck_emails : t.ck_emails_off, `${base}/emails`],
    [s.registrations > 0, t.ck_share, '#share'],
    [null, t.ck_studio, `${base}/studio`], // not tracked: a link, never ticked
  ];
  const done = items.filter(([d]) => d).length;
  return html`<section class="card setup" aria-labelledby="setup-h"><h2 id="setup-h">${t.cl_setup}</h2>
<p class="muted">${fill(t.cl_setup_done, { n: String(done), total: String(items.length) })}</p>
<ol class="steps">${items.map(([d, label, href]) => html`<li class="step${d ? ' step--done' : ''}"><span class="step__mark" aria-hidden="true"></span>
<a href="${href}">${label}</a>${d ? html` <span class="muted small">${t.ck_done}</span>` : d === false ? html` <span class="vh">(${t.ck_todo})</span>` : ''}</li>`)}</ol>
</section>`;
}

export function webinarPage(n: Nav, w: ApiWebinar, share: ShareInfo, maxViewers: number, rec: RecordingInfo = { state: 'none' }, setup?: Setup, agent?: H, presenters?: PresenterList) {
  const t = n.t;
  const ended = w.status === 'ended';
  const details = html`<section class="card grid2__main"><h2>${t.details}</h2>${webinarForm(n, w, maxViewers)}</section>`;
  const shareCard = html`<section class="card" id="share"><h2>${t.share_title}</h2>
${copyBox('share-url', share.pageUrl, t, t.share_link)}
<p><a href="${share.pageUrl}" target="_blank" rel="noopener">${t.open_page}</a></p>
${copyBox('share-embed', share.embedSnippet, t, t.share_embed, true)}
<p class="hint">${t.share_embed_hint}</p>
<h3>${t.share_ics}</h3>
<p class="hint">${t.share_ics_hint}</p>
<a class="btn btn--quiet" href="${share.icsUrl}">${t.download_ics}</a>
</section>`;
  // Ended: the recording is the page's main action. It comes first in the DOM (first on phones, first in tab order)
  // and sits at the top of the right column from 900px, where "Go to studio" sits for live webinars.
  const main = ended
    ? html`${webinarHead(n, w, 'overview')}
<div class="grid2 grid2--lead">
<div class="grid2__lead">${recordingBlock(n, w, rec, true)}</div>
${details}
<div class="grid2__side">${agent ?? ''}${shareCard}</div>
</div>`
    : html`${webinarHead(n, w, 'overview')}
<div class="grid2">
${details}
<div>
<a class="btn btn--call btn--block" href="/app/webinars/${w.id}/studio">${t.go_studio}</a>
${setup ? setupCard(n, w, setup) : ''}
${presenters ? presentersCard(n, w, presenters) : ''}
${agent ?? ''}
${shareCard}
${recordingBlock(n, w, rec, false)}
</div>
</div>`;
  return layout({ ...n, active: 'webinars' }, w.title, main, { wide: true });
}

// Page editor: inputs carry the current page; app.js collects them into a PATCH body and asks for a preview.
export function pageEditorPage(n: Nav, w: ApiWebinar) {
  const t = n.t, p = w.page;
  const input = (key: keyof Page | 'slug', label: string, value: string | undefined, type = 'text', hint?: string) =>
    html`<label for="pe-${key}">${label}</label><input type="${type}" id="pe-${key}" data-page="${key}" value="${value ?? ''}"${hint ? raw(` aria-describedby="pe-${key}-hint"`) : ''}>${hint ? html`<p class="hint" id="pe-${key}-hint">${hint}</p>` : ''}`;
  const area = (key: keyof Page, label: string, value: string | undefined, lines = false, hint?: string) =>
    html`<label for="pe-${key}">${label}</label><textarea id="pe-${key}" data-page="${key}"${lines ? raw(' data-lines') : ''} rows="4">${value ?? ''}</textarea>${hint ? html`<p class="hint">${hint}</p>` : ''}`;
  const typeOptions = (sel?: string) => FIELD_TYPES.map((x) => html`<option value="${x}"${x === sel ? raw(' selected') : ''}>${t[`type_${x}`]}</option>`);
  const rowsOf = <T>(list: string, items: T[], row: (x?: T) => H) => html`<div class="list" data-list="${list}">
<div class="list__rows">${items.map((x) => row(x))}</div>
<template>${row()}</template>
<button type="button" class="btn btn--quiet" data-add>${t.add}</button></div>`;
  const remove = html`<button type="button" class="link" data-remove>${t.remove}</button>`;
  const sub = (k: string, label: string, v?: string, type = 'text') => html`<label>${label}<input type="${type}" data-k="${k}" value="${v ?? ''}"></label>`;
  const hostRow = (h?: NonNullable<Page['hosts']>[number]) => html`<fieldset class="item">${sub('name', t.host_name, h?.name)}${sub('role', t.host_role, h?.role)}${sub('photo_url', t.host_photo, h?.photo_url, 'url')}${remove}</fieldset>`;
  const faqRow = (f?: NonNullable<Page['faq']>[number]) => html`<fieldset class="item">${sub('q', t.faq_q, f?.q)}<label>${t.faq_a}<textarea data-k="a" rows="3">${f?.a ?? ''}</textarea></label>${remove}</fieldset>`;
  const fieldRow = (f?: NonNullable<Page['fields']>[number]) => html`<fieldset class="item">${sub('key', t.fld_key, f?.key)}${sub('label', t.fld_label, f?.label)}
<label>${t.fld_type}<select data-k="type">${typeOptions(f?.type ?? (f ? resolveFields({ fields: [f] })[0]?.type : 'text'))}</select></label>
<label class="check"><input type="checkbox" data-k="required"${f?.required ? raw(' checked') : ''}> <span>${t.fld_required}</span></label>
<label>${t.fld_options}<textarea data-k="options" data-lines rows="3">${(f?.options ?? []).join('\n')}</textarea></label>${remove}</fieldset>`;
  const ctaRow = (x?: NonNullable<Page['ctas']>[number]) => html`<fieldset class="item">${sub('key', t.cta_key, x?.key)}${sub('label', t.cta_label, x?.label)}${sub('url', t.cta_url, x?.url, 'url')}${remove}</fieldset>`;

  const main = html`${webinarHead(n, w, 'page')}
<div class="editor" id="page-editor" data-id="${w.id}" data-saving="${t.saving}" data-saved="${t.saved}" data-error="${t.error_generic}">
<form class="editor__form" novalidate>
<details open><summary>${t.g_basics}</summary>
<label for="pe-language">${t.p_language}</label>
<select id="pe-language" data-page="language"><option value="en"${p.language !== 'nl' ? raw(' selected') : ''}>English</option><option value="nl"${p.language === 'nl' ? raw(' selected') : ''}>Nederlands</option></select>
${input('timezone', t.p_timezone, p.timezone, 'text', t.p_timezone_hint)}
${input('slug', t.p_slug, w.slug, 'text', `/w/${w.slug}`)}
${input('title', t.p_title, p.title ?? w.title)}
${input('subtitle', t.p_subtitle, p.subtitle)}
</details>
<details open><summary>${t.g_brand}</summary>
<label for="pe-brand_color">${t.p_brand_color}</label>
<input type="color" id="pe-brand_color" data-page="brand_color" value="${p.brand_color ?? '#111827'}">
${input('logo_url', t.p_logo_url, p.logo_url, 'url')}
${input('website_url', t.p_website_url, p.website_url, 'url')}
${input('cover_url', t.p_cover_url, p.cover_url, 'url')}
</details>
<details open><summary>${t.g_content}</summary>
${area('description', t.p_description, p.description, false, t.p_description_hint)}
${area('learn', t.p_learn, (p.learn ?? []).join('\n'), true)}
${area('agenda', t.p_agenda, (p.agenda ?? []).join('\n'), true)}
<h3>${t.p_hosts}</h3>${rowsOf('hosts', p.hosts ?? [], hostRow)}
<h3>${t.p_faq}</h3>${rowsOf('faq', p.faq ?? [], faqRow)}
</details>
<details><summary>${t.g_form}</summary>
<h3>${t.p_fields}</h3>${rowsOf('fields', p.fields ?? [], fieldRow)}
${area('consent_text', t.p_consent, p.consent_text)}
</details>
<details><summary>${t.g_after}</summary>
${input('thank_you_title', t.p_thank_you_title, p.thank_you_title)}
${area('thank_you_text', t.p_thank_you_text, p.thank_you_text, false, t.merge_hint)}
<h3>${t.p_ctas}</h3>${rowsOf('ctas', p.ctas ?? [], ctaRow)}
${input('redirect_url', t.p_redirect, p.redirect_url, 'url')}
<label class="check"><input type="checkbox" id="pe-share" data-page="share"${p.share ? raw(' checked') : ''}> <span>${t.p_share}</span></label>
</details>
<p class="hint"><a href="/app/webinars/${w.id}/emails">${t.pe_mail_moved}</a></p>
<div class="sticky-save"><button class="btn btn--call" type="submit">${t.save}</button><a class="btn btn--quiet sticky-save__jump" href="#preview">${t.preview}</a>${formError}</div>
</form>
<section class="editor__preview" id="preview" aria-label="${t.preview}">
<h2>${t.preview}</h2><p class="hint">${t.preview_hint}</p>
<ul class="errors" hidden></ul>
<iframe title="${t.preview}" sandbox="" class="preview" src="about:blank"></iframe>
</section>
</div>`;
  return layout({ ...n, active: 'webinars' }, t.page_title, main, { wide: true });
}

export interface Registrant {
  id: string; name: string; email: string; created_at: string; answers: Record<string, unknown>; utm: Record<string, string>; seconds_watched: number; attended: boolean;
}
export const REG_FILTERS = ['attended', 'noshow', 'pending'] as const;
export type RegFilter = (typeof REG_FILTERS)[number];
/** attended: joined the live room at least once; no-show: the webinar ended without them; pending: not over yet. */
export const regStatus = (w: ApiWebinar, r: Registrant): RegFilter => (r.attended ? 'attended' : w.status === 'ended' ? 'noshow' : 'pending');
const regLabel = (t: HostCopy, f: RegFilter) => (f === 'attended' ? t.f_attended : f === 'noshow' ? t.f_noshow : t.f_pending);

export function registrantsPage(n: Nav, w: ApiWebinar, all: Registrant[], filter?: RegFilter) {
  const t = n.t;
  const fieldsDef = resolveFields(w.page);
  const base = `/app/webinars/${w.id}/registrants`;
  const count = (f: RegFilter) => all.filter((r) => regStatus(w, r) === f).length;
  const rows = filter ? all.filter((r) => regStatus(w, r) === filter) : all;
  const bar = html`<nav class="tierbar" aria-label="${t.reg_filter}">
<a href="${base}"${!filter ? raw(' aria-current="true"') : ''}>${t.f_all} <span class="count">${all.length}</span></a>
${REG_FILTERS.filter((f) => count(f) || f === filter).map((f) => html`<a href="${base}?show=${f}" class="tier-link tier-link--${f}"${filter === f ? raw(' aria-current="true"') : ''}>${regLabel(t, f)} <span class="count">${count(f)}</span></a>`)}
</nav>`;
  const ended = w.status === 'ended';
  const main = html`${webinarHead(n, w, 'registrants')}
${all.length && (ended || filter) ? bar : ''}
<div class="toolbar">
<label class="vh" for="reg-search">${t.search}</label>
<input type="search" id="reg-search" placeholder="${t.search}" data-filter="#reg-table tbody tr" data-empty="#reg-nomatch">
<a class="btn btn--quiet" href="/app/webinars/${w.id}/registrants.csv">${t.export_csv}</a>
</div>
${rows.length ? html`<div class="table-wrap table-wrap--stack"><table id="reg-table" class="stack">
<thead><tr><th scope="col">${t.col_name}</th><th scope="col">${t.col_email}</th>${fieldsDef.map((f) => html`<th scope="col">${f.label}</th>`)}<th scope="col">${t.col_source}</th><th scope="col">${t.col_registered}</th>${ended ? html`<th scope="col">${t.col_status}</th>` : ''}<th scope="col">${t.col_watched}</th></tr></thead>
<tbody>${rows.map((r) => {
    const answers = fieldsDef.map((f) => String(r.answers[f.key] ?? ''));
    const search = [r.name, r.email, ...answers, r.utm.source ?? ''].join(' ').toLowerCase();
    const st = regStatus(w, r);
    return html`<tr data-search="${search}"><td data-label="${t.col_name}"><a href="${base}/${r.id}">${r.name}</a></td><td data-label="${t.col_email}"><a href="mailto:${r.email}">${r.email}</a></td>${answers.map((a, i) => html`<td data-label="${fieldsDef[i]!.label}">${a}</td>`)}<td data-label="${t.col_source}">${r.utm.source ?? ''}</td><td data-label="${t.col_registered}">${when(r.created_at, n.lang)}</td>${ended ? html`<td data-label="${t.col_status}"><span class="rst rst--${st}">${regLabel(t, st)}</span></td>` : ''}<td data-label="${t.col_watched}">${r.seconds_watched ? fill(t.minutes, { n: String(Math.round(r.seconds_watched / 60)) }) : ''}</td></tr>`;
  })}</tbody></table></div>
<p class="muted" id="reg-nomatch" hidden>${t.no_match}</p>` : html`<p class="muted">${all.length ? t.no_match : t.none_yet}</p>`}`;
  return layout({ ...n, active: 'webinars' }, t.reg_title, main, { wide: true });
}

export interface Funnel { steps: { step: string; count: number; conversion_from_previous: number | null }[]; by_utm_source: ({ utm_source: string | null } & Record<string, number | string | null>)[] }
export interface Report { registered: number; attended: number; attendees: { name: string; email: string; seconds_watched: number; sessions: number }[] }
export type Tier = 'hot' | 'warm' | 'cold';
export const TIER_LIST: Tier[] = ['hot', 'warm', 'cold'];
export const FU_STATUSES = ['draft', 'approved', 'queued', 'sent', 'skipped'] as const;
export type FuStatus = (typeof FU_STATUSES)[number];
export interface CallLead {
  registration_id: string; email: string; name: string; tier: Tier; score: number; next_step: string;
  reasons: { code: string; points: number; text: string }[]; followup: { status: string | null };
}
export interface CallList { total: number; counts: Record<Tier, number>; data: CallLead[] }
export interface FollowupDraft { registration_id: string; subject: string; body: string; status: FuStatus; skip_reason: string | null; updated_at: string }
/** Outcome of the last no-JS form post, from the redirect's query string. */
export type CallFlash = { kind: 'sent'; queued: number; skipped: number } | { kind: 'lead'; rid: string; code: string };
export interface CallView { list: CallList; drafts: Record<string, FollowupDraft>; tier?: Tier; flash?: CallFlash }

const fuLabel = (t: HostCopy, st: string | null) => (st && (FU_STATUSES as readonly string[]).includes(st) ? t[`fu_${st as FuStatus}`] : t.fu_none);
const skipLabel = (t: HostCopy, reason: string | null) => (reason ? (t as Record<string, string>)[`skip_${reason}`] ?? reason : '');
/** Message for a follow-up form result code (saved, approved, or a /v1 error code). */
const fuMessage = (t: HostCopy, code: string) =>
  code === 'saved' ? t.fu_saved_msg : code === 'approved' ? t.fu_approved_msg : code === 'already_sent' ? t.fu_locked
    : code === 'conflict' ? t.fu_conflict : code === 'invalid_request' ? t.fu_invalid : t.error_generic;

/**
 * Results tab "Call list": scored registrants (src/calllist.ts via GET /v1/webinars/:id/call-list), each with its
 * follow-up draft. Forms post to /app routes (work without JS); app.js upgrades them to proxy calls in place.
 * Follow-ups only when the webinar sends emails; otherwise the list stays and a notice says why.
 */
function callListSection(n: Nav, w: ApiWebinar, v: CallView) {
  const t = n.t;
  const base = `/app/webinars/${w.id}/results`;
  const approved = Object.values(v.drafts).filter((d) => d.status === 'approved').length;
  const all = TIER_LIST.reduce((a, k) => a + v.list.counts[k], 0);
  const filter = html`<nav class="tierbar" aria-label="${t.cl_filter}">
<a href="${base}#call-list"${!v.tier ? raw(' aria-current="true"') : ''}>${t.tier_all} <span class="count">${all}</span></a>
${TIER_LIST.map((k) => html`<a href="${base}?tier=${k}#call-list" class="tier-link tier-link--${k}"${v.tier === k ? raw(' aria-current="true"') : ''}>${t[`tier_${k}`]} <span class="count">${v.list.counts[k]}</span></a>`)}
</nav>`;
  const sent = v.flash?.kind === 'sent' ? html`<p class="alert" role="status">${fill(t.fu_sent_result, { queued: String(v.flash.queued), skipped: String(v.flash.skipped) })}</p>` : '';
  const send = w.emails_enabled
    ? html`<form method="post" action="/app/webinars/${w.id}/followups/send" class="sendbar">${csrfInput(n)}
<p class="sendbar__txt" data-approved-text data-ready="${t.fu_send_ready}" data-none="${t.fu_send_none}">${approved ? fill(t.fu_send_ready, { n: String(approved) }) : t.fu_send_none}</p>
<button class="btn btn--call" type="submit" data-api="POST /app/api/v1/webinars/${w.id}/followups/send" data-confirm="${t.fu_send_confirm}" data-then-sent="${base}"${approved ? '' : raw(' disabled')}>${t.fu_send}</button>
</form>`
    : html`<p class="alert" id="fu-off">${t.fu_emails_off} <a href="/app/webinars/${w.id}">${t.tab_overview}</a></p>`;

  const lead = (l: CallLead) => {
    const d = v.drafts[l.registration_id];
    const st = d?.status ?? null;
    const flash = v.flash?.kind === 'lead' && v.flash.rid === l.registration_id ? v.flash.code : undefined;
    const locked = st === 'queued' || st === 'sent';
    const fu = !w.emails_enabled ? ''
      : html`<details class="fu"${flash || st === null || st === 'draft' ? raw(' open') : ''}>
<summary>${t.fu_title} <span class="fu-st fu-st--${st ?? 'none'}" data-fu-st>${fuLabel(t, st)}</span>${st === 'skipped' && d?.skip_reason ? html` <span class="muted fu-why">${skipLabel(t, d.skip_reason)}</span>` : ''}<span class="fu-cue" aria-hidden="true">${locked ? t.fu_view : t.fu_open}</span></summary>
${locked
    ? html`<p class="hint">${t.fu_locked}</p><div class="fu-read"><p><strong>${d!.subject}</strong></p><p class="fu-body">${d!.body}</p></div>`
    : html`<form method="post" action="/app/webinars/${w.id}/followups/${l.registration_id}" class="fu-form" data-rid="${l.registration_id}" novalidate>${csrfInput(n)}
<label for="fs-${l.registration_id}">${t.fu_subject}</label>
<input type="text" id="fs-${l.registration_id}" name="subject" maxlength="150" required value="${d?.subject ?? ''}">
<label for="fb-${l.registration_id}">${t.fu_body}</label>
<textarea id="fb-${l.registration_id}" name="body" maxlength="5000" rows="7" required>${d?.body ?? ''}</textarea>
${st === 'approved' ? html`<p class="hint">${t.fu_reset_hint}</p>` : ''}
<div class="fu-actions"><button class="btn btn--quiet" type="submit" name="action" value="save">${t.fu_save}</button><button class="btn" type="submit" name="action" value="approve">${t.fu_approve}</button></div>
<p class="form-msg${flash && !['saved', 'approved'].includes(flash) ? ' err' : ''}" role="status" aria-live="polite">${flash ? fuMessage(t, flash) : ''}</p>
</form>`}
</details>`;
    return html`<li class="cl-lead" id="lead-${l.registration_id}">
<div class="cl-lead__head">
<span class="tier tier--${l.tier}">${t[`tier_${l.tier}`]}</span>
<span class="cl-lead__score"><span class="cl-lead__num">${l.score}</span><span class="cl-lead__cap">${t.cl_score}</span></span>
<span class="cl-lead__who"><strong>${l.name}</strong><a class="muted" href="mailto:${l.email}" title="${l.email}">${l.email}</a></span>
</div>
<p class="cl-lead__next"><span class="muted">${t.cl_next}:</span> <strong>${(t as Record<string, string>)[`next_${l.next_step}`] ?? l.next_step}</strong></p>
${l.reasons.length ? html`<ul class="reasons">${l.reasons.map((r) => html`<li>${r.text}${r.points ? html` <span class="pts">${r.points > 0 ? '+' : ''}${r.points}</span>` : ''}</li>`)}</ul>` : ''}
${fu}
</li>`;
  };

  return html`<section class="card calls" id="call-list" data-copy-fu="${JSON.stringify({
    ...Object.fromEntries(['none', ...FU_STATUSES].map((k) => [k, fuLabel(t, k === 'none' ? null : k)])),
    ...Object.fromEntries(['saved', 'approved', 'already_sent', 'conflict', 'invalid_request'].map((k) => [`m_${k}`, fuMessage(t, k)])),
  })}">
<h2>${t.cl_title}</h2>
<p class="muted">${t.cl_intro}</p>
${all ? filter : ''}
${sent}
${all ? send : ''}
${w.emails_enabled && all ? html`<p class="hint">${t.fu_hint}</p>` : ''}
${v.list.data.length ? html`<ol class="cl-leads">${v.list.data.map(lead)}</ol>` : html`<p class="muted">${all ? t.cl_empty_tier : t.cl_empty}</p>`}
${v.list.data.length < (v.tier ? v.list.counts[v.tier] : all) ? html`<p class="hint">${fill(t.cl_more, { n: String(v.list.data.length), total: String(v.tier ? v.list.counts[v.tier] : all) })}</p>` : ''}
</section>`;
}

export function resultsPage(n: Nav, w: ApiWebinar, funnel: Funnel, report: Report, calls?: CallView, rec: RecordingInfo = { state: 'none' }) {
  const t = n.t;
  const top = Math.max(1, ...funnel.steps.map((s) => s.count));
  const pct = (x: number | null) => (x === null ? '' : `${Math.round(x * 100)}%`);
  const stepLabel = (s: string) => (t as Record<string, string>)[`step_${s}`] ?? s;
  const main = html`${webinarHead(n, w, 'results')}
<div class="grid2">
<section class="card"><h2>${t.funnel}</h2>
<ol class="funnel">${funnel.steps.map((s) => html`<li><span class="funnel__label">${stepLabel(s.step)}</span><span class="funnel__bar"><span style="width:${raw(String(Math.round((s.count / top) * 100)))}%"></span></span><strong>${s.count}</strong><span class="muted">${pct(s.conversion_from_previous)}</span></li>`)}</ol>
${funnel.by_utm_source.length ? html`<h3>${t.by_source}</h3><div class="table-wrap"><table><thead><tr><th scope="col">utm_source</th><th scope="col">${t.step_page_view}</th><th scope="col">${t.step_registered}</th><th scope="col">${t.step_joined}</th></tr></thead>
<tbody>${funnel.by_utm_source.map((r) => html`<tr><td>${r.utm_source ?? t.direct}</td><td>${r.page_view}</td><td>${r.registered}</td><td>${r.joined}</td></tr>`)}</tbody></table></div>` : ''}
</section>
<div>
<section class="card"><h2>${t.attendance}</h2>
<dl class="stats"><div><dt>${t.step_registered}</dt><dd>${report.registered}</dd></div><div><dt>${t.step_joined}</dt><dd>${report.attended}</dd></div>
<div><dt>${t.show_up}</dt><dd>${report.registered ? `${Math.round((report.attended / report.registered) * 100)}%` : '-'}</dd></div></dl>
${report.attended ? html`<h3>${t.longest}</h3><ol class="rows rows--plain">${report.attendees.filter((a) => a.seconds_watched > 0).slice(0, 20).map((a) =>
    html`<li class="row"><span class="row__main"><strong>${a.name}</strong><a class="muted" href="mailto:${a.email}">${a.email}</a></span><span>${fill(t.minutes, { n: String(Math.round(a.seconds_watched / 60)) })}</span></li>`)}</ol>` : ''}
</section>
${recordingBlock(n, w, rec, true, true)}
</div>
</div>
${calls ? callListSection(n, w, calls) : ''}`;
  // Processing: a meta refresh (CSP-safe, no script) brings the download in. Not over follow-up forms (a refresh would
  // drop a draft being typed), and not on the overview page (it has an edit form).
  const forms = !!calls && w.emails_enabled && calls.list.data.length > 0;
  return layout({ ...n, active: 'webinars' }, t.res_title, main, { wide: true, refresh: rec.state === 'processing' && !forms ? '60' : undefined });
}

// ---------- studio ----------

export interface PresenterList { list: { id: string; name: string }[]; link?: { name: string; url: string }; error?: string }
function presentersCard(n: Nav, w: ApiWebinar, p: PresenterList) {
  const t = n.t, base = `/app/webinars/${w.id}/presenters`;
  return html`<section class="card" id="presenters"><h2>${t.pres_title}</h2>
<p class="hint">${t.pres_hint}</p>
${p.error ? html`<p class="alert" role="alert">${p.error}</p>` : ''}
${p.link ? html`${copyBox('presenter-url', p.link.url, t, fill(t.pres_link, { name: p.link.name }))}<p class="hint">${t.pres_link_once}</p>` : ''}
${p.list.map((x) => html`<form method="post" action="${base}/${x.id}/revoke"><input type="hidden" name="_csrf" value="${n.csrf}"><span>${x.name}</span> <button type="submit" class="btn btn--quiet">${t.pres_revoke}</button></form>`)}
${p.list.length < MAX_PRESENTER_LINKS ? html`<form method="post" action="${base}"><input type="hidden" name="_csrf" value="${n.csrf}">
<label for="presenter-name">${t.pres_name}</label><input id="presenter-name" name="name" type="text" required maxlength="80">
<button type="submit" class="btn">${t.pres_add}</button></form>` : html`<p class="hint">${t.pres_full}</p>`}
</section>`;
}

/** presenter: the name on an invite link. That page has no tabs, no notes from the assistant and no End button. */
export function studioPage(n: Nav, w: ApiWebinar, join: { livekit_url: string; token: string } | undefined, presenter?: string) {
  const t = n.t;
  if (!join) {
    // No host token: "ended" only when the webinar really ended; any other failure is a connection error to retry.
    const body = w.status === 'ended'
      ? html`<p>${t.studio_ended}</p><a class="btn btn--call" href="/app/webinars/${w.id}/results">${t.see_results}</a>`
      : html`<p class="alert" role="alert">${t.conn_error}</p><a class="btn btn--call" href="/app/webinars/${w.id}/studio">${t.try_again}</a>`;
    return layout({ ...n, active: 'webinars' }, t.studio_title, html`${webinarHead(n, w, 'studio')}
<section class="card narrow">${body}</section>`, { wide: true });
  }
  const strings = Object.fromEntries((['allow_devices', 'devices_denied', 'go_live', 'going_live', 'live_now', 'not_live', 'mute', 'unmute', 'cam_off', 'cam_on',
    'share_screen', 'stop_share', 'viewers', 'end_confirm', 'studio_ended', 'conn_lost', 'conn_error', 'screen_unsupported',
    'notice_warning', 'notice_from', 'status_live', 'status_off_air', 'pres_sharing', 'pres_taken', 'pres_revoked'] as const).map((k) => [k, t[k]]));
  const main = html`${presenter === undefined ? webinarHead(n, w, 'studio', true) : html`<h1>${w.title}</h1><p class="muted">${fill(t.pres_as, { name: presenter })}</p>`}
<div class="studio" id="studio" data-url="${join.livekit_url}" data-token="${join.token}" data-id="${w.id}" data-results="/app/webinars/${w.id}/results">
<div class="studio__stage">
<div class="stage"><video class="stage__main" autoplay muted playsinline></video><video class="stage__pip" autoplay muted playsinline hidden></video>
<p class="stage__st" role="status">${t.not_live}</p></div>
<div class="studio__others" data-others></div>
<p class="hint" data-share-note role="status" hidden></p>
<div class="devices">
<button type="button" class="btn btn--call" data-act="allow">${t.allow_devices}</button>
<label for="st-cam">${t.camera}</label><select id="st-cam" data-dev="videoinput" disabled></select>
<label for="st-mic">${t.microphone}</label><select id="st-mic" data-dev="audioinput" disabled></select>
<p class="vh" id="st-level-label">${t.level}</p>
<div class="meter" role="meter" aria-labelledby="st-level-label" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0"><span></span></div>
</div>
<div class="controls">
<button type="button" class="btn" data-act="live" disabled>${t.go_live}</button>
<button type="button" class="btn" data-act="mic" disabled>${t.mute}</button>
<button type="button" class="btn" data-act="cam" disabled>${t.cam_off}</button>
<button type="button" class="btn" data-act="screen" disabled>${t.share_screen}</button>
<span class="viewers" aria-live="polite" data-viewers>${fill(t.viewers, { n: '0' })}</span>
</div>
<p class="hint">${t.pip_hint}</p>
${presenter === undefined ? html`<button type="button" class="btn btn--danger" data-act="end">${t.end}</button>` : ''}
</div>
<div class="studio__side">
<section class="livestate" id="live-state" aria-label="${t.live_state}">
<h2>${t.live_state}</h2>
<p class="chips"><span class="chip" data-chip="offer" hidden><span class="chip__k">${t.live_offer}</span> <span class="chip__v"></span></span><span class="chip" data-chip="poll" hidden><span class="chip__k">${t.live_poll}</span> <span class="chip__v"></span></span></p>
<p class="muted livestate__none">${t.live_nothing}</p>
</section>
${presenter === undefined ? html`<section class="notices" id="notices" aria-labelledby="notices-h">
<h2 id="notices-h">${t.notices_title}</h2>
<p class="hint">${t.notices_hint}</p>
<p class="notices__empty muted">${t.notices_empty}</p>
<ol class="notices__list" aria-live="polite" aria-relevant="additions"></ol>
</section>` : ''}
${chatPanel(t)}
</div>
</div>`;
  return layout({ ...n, active: 'webinars' }, t.studio_title, main, {
    wide: true, data: { 'studio-copy': strings },
    scripts: [LIVEKIT_SCRIPT, '<script src="/assets/chat.js" defer></script>', '<script src="/assets/studio.js" defer></script>'],
  });
}

// ---------- account ----------

export type Scope = 'read' | 'write' | 'admin';
export const SCOPE_LIST: Scope[] = ['admin', 'write', 'read'];
export interface ApiKeyView {
  id: string; label: string | null; display: string; scope?: Scope; created_at: string; last_used_at: string | null; revoked_at: string | null; expires_at?: string | null;
}
export const WEBHOOK_EVENT_LIST = ['registration.created', 'webinar.live', 'webinar.ended', 'cta.clicked', 'chat.message', 'poll.answered', 'followup.sent'] as const;
export interface WebhookView {
  id: string; url: string; events: string[]; description: string | null; active: boolean; disabled_at: string | null; consecutive_failures: number; created_at: string;
  recent_deliveries: { id: string; event_type: string; status: 'pending' | 'delivered' | 'failed'; attempts: number; last_status: number | null; last_error: string | null; created_at: string }[];
}
export interface ConnectionView { client_id: string; name: string; client_uri: string | null; scope: Scope; connected_at: string; last_used_at: string | null }
export interface AuditView {
  id: string; created_at: string; actor: 'key' | 'session' | 'oauth' | 'agent'; key_id: string | null; tool: string | null; method: string; path: string; status: number; dry_run: boolean;
}
export interface AccountInfo {
  name: string; email: string | null; plan: string | null; billing_status: string; refundable_until: string | null;
  /** Billing gate closed (src/plans.ts billingOk): past_due beyond the grace, unpaid. */
  paused: boolean;
  keys: ApiKeyView[]; publishable_key: string; allowed_origins: string[];
  agent?: H; webhooks?: WebhookView[]; connections?: ConnectionView[]; audit?: AuditView[]; auditFilter?: { key?: string; tool?: string; all?: boolean };
}
export const mcpSnippet = (key: string) => JSON.stringify({
  mcpServers: { webinarclose: { type: 'http', url: MCP_URL, headers: { Authorization: `Bearer ${key}` } } },
}, null, 2);
export const mcpCli = (key: string) => `claude mcp add --transport http webinarclose ${MCP_URL} --header "Authorization: Bearer ${key}"`;

export function accountPage(n: Nav, a: AccountInfo) {
  const t = n.t;
  const jump: [string, string][] = [['agent', t.ai_title], ['mcp', t.mcp_title], ['keys', t.keys_title], ['apps', t.apps_title], ['webhooks', t.hooks_title], ['embed', t.embed_title], ['audit', t.audit_title]];
  const main = html`${settingsHead(n, 'agents')}
${billingNotice(n, a)}
<nav class="jump" aria-label="${t.acc_jump}"><ul>${jump.map(([id, label]) => html`<li><a href="#${id}">${label}</a></li>`)}</ul></nav>
${a.agent ?? ''}
<section class="card" id="mcp"><h2>${t.mcp_title}</h2><p class="muted">${t.mcp_hint}</p>
<p><a class="btn btn--call" href="/app/account/connect">${t.ag_open}</a></p>
${copyBox('mcp-json', mcpSnippet('wc_live_...'), t, 'JSON', true)}
${copyBox('mcp-cli', mcpCli('wc_live_...'), t, 'Claude Code')}
</section>
<section class="card" id="keys"><h2>${t.keys_title}</h2>
<p class="muted">${t.keys_intro}</p>
<div class="table-wrap table-wrap--stack"><table class="stack keys"><thead><tr><th scope="col">${t.api_key}</th><th scope="col">${t.key_scope}</th><th scope="col">${t.key_created}</th><th scope="col">${t.key_last_used}</th><th scope="col"><span class="vh">${t.key_revoke}</span></th></tr></thead>
<tbody>${a.keys.map((k) => html`<tr${k.revoked_at ? raw(' class="revoked"') : ''}><td data-label="${t.api_key}"><span><code>${k.display}</code>${k.label ? html`<br><span class="muted">${k.label}</span>` : ''}</span></td>
<td data-label="${t.key_scope}">${k.scope ? html`<span><span class="scope scope--${k.scope}">${t[`scope_${k.scope}`]}</span></span>` : ''}</td>
<td data-label="${t.key_created}">${whenShort(k.created_at, n.lang)}</td><td data-label="${t.key_last_used}">${k.last_used_at ? whenShort(k.last_used_at, n.lang) : t.never}</td>
<td class="stack__act">${k.revoked_at ? t.key_revoked : html`<button type="button" class="btn btn--quiet" data-api="DELETE /app/api/v1/keys/${k.id}" data-confirm="${t.key_revoke_confirm}" data-reload>${t.key_revoke}</button>`}</td></tr>`)}</tbody></table></div>
<form class="api-form" data-api="POST /app/api/v1/keys" data-show-key="#new-key" novalidate>
<label for="key-label">${t.key_label}</label>
<input type="text" id="key-label" name="label" maxlength="100" data-optional>
<label for="key-scope">${t.key_scope}</label>
<select id="key-scope" name="scope" aria-describedby="key-scope-hint">${SCOPE_LIST.map((x) => html`<option value="${x}"${x === 'read' ? raw(' selected') : ''}>${t[`scope_${x}`]}</option>`)}</select>
<p class="hint" id="key-scope-hint">${t.key_scope_hint}</p>
<button class="btn" type="submit" data-busy="${t.saving}">${t.key_create}</button>${formError}
</form>
<div id="new-key" class="newkey" hidden><h3>${t.key_new_title}</h3><p class="alert">${t.key_new_hint}</p>${copyBox('new-key-value', '', t, t.api_key)}</div>
</section>
${appsSection(n, a.connections ?? [])}
${hooksSection(n, a.webhooks ?? [])}
<section class="card" id="embed"><h2>${t.embed_title}</h2>
${copyBox('pub-key', a.publishable_key, t, t.publishable_key)}
<form class="api-form" data-api="PUT /app/api/v1/embed" data-done="saved" novalidate>
<label for="origins">${t.allowed_origins}</label>
<textarea id="origins" name="allowed_origins" data-type="lines" rows="3" class="mono">${a.allowed_origins.join('\n')}</textarea>
<button class="btn" type="submit" data-busy="${t.saving}" data-saved="${t.saved}">${t.save}</button>${formError}
</form></section>
${auditSection(n, a)}
`;
  return layout({ ...n, active: 'account' }, t.set_agents, main, { wide: true });
}

// ---------- settings (round 2): General, Email, Agents & API (accountPage), Billing, Privacy ----------

export type SettingsTab = 'general' | 'email' | 'agents' | 'billing' | 'privacy';
const SETTINGS_TABS: [SettingsTab, string][] = [['general', '/app/settings'], ['email', '/app/settings/email'], ['agents', '/app/account'], ['billing', '/app/settings/billing'], ['privacy', '/app/settings/privacy']];
export function settingsHead(n: Nav, tab: SettingsTab) {
  const t = n.t;
  return html`<h1 class="settings-h">${t.set_title}</h1>
<nav class="tabs" aria-label="${t.set_nav}">${SETTINGS_TABS.map(([k, href]) => html`<a href="${href}"${k === tab ? raw(' aria-current="page"') : ''}>${t[`set_${k}`]}</a>`)}</nav>`;
}
/** Payment trouble shows on every settings page, not only under Billing. */
function billingNotice(n: Nav, a: { billing_status: string; paused: boolean }) {
  const t = n.t, bs = a.billing_status;
  const notice = a.paused ? t.billing_notice_paused : bs === 'past_due' ? t.billing_notice_past_due : bs === 'trialing' ? t.billing_notice_trialing : undefined;
  return notice ? html`<p class="alert${a.paused ? ' alert--urgent' : ''}" id="billing-notice">${notice}</p>` : '';
}
/** A server-side form result: saved, or the field errors from /v1 next to the form. */
export type FormResult = { saved?: boolean; errors?: string[] };
export const formResult = (n: Nav, r?: FormResult) => (r?.errors?.length
  ? html`<ul class="errors" role="alert">${r.errors.map((e) => html`<li>${e}</li>`)}</ul>`
  : r?.saved ? html`<p class="form-msg" role="status">${n.t.saved}</p>` : '');

export interface GeneralView { name: string; email: string | null; page_defaults: { logo_url?: string; brand_color?: string; language?: string; timezone?: string }; billing_status: string; paused: boolean }
export function generalPage(n: Nav, g: GeneralView, r?: FormResult, form?: Record<string, string>) {
  const t = n.t, d = g.page_defaults, v = (k: string, cur?: string) => form?.[k] ?? cur ?? '';
  const main = html`${settingsHead(n, 'general')}
${billingNotice(n, g)}
<section class="card narrow"><p class="muted">${t.gen_intro}</p>
<dl class="facts"><div><dt>${t.account_email}</dt><dd>${g.email ?? '-'}</dd></div></dl>
<form method="post" action="/app/settings" novalidate>${csrfInput(n)}
<label for="g-name">${t.gen_name}</label>
<input type="text" id="g-name" name="name" required maxlength="100" value="${v('name', g.name)}" aria-describedby="g-name-h"><p class="hint" id="g-name-h">${t.gen_name_hint}</p>
<h2>${t.new_webinar}</h2><p class="hint">${t.gen_new_only}</p>
<label for="g-logo">${t.gen_logo}</label>
<input type="url" id="g-logo" name="logo_url" maxlength="500" placeholder="https://" class="mono" spellcheck="false" value="${v('logo_url', d.logo_url)}" aria-describedby="g-logo-h"><p class="hint" id="g-logo-h">${t.gen_logo_hint}</p>
<label for="g-brand">${t.gen_brand}</label>
<input type="text" id="g-brand" name="brand_color" maxlength="7" pattern="#[0-9a-fA-F]{6}" placeholder="#1A73E8" class="mono" spellcheck="false" value="${v('brand_color', d.brand_color)}" aria-describedby="g-brand-h"><p class="hint" id="g-brand-h">${t.gen_brand_hint}</p>
<label for="g-tz">${t.gen_tz}</label>
<input type="text" id="g-tz" name="timezone" maxlength="64" placeholder="Europe/Amsterdam" spellcheck="false" value="${v('timezone', d.timezone)}" aria-describedby="g-tz-h"><p class="hint" id="g-tz-h">${t.gen_tz_hint}</p>
<label for="g-lang">${t.gen_lang}</label>
<select id="g-lang" name="language" aria-describedby="g-lang-h">${[['', t.gen_unset], ['en', t.lang_en], ['nl', t.lang_nl]].map(([k, label]) => html`<option value="${k}"${v('language', d.language) === k ? raw(' selected') : ''}>${label}</option>`)}</select>
<p class="hint" id="g-lang-h">${t.gen_lang_hint}</p>
<button class="btn btn--call" type="submit">${t.save}</button>
${formResult(n, r)}
</form></section>`;
  return layout({ ...n, active: 'account' }, t.set_general, main, { wide: true });
}

/** Minutes before the start as an amount and unit for the form (days or hours when it divides evenly). */
export const splitOffset = (min: number): [number, 'days' | 'hours' | 'minutes'] => {
  const m = Math.abs(min);
  return m % 1440 === 0 ? [m / 1440, 'days'] : m % 60 === 0 ? [m / 60, 'hours'] : [m, 'minutes'];
};
export const UNIT_MIN = { minutes: 1, hours: 60, days: 1440 } as const;
type SlotView = { enabled: boolean; offset_minutes: number };
/** On/off and (reminders) timing for one mail. Names: {p}enabled, {p}amount, {p}unit. */
function timingFields(n: Nav, id: string, kind: string, slot: SlotView, opts: { prefix?: string; locked?: boolean } = {}) {
  const t = n.t, p = opts.prefix ?? '', dis = opts.locked ? raw(' disabled') : '';
  if (kind === 'confirmation') return html`<p class="hint timing">${t.tm_always}</p>`;
  const [amount, unit] = splitOffset(slot.offset_minutes);
  return html`<fieldset class="timing"${dis}><legend class="vh">${mailKind(t, kind)}</legend>
<label class="check"><input type="checkbox" name="${p}enabled" value="1" data-timing="enabled"${slot.enabled ? raw(' checked') : ''}> <span>${t.tm_send}</span></label>
${kind === 'live' ? html`<p class="hint">${t.tm_at_start}</p>` : html`<div class="timing__when">
<label for="${id}-amt" class="vh">${t.tm_amount}</label><input type="number" id="${id}-amt" name="${p}amount" data-timing="amount" min="1" max="10080" step="1" value="${amount}" inputmode="numeric">
<label for="${id}-unit" class="vh">${t.tm_unit}</label><select id="${id}-unit" name="${p}unit" data-timing="unit">${(['minutes', 'hours', 'days'] as const).map((u) => html`<option value="${u}"${u === unit ? raw(' selected') : ''}>${t[`tm_${u}`]}</option>`)}</select>
<span>${t.tm_before}</span></div><p class="hint">${opts.locked ? t.tm_locked : t.tm_bounds}</p>`}
</fieldset>`;
}

export interface EmailSettingsView {
  email: string | null; mail_from_name: string | null; mail_reply_to: string | null; mail_footer: string | null;
  mail_schedule: Record<'reminder_24h' | 'reminder_1h' | 'live', SlotView>; latest?: { id: string; title: string }; billing_status: string; paused: boolean;
}
export function emailSettingsPage(n: Nav, e: EmailSettingsView, r?: FormResult, form?: Record<string, string>) {
  const t = n.t, v = (k: string, cur: string | null) => form?.[k] ?? cur ?? '';
  const main = html`${settingsHead(n, 'email')}
${billingNotice(n, e)}
<section class="card narrow"><p class="muted">${t.es_intro}</p>
<form method="post" action="/app/settings/email" novalidate>${csrfInput(n)}
<label for="e-from">${t.es_from}</label>
<input type="text" id="e-from" name="mail_from_name" maxlength="60" value="${v('mail_from_name', e.mail_from_name)}" aria-describedby="e-from-h"><p class="hint" id="e-from-h">${t.es_from_hint}</p>
<label for="e-reply">${t.es_reply}</label>
<input type="email" id="e-reply" name="mail_reply_to" maxlength="254" spellcheck="false" value="${v('mail_reply_to', e.mail_reply_to)}" aria-describedby="e-reply-h"><p class="hint" id="e-reply-h">${fill(t.es_reply_hint, { email: e.email ?? '-' })}</p>
<label for="e-footer">${t.es_footer}</label>
<textarea id="e-footer" name="mail_footer" rows="3" maxlength="500" aria-describedby="e-footer-h">${v('mail_footer', e.mail_footer)}</textarea><p class="hint" id="e-footer-h">${t.es_footer_hint}</p>
<h2>${t.es_sched_title}</h2><p class="hint">${t.es_sched_intro}</p>
<ol class="sched">${(['reminder_24h', 'reminder_1h', 'live'] as const).map((k) => html`<li><h3>${mailKind(t, k)}</h3>${timingFields(n, `es-${k}`, k, e.mail_schedule[k], { prefix: `${k}.` })}</li>`)}</ol>
<button class="btn btn--call" type="submit">${t.save}</button>
${formResult(n, r)}
</form></section>
<section class="card narrow" aria-labelledby="es-test-h"><h2 id="es-test-h">${t.es_test_title}</h2>
${e.latest && e.email ? html`<p class="muted">${fill(t.es_test_hint, { title: e.latest.title, email: e.email })}</p>
<form class="api-form" data-api="POST /app/api/v1/webinars/${e.latest.id}/emails/test" novalidate><input type="hidden" name="kind" value="confirmation">
<button class="btn" type="submit" data-busy="${t.saving}" data-saved="${fill(t.em_test_sent, { to: e.email })}">${t.es_test}</button>${formError}</form>`
    : html`<p class="muted">${e.email ? t.es_test_none : t.em_test_none}</p>`}
</section>`;
  return layout({ ...n, active: 'account' }, t.set_email, main, { wide: true });
}

export interface BillingView {
  plan: string | null; billing_status: string; refundable_until: string | null; paused: boolean;
  addon?: { on: boolean; flash?: 'on' | 'off'; where: string }; // the agent add-on; undefined = not offered on this server or account
}
export function billingPage(n: Nav, a: BillingView) {
  const t = n.t, bs = a.billing_status;
  const status = (t as Record<string, string>)[`bs_${bs}`] ?? bs;
  const stripe = bs !== 'manual';
  const urgent = a.paused || bs === 'past_due';
  const main = html`${settingsHead(n, 'billing')}
${billingNotice(n, a)}
<section class="card narrow" id="billing">
<dl class="facts">
<div><dt>${t.plan}</dt><dd>${a.plan ? a.plan[0]!.toUpperCase() + a.plan.slice(1) : t.plan_none}</dd></div>
<div><dt>${t.billing_status}</dt><dd>${status}</dd></div>
${a.refundable_until ? html`<div><dt>${t.refund_until}</dt><dd>${when(a.refundable_until, n.lang)}</dd></div>` : ''}
</dl>
${stripe ? html`<form method="post" action="/app/billing/portal" class="billing-form">${csrfInput(n)}<button class="btn${urgent ? ' btn--call' : ''}" type="submit">${t.billing_manage}</button><p class="hint">${t.bl_portal_hint}</p></form>
`
    : html`<p class="hint">${t.billing_manual_hint}</p>`}
</section>
${a.addon ? addonCard(n, a.addon, bs === 'active' || bs === 'trialing') : ''}`;
  return layout({ ...n, active: 'account' }, t.set_billing, main, { wide: true });
}

/** Settings > Billing: the agent add-on (Webinarclose AI) on or off. Adding needs an active subscription. */
function addonCard(n: Nav, a: { on: boolean; flash?: 'on' | 'off'; where: string }, canAdd: boolean) {
  const t = n.t;
  return html`<section class="card narrow" id="agent-addon" aria-labelledby="addon-h">
<h2 id="addon-h">${t.addon_title} <span class="status status--${a.on ? 'live' : 'ended'}">${a.on ? t.ai_status_on : t.ai_status_off}</span></h2>
${a.flash ? html`<p class="form-msg" role="status">${a.flash === 'on' ? t.addon_added : t.addon_removed}</p>` : ''}
<p class="muted">${fill(t.addon_body, { where: a.where })}</p>
<p><strong>${t.addon_price}</strong></p>
<form method="post" action="/app/billing/agent-addon">${csrfInput(n)}<input type="hidden" name="enabled" value="${a.on ? '0' : '1'}">
${a.on ? html`<button class="btn btn--quiet" type="submit">${t.addon_remove}</button><p class="hint">${t.addon_remove_hint}</p>`
    : canAdd ? html`<button class="btn" type="submit">${t.addon_add}</button><p class="hint">${t.addon_add_hint}</p>` : html`<p class="hint">${t.addon_err_billing}</p>`}
</form>
</section>`;
}

export function privacyPage(n: Nav, a: { billing_status: string; paused: boolean; canDelete: boolean }, error?: string) {
  const t = n.t;
  const main = html`${settingsHead(n, 'privacy')}
${billingNotice(n, a)}
<p class="muted">${t.pv_intro}</p>
<section class="card narrow" aria-labelledby="pv-ex"><h2 id="pv-ex">${t.pv_export}</h2><p class="muted">${t.pv_export_hint}</p>
<a class="btn" href="/app/settings/privacy/export" download>${t.pv_export_btn}</a></section>
<section class="card narrow" id="sessions"><h2>${t.logout_all_title}</h2><p class="muted">${t.logout_all_hint}</p>
<form method="post" action="/app/logout-all">${csrfInput(n)}<button class="btn btn--danger" type="submit">${t.logout_all}</button></form>
</section>
<section class="card narrow" aria-labelledby="pv-del"><h2 id="pv-del">${t.pv_delete}</h2><p class="muted">${t.pv_delete_hint}</p>
${a.canDelete ? html`<form method="post" action="/app/settings/privacy/delete" novalidate>${csrfInput(n)}
<label for="pv-confirm">${t.pv_delete_label}</label>
<input type="text" id="pv-confirm" name="confirm" required autocomplete="off" spellcheck="false" class="mono" pattern="DELETE"${error ? raw(' aria-invalid="true" aria-describedby="pv-err"') : ''}>
${error ? html`<p class="form-msg err" id="pv-err" role="alert">${error}</p>` : ''}
<button class="btn btn--danger" type="submit">${t.pv_delete_btn}</button></form>`
    : html`<p class="hint">${t.pv_delete_key}</p>`}
</section>`;
  return layout({ ...n, active: 'account' }, t.set_privacy, main, { wide: true });
}

const scopeChip = (t: HostCopy, x: Scope) => html`<span class="scope scope--${x}">${t[`scope_${x}`]}</span>`;
const evLabel = (t: HostCopy, ev: string) => (t as Record<string, string>)[`ev_${ev}`] ?? ev;

/** OAuth connections (GET /v1/oauth/connections); revoke via the proxy (DELETE /v1/oauth/connections/:client_id). */
function appsSection(n: Nav, list: ConnectionView[]) {
  const t = n.t;
  return html`<section class="card" id="apps"><h2>${t.apps_title}</h2><p class="muted">${t.apps_intro}</p>
${list.length ? html`<ul class="rows rows--plain">${list.map((c) => html`<li class="row app-row"><span class="row__main"><strong>${c.name}</strong>
<span class="muted">${c.client_uri ? html`${c.client_uri} · ` : ''}${t.app_connected} ${whenShort(c.connected_at, n.lang)} · ${t.key_last_used} ${c.last_used_at ? whenShort(c.last_used_at, n.lang) : t.never}</span></span>
${scopeChip(t, c.scope)}
<button type="button" class="btn btn--quiet" data-api="DELETE /app/api/v1/oauth/connections/${encodeURIComponent(c.client_id)}" data-confirm="${t.app_revoke_confirm}" data-reload>${t.app_revoke}</button></li>`)}</ul>`
    : html`<p class="muted">${t.apps_empty}</p>`}
</section>`;
}

/** Webhooks (GET /v1/webhooks with the last 10 deliveries each); create and delete via the proxy, secret shown once. */
function hooksSection(n: Nav, list: WebhookView[]) {
  const t = n.t;
  const delStatus = (s: string) => (t as Record<string, string>)[`del_${s}`] ?? s;
  const hook = (h: WebhookView) => html`<li class="hook">
<div class="hook__head"><code class="hook__url">${h.url}</code>
<span class="status${h.active && !h.disabled_at ? '' : ' status--ended'}">${h.active && !h.disabled_at ? t.hook_active : t.hook_off}</span></div>
${h.description ? html`<p class="muted">${h.description}</p>` : ''}
<p class="evs">${h.events.map((e) => html`<span class="ev" title="${e}">${evLabel(t, e)}</span>`)}</p>
${h.consecutive_failures ? html`<p class="hint">${fill(t.hook_failures, { n: String(h.consecutive_failures) })}</p>` : ''}
<details><summary class="small">${t.hook_deliveries}</summary>
${h.recent_deliveries.length ? html`<div class="table-wrap"><table><thead><tr><th scope="col">${t.col_when}</th><th scope="col">${t.col_event}</th><th scope="col">${t.col_status}</th><th scope="col">${t.col_attempts}</th></tr></thead>
<tbody>${h.recent_deliveries.map((d) => html`<tr><td>${when(d.created_at, n.lang)}</td><td><code>${d.event_type}</code></td>
<td><span class="del del--${d.status}">${delStatus(d.status)}</span>${d.last_status ? html` <span class="muted">HTTP ${d.last_status}</span>` : ''}${d.last_error ? html`<br><span class="muted small">${d.last_error}</span>` : ''}</td><td>${d.attempts}</td></tr>`)}</tbody></table></div>`
    : html`<p class="muted">${t.hook_no_deliveries}</p>`}
</details>
<button type="button" class="btn btn--quiet btn--danger" data-api="DELETE /app/api/v1/webhooks/${h.id}" data-confirm="${t.hook_delete_confirm}" data-reload>${t.hook_delete}</button>
</li>`;
  return html`<section class="card" id="webhooks"><h2>${t.hooks_title}</h2><p class="muted">${t.hooks_intro}</p>
${list.length ? html`<ul class="hooks">${list.map(hook)}</ul>` : html`<p class="muted">${t.hooks_empty}</p>`}
<form class="api-form" data-api="POST /app/api/v1/webhooks" data-show-key="#new-hook" data-key-field="secret" novalidate>
<label for="hook-url">${t.hook_url}</label>
<input type="url" id="hook-url" name="url" required maxlength="500" placeholder="https://" class="mono" spellcheck="false">
<label for="hook-desc">${t.hook_desc}</label>
<input type="text" id="hook-desc" name="description" maxlength="200" data-optional>
<fieldset class="evpick"><legend>${t.hook_events}</legend>
${WEBHOOK_EVENT_LIST.map((e) => html`<label class="check"><input type="checkbox" name="events" value="${e}" data-type="list"${e === 'registration.created' ? raw(' checked') : ''}> <span>${evLabel(t, e)} <code class="muted">${e}</code></span></label>`)}
</fieldset>
<button class="btn" type="submit" data-busy="${t.saving}">${t.hook_create}</button>${formError}
</form>
<div id="new-hook" class="newkey" hidden><h3>${t.hook_secret_title}</h3><p class="alert">${t.hook_secret_hint}</p>${copyBox('new-hook-value', '', t, t.hook_secret_title)}<p class="hint">${t.hook_reload}</p></div>
</section>`;
}

/** The last 50 audited /v1 writes (GET /v1/audit), filtered by key and MCP tool with a plain GET form; 10 shown until Show more. */
const AUDIT_FIRST = 10;
function auditSection(n: Nav, a: AccountInfo) {
  const t = n.t;
  const rows = a.audit ?? [], f = a.auditFilter ?? {};
  const keys = new Map(a.keys.map((k) => [k.id, k]));
  const who = (r: AuditView) => {
    if (r.actor === 'session') return html`${t.who_session}`;
    if (r.actor === 'agent') return html`${t.who_agent}`;
    const k = r.key_id ? keys.get(r.key_id) : undefined;
    const name = k ? html`<code>${k.display}</code>${k.label ? html` <span class="muted">${k.label}</span>` : ''}` : html`${t.who_key_gone}`;
    return r.actor === 'oauth' ? html`${t.who_oauth}<br>${name}` : name;
  };
  const filtered = !!(f.key || f.tool);
  const shown = f.all ? rows : rows.slice(0, AUDIT_FIRST);
  const moreHref = `/app/account?${new URLSearchParams({ ...(f.key ? { audit_key: f.key } : {}), ...(f.tool ? { audit_tool: f.tool } : {}), audit_all: '1' })}#audit`;
  return html`<section class="card" id="audit"><h2>${t.audit_title}</h2><p class="muted">${t.audit_intro}</p>
<form method="get" action="/app/account" class="filters">
<div><label for="audit-key">${t.audit_key}</label><select id="audit-key" name="audit_key"><option value="">${t.audit_all}</option>
${a.keys.map((k) => html`<option value="${k.id}"${f.key === k.id ? raw(' selected') : ''}>${k.display}${k.label ? ` (${k.label})` : ''}</option>`)}</select></div>
<div><label for="audit-tool">${t.audit_tool}</label><input type="text" id="audit-tool" name="audit_tool" value="${f.tool ?? ''}" maxlength="40" pattern="[a-z_]{3,40}" class="mono" spellcheck="false" placeholder="create_webinar"></div>
<div class="filters__go"><button class="btn btn--quiet" type="submit">${t.audit_filter}</button>${filtered ? html`<a class="btn btn--quiet" href="/app/account#audit">${t.audit_clear}</a>` : ''}</div>
</form>
${rows.length ? html`<div class="table-wrap table-wrap--stack"><table class="stack audit"><thead><tr><th scope="col">${t.col_when}</th><th scope="col">${t.col_who}</th><th scope="col">${t.col_tool}</th><th scope="col">${t.col_route}</th><th scope="col">${t.col_status}</th><th scope="col">${t.col_dry}</th></tr></thead>
<tbody>${shown.map((r) => html`<tr><td data-label="${t.col_when}">${whenShort(r.created_at, n.lang)}</td><td data-label="${t.col_who}"><span>${who(r)}</span></td><td data-label="${t.col_tool}">${r.tool ? html`<code>${r.tool}</code>` : '-'}</td>
<td data-label="${t.col_route}" class="audit__route"><code title="${r.method} ${r.path}">${r.method} ${r.path}</code></td><td data-label="${t.col_status}"><span class="code code--${r.status < 300 ? 'ok' : r.status < 500 ? 'warn' : 'bad'}">${r.status}</span></td><td data-label="${t.col_dry}">${r.dry_run ? t.yes : '-'}</td></tr>`)}</tbody></table></div>
${shown.length < rows.length ? html`<p><a class="btn btn--quiet" href="${moreHref}">${fill(t.audit_more, { n: String(rows.length - shown.length) })}</a></p>` : ''}`
    : html`<p class="muted">${filtered ? t.audit_no_match : t.audit_empty}</p>`}
</section>`;
}

// ---------- claim page (after Stripe checkout) ----------

export type ClaimView =
  | { kind: 'key'; apiKey: string; plan: string; mailed: boolean }
  | { kind: 'not_ready'; next?: string; again: string } | { kind: 'already_claimed' } | { kind: 'claim_expired' } | { kind: 'bad' };
export function claimPage(n: Nav, v: ClaimView) {
  const t = n.t;
  let main: H;
  let refresh: string | undefined;
  switch (v.kind) {
    case 'key':
      main = html`<section class="card narrow">
<h1>${t.claim_title}</h1>
<p>${t.claim_intro}</p>
${copyBox('claim-key', v.apiKey, t, t.api_key, true)}
<a class="btn btn--call btn--block" href="/app">${t.claim_dashboard}</a>
${v.mailed ? html`<p class="hint">${t.claim_mail}</p>` : ''}
<h2>${t.claim_mcp}</h2>
<p class="muted">${t.claim_mcp_hint}</p>
${copyBox('claim-mcp', mcpSnippet(v.apiKey), t, 'JSON', true)}
${copyBox('claim-cli', mcpCli(v.apiKey), t, t.claim_cli)}
</section>`;
      break;
    case 'not_ready':
      // The Stripe webhook usually lands within seconds. next: the same URL with the try counter up; none after ~2 minutes.
      if (v.next) {
        refresh = `3;url=${v.next}`;
        main = html`<section class="card narrow"><h1>${t.claim_wait_title}</h1><p class="muted">${t.claim_wait_body}</p><div class="spinner" aria-hidden="true"></div></section>`;
      } else {
        main = html`<section class="card narrow"><h1>${t.claim_wait_title}</h1><p>${t.claim_slow}</p><p class="muted">${t.claim_slow_hint}</p><a class="btn btn--call" href="${v.again}">${t.try_again}</a></section>`;
      }
      break;
    case 'already_claimed':
      main = html`<section class="card narrow"><h1>${t.claim_done_title}</h1><p class="muted">${t.claim_done_body}</p><a class="btn btn--call" href="/app">${t.claim_dashboard}</a></section>`;
      break;
    case 'claim_expired':
      main = html`<section class="card narrow"><h1>${t.claim_expired_title}</h1><p class="muted">${t.claim_expired_body}</p><a class="btn btn--call" href="/app/login">${t.login_cta}</a></section>`;
      break;
    case 'bad':
      main = html`<section class="card narrow"><h1>${t.claim_bad}</h1><a class="btn btn--call" href="/app/login">${t.login_cta}</a></section>`;
      break;
  }
  // The key is shown once: a language switch would reload the page and lose it, so the key view has no toggle.
  return layout({ ...n, hideLang: v.kind === 'key' }, v.kind === 'key' ? t.claim_title : t.claim_wait_title, main, { refresh });
}

// ---------- emails tab ----------

/** GET /v1/webinars/:id/emails (src/emails-api.ts emailTexts). */
interface EmailText { effective: string; default: string; overridden: boolean; preview: string }
export interface EmailsView {
  emails_enabled: boolean; merge_fields: string[];
  kinds: { kind: string; send: { when: 'on_registration' | 'before_start' | 'at_start'; offset_minutes: number | null; scheduled_at: string | null; enabled?: boolean }; subject: EmailText; intro: EmailText }[];
}
const mailKind = (t: HostCopy, k: string) => (t as Record<string, string>)[`mk_${k}`] ?? k;

export function emailsPage(n: Nav, w: ApiWebinar, v: EmailsView) {
  const t = n.t;
  const sendWhen = (s: EmailsView['kinds'][number]['send']) => {
    if (s.when === 'on_registration') return t.em_when_registration;
    if (s.enabled === false) return t.tm_off;
    if (s.when === 'at_start') return t.em_when_start;
    const [a, u] = splitOffset(s.offset_minutes ?? 0);
    const one = { hours: t.em_hour, days: t.em_day, minutes: t.em_minute }[u], many = { hours: t.em_hours, days: t.em_days, minutes: t.em_minutes }[u];
    return fill(t.em_when_before, { n: a === 1 ? one : fill(many, { n: String(a) }) });
  };
  // After the end nothing can change (the mails went out); while live only the texts of later mails could, but the
  // timing is fixed. Read-only after the end: inputs disabled, no save buttons.
  const ended = w.status === 'ended', locked = w.status !== 'scheduled';
  const ro = ended ? raw(' disabled') : '';
  const mail = (k: EmailsView['kinds'][number], i: number) => html`<li><form class="card mail-form${k.send.enabled === false ? ' mail-form--off' : ''}" data-kind="${k.kind}" novalidate>
<div class="mail-form__head"><span class="mail-form__num" aria-hidden="true">${i + 1}</span><div><h2 id="mh-${k.kind}">${mailKind(t, k.kind)}</h2>
<p class="muted">${sendWhen(k.send)}${k.send.scheduled_at && w.status === 'scheduled' ? html` · ${when(k.send.scheduled_at, n.lang)}` : ''}</p></div></div>
${ended ? '' : timingFields(n, `mt-${k.kind}`, k.kind, { enabled: k.send.enabled !== false, offset_minutes: k.send.offset_minutes ?? 0 }, { locked })}
<label for="ms-${k.kind}">${t.em_subject_label}</label>
<input type="text" id="ms-${k.kind}" name="subject" maxlength="200"${ro} value="${k.subject.overridden ? k.subject.effective : ''}" placeholder="${k.subject.default}" aria-describedby="ms-${k.kind}-d">
${ended ? '' : html`<p class="hint" id="ms-${k.kind}-d">${k.subject.overridden ? t.em_own : t.em_default}</p>`}
<label for="mi-${k.kind}">${t.mail_intro}</label>
<textarea id="mi-${k.kind}" name="intro" rows="3" maxlength="2000"${ro} placeholder="${k.intro.default}" aria-describedby="mi-${k.kind}-d">${k.intro.overridden ? k.intro.effective : ''}</textarea>
${ended ? '' : html`<p class="hint" id="mi-${k.kind}-d">${k.intro.overridden ? t.em_own : t.em_default}</p>`}
<div class="mail-form__act">
${ended ? '' : html`<button class="btn" type="submit">${t.em_save}</button>`}
<button class="btn btn--quiet" type="button" data-mail-preview>${t.em_preview}</button>
<button class="btn btn--quiet" type="button" data-mail-test${v.emails_enabled ? '' : raw(' disabled')}>${t.em_test}</button>
${!ended && (k.subject.overridden || k.intro.overridden) ? html`<button class="link" type="button" data-mail-reset>${t.em_reset}</button>` : ''}
</div>
${formError}
</form></li>`;
  const copy = {
    saved: t.saved, error: t.error_generic, test_sent: t.em_test_sent, no_account_email: t.em_test_none, rate_limited: t.em_test_rate,
    preview_of: t.em_preview_of, kinds: Object.fromEntries(v.kinds.map((k) => [k.kind, mailKind(t, k.kind)])),
  };
  const main = html`${webinarHead(n, w, 'emails')}
<p class="muted lead-in">${ended ? t.em_intro_ended : t.em_intro}</p>
${ended ? html`<p class="alert">${t.em_ended_note}</p>` : ''}
<div class="editor" id="mail-editor" data-id="${w.id}">
<div class="mail-list">
${ended ? '' : html`<form class="api-form card mail-switch" data-api="PATCH /app/api/v1/webinars/${w.id}" data-done="saved" data-reload-on-save novalidate>
<label class="check"><input type="checkbox" name="emails_enabled" data-type="boolean"${w.emails_enabled ? raw(' checked') : ''}> <span>${t.em_on}</span></label>
${w.emails_enabled ? '' : html`<p class="alert">${t.em_off_note}</p>`}
<button class="btn btn--quiet" type="submit" data-busy="${t.saving}" data-saved="${t.saved}">${t.save}</button>${formError}
</form>
<section class="card mail-fields" aria-labelledby="mf-h"><h2 id="mf-h">${t.em_fields}</h2><p class="hint">${t.em_fields_hint}</p>
<p class="chips">${[...new Set(v.merge_fields)].map((f) => html`<button type="button" class="chip chip--btn mono" data-merge="{${f}}">{${f}}</button>`)}</p></section>`}
<ol class="mails">${v.kinds.map(mail)}</ol>
<section class="card" aria-labelledby="after-h"><h2 id="after-h">${t.em_after_title}</h2>
<h3>${t.em_replay}</h3><p class="muted">${t.em_replay_body}</p>
<h3>${t.em_followup}</h3><p class="muted">${t.em_followup_body}</p>
<a class="btn btn--quiet" href="/app/webinars/${w.id}/results#call-list">${t.em_open_results}</a>
</section>
</div>
<section class="editor__preview" id="preview" aria-label="${t.em_preview}">
<h2>${t.em_preview}</h2><p class="hint">${t.em_preview_hint}</p>
<p class="mail-subj" aria-live="polite"><span class="muted" data-preview-of></span><br><strong data-preview-subject></strong></p>
<ul class="errors" hidden></ul>
<iframe title="${t.em_preview}" sandbox="" class="preview preview--mail" src="about:blank"></iframe>
</section>
</div>`;
  return layout({ ...n, active: 'webinars' }, t.em_title, main, { wide: true, data: { 'mail-copy': copy } });
}

// ---------- registrant detail ----------

/** GET /v1/registrations/:id/context (src/followups.ts), the parts the page shows. */
export interface LeadContextView {
  registration: { id: string; email: string; name: string; answers: Record<string, unknown>; utm: Record<string, string>; source: string; created_at: string };
  watch: { minutes: number; pct: number; duration_min: number; sessions: number };
  chat: { text: string; hidden: boolean; offset: string }[];
  polls: { question: string; answers: string[] }[];
  cta_clicks: { key: string | null; offset: string }[];
  score: { score: number; tier: Tier; next_step: string; reasons: { text: string; points: number }[] };
  mail: { unsubscribed: boolean; suppressed: boolean; outbox: { kind: string; status: string; send_at: string; sent_at: string | null }[]; followup: { status: string; subject: string } | null };
  other_registrations: { webinar_id: string; webinar_title: string; starts_at: string; attended: boolean }[];
}

export function registrantPage(n: Nav, w: ApiWebinar, x: LeadContextView) {
  const t = n.t, r = x.registration;
  const st: RegFilter = x.watch.sessions > 0 ? 'attended' : w.status === 'ended' ? 'noshow' : 'pending';
  const fieldsDef = resolveFields(w.page);
  const answers = fieldsDef.filter((f) => r.answers[f.key] !== undefined && r.answers[f.key] !== '');
  const msLabel = (s: string) => (t as Record<string, string>)[`ms_${s}`] ?? s;
  const list = <T>(items: T[], f: (i: T) => H) => (items.length ? html`<ul class="plain">${items.map((i) => html`<li>${f(i)}</li>`)}</ul>` : html`<p class="muted">${t.reg_none}</p>`);
  const main = html`${webinarHead(n, w, 'registrants')}
<p class="crumb"><a href="/app/webinars/${w.id}/registrants">${t.reg_back}</a></p>
<div class="head"><h2 class="h1ish">${r.name}</h2><span class="rst rst--${st}">${regLabel(t, st)}</span></div>
<p><a href="mailto:${r.email}">${r.email}</a></p>
${x.mail.suppressed ? html`<p class="alert">${t.reg_suppressed}</p>` : x.mail.unsubscribed ? html`<p class="alert">${t.reg_unsub}</p>` : ''}
<div class="grid2">
<div>
<section class="card"><h2>${t.reg_detail}</h2><dl class="facts">
<div><dt>${t.reg_registered}</dt><dd>${when(r.created_at, n.lang)}</dd></div>
<div><dt>${t.reg_source}</dt><dd>${r.utm.source ?? r.source}</dd></div>
<div><dt>${t.reg_watch}</dt><dd>${x.watch.sessions ? fill(t.reg_watch_val, { min: String(x.watch.minutes), total: String(x.watch.duration_min), pct: String(x.watch.pct) }) : '-'}</dd></div>
<div><dt>${t.reg_sessions}</dt><dd>${x.watch.sessions}</dd></div>
${answers.map((f) => html`<div><dt>${f.label}</dt><dd>${String(r.answers[f.key])}</dd></div>`)}
</dl></section>
<section class="card"><h2>${t.reg_activity}</h2>
<h3>${t.reg_chat}</h3>${list(x.chat.filter((m) => !m.hidden), (m) => html`<span class="muted mono">${m.offset}</span> ${m.text}`)}
<h3>${t.reg_polls}</h3>${list(x.polls, (p) => html`${p.question}: <strong>${p.answers.join(', ')}</strong>`)}
<h3>${t.reg_ctas}</h3>${list(x.cta_clicks, (c) => html`<span class="muted mono">${c.offset}</span> ${c.key ?? ''}`)}
</section>
</div>
<div>
<section class="card"><h2>${t.reg_score}</h2>
<p><span class="tier tier--${x.score.tier}">${t[`tier_${x.score.tier}`]}</span> <strong>${x.score.score}</strong></p>
<p><span class="muted">${t.cl_next}:</span> <strong>${(t as Record<string, string>)[`next_${x.score.next_step}`] ?? x.score.next_step}</strong></p>
${x.score.reasons.length ? html`<ul class="reasons">${x.score.reasons.map((s) => html`<li>${s.text}${s.points ? html` <span class="pts">${s.points > 0 ? '+' : ''}${s.points}</span>` : ''}</li>`)}</ul>` : ''}
</section>
<section class="card"><h2>${t.reg_mails}</h2>
${list(x.mail.outbox, (m) => html`<span>${mailKind(t, m.kind)}</span> <span class="fu-st fu-st--${m.status === 'sent' ? 'sent' : m.status === 'skipped' || m.status === 'failed' ? 'skipped' : 'draft'}">${msLabel(m.status)}</span> <span class="muted small">${when(m.sent_at ?? m.send_at, n.lang)}</span>`)}
<h3>${t.reg_followup}</h3>
${x.mail.followup ? html`<p>${x.mail.followup.subject} <span class="fu-st fu-st--${x.mail.followup.status}">${fuLabel(t, x.mail.followup.status)}</span></p>` : html`<p class="muted">${t.fu_none}</p>`}
${w.status === 'ended' ? html`<a class="btn btn--quiet" href="/app/webinars/${w.id}/results#lead-${r.id}">${t.em_open_results}</a>` : ''}
</section>
${x.other_registrations.length ? html`<section class="card"><h2>${t.reg_other}</h2>${list(x.other_registrations, (o) => html`<a href="/app/webinars/${o.webinar_id}">${o.webinar_title}</a> <span class="muted small">${whenShort(o.starts_at, n.lang)} · ${o.attended ? t.f_attended : t.f_noshow}</span>`)}</section>` : ''}
</div>
</div>`;
  return layout({ ...n, active: 'webinars' }, `${r.name} | ${t.reg_title}`, main, { wide: true });
}

// ---------- connect your agent ----------

export function connectPage(n: Nav, a: { connections: ConnectionView[]; keys: ApiKeyView[] }) {
  const t = n.t;
  const used = a.keys.filter((k) => !k.revoked_at && k.last_used_at).sort((x, y) => y.last_used_at!.localeCompare(x.last_used_at!)).slice(0, 5);
  const steps = (...s: H[]) => html`<ol class="howto">${s.map((x) => html`<li>${x}</li>`)}</ol>`;
  const main = html`<p class="crumb"><a href="/app/account">${t.nav_account}</a></p>
<h1>${t.ag_title}</h1>
<p class="muted lead-in">${t.ag_intro}</p>
<div class="grid2">
<div>
<section class="card" id="claude"><h2>${t.ag_claude}</h2>
${steps(html`${t.ag_claude_1}`, html`${t.ag_claude_2}${copyBox('ag-claude-url', MCP_URL, t, 'MCP URL')}`, html`${t.ag_claude_3}`)}
</section>
<section class="card" id="chatgpt"><h2>${t.ag_chatgpt}</h2>
${steps(html`${t.ag_chatgpt_1}`, html`${t.ag_chatgpt_2}${copyBox('ag-gpt-url', MCP_URL, t, 'MCP URL')}`, html`${t.ag_chatgpt_3}`)}
</section>
<section class="card" id="code"><h2>${t.ag_code}</h2>
${steps(html`${t.ag_code_1} <a href="/app/account#keys">${t.ag_keys_link}</a>`, html`${t.ag_code_2}${copyBox('ag-cli', mcpCli('wc_live_...'), t, 'Claude Code')}${copyBox('ag-json', mcpSnippet('wc_live_...'), t, 'JSON', true)}`)}
</section>
</div>
<div>
<section class="card" id="check" aria-labelledby="check-h"><h2 id="check-h">${t.ag_check}</h2><p class="muted">${t.ag_check_hint}</p>
${a.connections.length || used.length ? html`<ul class="rows rows--plain">
${a.connections.map((c) => html`<li class="row"><span class="row__main"><strong>${c.name}</strong><span class="muted">${fill(t.ag_used, { date: c.last_used_at ? shortLabel(c.last_used_at, n.lang) : t.never })}</span></span>${scopeChip(t, c.scope)}</li>`)}
${used.map((k) => html`<li class="row"><span class="row__main"><strong>${fill(t.ag_key_used, { key: k.display })}</strong><span class="muted">${k.label ? `${k.label} · ` : ''}${fill(t.ag_used, { date: shortLabel(k.last_used_at!, n.lang) })}</span></span>${k.scope ? scopeChip(t, k.scope) : ''}</li>`)}
</ul>` : html`<p class="muted" role="status">${t.ag_none}</p>`}
<a class="btn btn--quiet" href="/app/account/connect#check">${t.ag_reload}</a>
</section>
</div>
</div>`;
  return layout({ ...n, active: 'account' }, t.ag_title, main, { wide: true });
}
