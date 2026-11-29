import type { Context } from 'hono';
import { html, raw, resolveFields, chatPanel, formatDay, FIELD_TYPES, type Page } from './page.js';
import { fill } from './mail-templates.js';
import { type HostCopy } from './host-copy.js';
import { LIVEKIT_SCRIPT, SCRIPT_SOURCES } from './embed.js';

// Server-rendered host app pages (/app) and the post-payment claim page. Mobile first, dark brand theme
// (public/assets/app.css). Every value goes through the html`` tag, so it is escaped. No inline scripts:
// behaviour lives in /assets/app.js and /assets/studio.js, data in data-* attributes or JSON blocks.

type H = ReturnType<typeof html>;
/** Remote MCP endpoint of this install, shown in the copy-paste snippets (WC_PUBLIC_URL, read at startup). */
export const MCP_URL = `${(process.env.WC_PUBLIC_URL || 'http://127.0.0.1:3150').replace(/\/+$/, '')}/mcp`;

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
export function sendPage(c: Context, livekitUrl: string, body: string, status: 200 | 400 | 401 | 403 | 404 | 409 | 410 | 429 | 502 | 503 = 200, studio = false, noReferrer = false) {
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
<link rel="stylesheet" href="/assets/app.css">
${Object.entries(extra.data ?? {}).map(([k, v]) => jsonBlock(k, v))}
<script src="/assets/page.js" defer></script>
<script src="/assets/app.js" defer></script>
${(extra.scripts ?? []).map((s) => raw(s))}
</head>
<body>
<a class="skip" href="#main">${t.skip}</a>
<header class="bar"><div class="wrap bar__in">
<a class="logo" href="/app"><img src="/brand/webinarclose-lockup-app-dark.svg" alt="Webinarclose" width="200" height="21"></a>
<nav class="nav" aria-label="Webinarclose">
${n.tenantName ? html`${navLink('/app', t.nav_webinars, 'webinars')}${navLink('/app/account', t.nav_account, 'account')}` : ''}
${n.hideLang ? '' : html`<form method="post" action="/app/lang"><input type="hidden" name="_csrf" value="${n.csrf}"><input type="hidden" name="back" value="${n.back}"><input type="hidden" name="lang" value="${n.lang === 'nl' ? 'en' : 'nl'}"><button class="link" type="submit" lang="${n.lang === 'nl' ? 'en' : 'nl'}">${t.other_lang}</button></form>`}
${n.tenantName ? html`<form method="post" action="/app/logout"><input type="hidden" name="_csrf" value="${n.csrf}"><button class="link" type="submit">${t.logout}</button></form>` : ''}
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
const whenShort = (iso: string, lang: string) => {
  const d = new Date(iso);
  const pad = (x: number) => String(x).padStart(2, '0');
  const year = d.getUTCFullYear() === new Date().getUTCFullYear() ? '' : ` ${d.getUTCFullYear()}`;
  const label = `${d.getUTCDate()} ${(MONTHS[lang] ?? MONTHS.en!)[d.getUTCMonth()]}${year} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
  return html`<time datetime="${iso}" title="${d.toUTCString()}">${label}</time>`;
};
const statusLabel = (t: HostCopy, s: ApiWebinar['status']) => html`<span class="status status--${s}">${t[`status_${s}`]}</span>`;
const formError = html`<p class="form-msg" role="status" aria-live="polite"></p>`;
const csrfInput = (n: Nav) => html`<input type="hidden" name="_csrf" value="${n.csrf}">`;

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
<section class="card narrow">
<h2>${t.login_key_title}</h2>
<p class="muted">${t.login_key_intro}</p>
<form method="post" action="/app/login/key" novalidate>
${csrfInput(n)}
<label for="login-key">${t.api_key}</label>
<input type="password" id="login-key" name="api_key" autocomplete="off" spellcheck="false" class="mono" required maxlength="200"${s.keyError ? raw(' aria-invalid="true" aria-describedby="login-key-err"') : ''}>
${s.keyError ? html`<p class="field-err" id="login-key-err">${s.keyError}</p>` : ''}
<button class="btn" type="submit">${t.login_key_submit}</button>
</form>
</section>`;
  return layout(n, t.login_title, main);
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

export function dashboardPage(n: Nav, webinars: ApiWebinar[], maxViewers: number) {
  const t = n.t;
  const groups = [
    { key: 'live', label: t.group_live, list: webinars.filter((w) => w.status === 'live') },
    { key: 'upcoming', label: t.group_upcoming, list: webinars.filter((w) => w.status === 'scheduled').sort((a, b) => a.starts_at.localeCompare(b.starts_at)) },
    { key: 'ended', label: t.group_ended, list: webinars.filter((w) => w.status === 'ended') },
  ].filter((g) => g.list.length);
  const item = (w: ApiWebinar) => html`<li><a class="row" href="/app/webinars/${w.id}">
<span class="row__main"><strong>${w.title}</strong><span class="muted">${when(w.starts_at, n.lang)}</span></span>
${statusLabel(t, w.status)}</a></li>`;
  const main = html`<h1>${t.webinars_title}</h1>
${groups.length ? groups.map((g) => html`<section class="group" data-group="${g.key}"><h2>${g.label}</h2><ul class="rows">${g.list.map(item)}</ul></section>`)
    : html`<p class="muted">${t.empty}</p>`}
<section class="card" id="new">
<h2>${t.new_webinar}</h2>
${webinarForm(n, undefined, maxViewers)}
</section>`;
  return layout({ ...n, active: 'webinars' }, t.webinars_title, main);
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

type Tab = 'overview' | 'page' | 'registrants' | 'results' | 'studio';
function webinarHead(n: Nav, w: ApiWebinar, tab: Tab, studio = false) {
  const t = n.t;
  const tabs: [Tab, string, string][] = [
    ['overview', t.tab_overview, ''], ['page', t.tab_page, '/page'], ['registrants', t.tab_registrants, '/registrants'],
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
export function webinarPage(n: Nav, w: ApiWebinar, share: ShareInfo, maxViewers: number, rec: RecordingInfo = { state: 'none' }) {
  const t = n.t;
  const ended = w.status === 'ended';
  const details = html`<section class="card grid2__main"><h2>${t.details}</h2>${webinarForm(n, w, maxViewers)}</section>`;
  const shareCard = html`<section class="card"><h2>${t.share_title}</h2>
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
<div class="grid2__side">${shareCard}</div>
</div>`
    : html`${webinarHead(n, w, 'overview')}
<div class="grid2">
${details}
<div>
<a class="btn btn--call btn--block" href="/app/webinars/${w.id}/studio">${t.go_studio}</a>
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
  const kinds = ['confirmation', 'reminder_24h', 'reminder_1h', 'live'] as const;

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
<details><summary>${t.g_mail}</summary>
<p class="hint">${t.merge_hint}</p>
${kinds.map((k) => html`<fieldset class="item" data-mail="${k}"><legend>${t[`mail_${k}`]}</legend>
<label>${t.mail_subject}<input type="text" data-k="subject" value="${p.mail?.[k]?.subject ?? ''}"></label>
<label>${t.mail_intro}<textarea data-k="intro" rows="3">${p.mail?.[k]?.intro ?? ''}</textarea></label></fieldset>`)}
</details>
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
  id: string; name: string; email: string; created_at: string; answers: Record<string, unknown>; utm: Record<string, string>; seconds_watched: number;
}
export function registrantsPage(n: Nav, w: ApiWebinar, rows: Registrant[]) {
  const t = n.t;
  const fieldsDef = resolveFields(w.page);
  const main = html`${webinarHead(n, w, 'registrants')}
<div class="toolbar">
<label class="vh" for="reg-search">${t.search}</label>
<input type="search" id="reg-search" placeholder="${t.search}" data-filter="#reg-table tbody tr" data-empty="#reg-nomatch">
<a class="btn btn--quiet" href="/app/webinars/${w.id}/registrants.csv">${t.export_csv}</a>
</div>
${rows.length ? html`<div class="table-wrap"><table id="reg-table">
<thead><tr><th scope="col">${t.col_name}</th><th scope="col">${t.col_email}</th>${fieldsDef.map((f) => html`<th scope="col">${f.label}</th>`)}<th scope="col">${t.col_source}</th><th scope="col">${t.col_registered}</th><th scope="col">${t.col_watched}</th></tr></thead>
<tbody>${rows.map((r) => {
    const answers = fieldsDef.map((f) => String(r.answers[f.key] ?? ''));
    const search = [r.name, r.email, ...answers, r.utm.source ?? ''].join(' ').toLowerCase();
    return html`<tr data-search="${search}"><td>${r.name}</td><td><a href="mailto:${r.email}">${r.email}</a></td>${answers.map((a) => html`<td>${a}</td>`)}<td>${r.utm.source ?? ''}</td><td>${when(r.created_at, n.lang)}</td><td>${r.seconds_watched ? fill(t.minutes, { n: String(Math.round(r.seconds_watched / 60)) }) : ''}</td></tr>`;
  })}</tbody></table></div>
<p class="muted" id="reg-nomatch" hidden>${t.no_match}</p>` : html`<p class="muted">${t.none_yet}</p>`}`;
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
<dl class="stats"><div><dt>${t.step_registered}</dt><dd>${report.registered}</dd></div><div><dt>${t.attended}</dt><dd>${report.attended}</dd></div>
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

export function studioPage(n: Nav, w: ApiWebinar, join: { livekit_url: string; token: string } | undefined) {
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
    'notice_warning', 'notice_from', 'status_live', 'status_off_air'] as const).map((k) => [k, t[k]]));
  const main = html`${webinarHead(n, w, 'studio', true)}
<div class="studio" id="studio" data-url="${join.livekit_url}" data-token="${join.token}" data-id="${w.id}" data-results="/app/webinars/${w.id}/results">
<div class="studio__stage">
<div class="stage"><video class="stage__main" autoplay muted playsinline></video><video class="stage__pip" autoplay muted playsinline hidden></video>
<p class="stage__st" role="status">${t.not_live}</p></div>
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
<button type="button" class="btn btn--danger" data-act="end">${t.end}</button>
</div>
<div class="studio__side">
<section class="livestate" id="live-state" aria-label="${t.live_state}">
<h2>${t.live_state}</h2>
<p class="chips"><span class="chip" data-chip="offer" hidden><span class="chip__k">${t.live_offer}</span> <span class="chip__v"></span></span><span class="chip" data-chip="poll" hidden><span class="chip__k">${t.live_poll}</span> <span class="chip__v"></span></span></p>
<p class="muted livestate__none">${t.live_nothing}</p>
</section>
<section class="notices" id="notices" aria-labelledby="notices-h">
<h2 id="notices-h">${t.notices_title}</h2>
<p class="hint">${t.notices_hint}</p>
<p class="notices__empty muted">${t.notices_empty}</p>
<ol class="notices__list" aria-live="polite" aria-relevant="additions"></ol>
</section>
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
  id: string; created_at: string; actor: 'key' | 'session' | 'oauth'; key_id: string | null; tool: string | null; method: string; path: string; status: number; dry_run: boolean;
}
export interface AccountInfo {
  name: string; email: string | null; plan: string | null; billing_status: string; refundable_until: string | null;
  /** Billing gate closed (src/plans.ts billingOk): past_due beyond the grace, unpaid. */
  paused: boolean;
  keys: ApiKeyView[]; publishable_key: string; allowed_origins: string[];
  webhooks?: WebhookView[]; connections?: ConnectionView[]; audit?: AuditView[]; auditFilter?: { key?: string; tool?: string; all?: boolean };
}
export const mcpSnippet = (key: string) => JSON.stringify({
  mcpServers: { webinarclose: { type: 'http', url: MCP_URL, headers: { Authorization: `Bearer ${key}` } } },
}, null, 2);
export const mcpCli = (key: string) => `claude mcp add --transport http webinarclose ${MCP_URL} --header "Authorization: Bearer ${key}"`;

export function accountPage(n: Nav, a: AccountInfo) {
  const t = n.t;
  const bs = a.billing_status;
  const status = (t as Record<string, string>)[`bs_${bs}`] ?? bs;
  const stripe = bs !== 'manual';
  const notice = a.paused ? t.billing_notice_paused : bs === 'past_due' ? t.billing_notice_past_due : bs === 'trialing' ? t.billing_notice_trialing : undefined;
  const jump: [string, string][] = [['billing', t.billing_title], ['keys', t.keys_title], ['apps', t.apps_title], ['webhooks', t.hooks_title], ['audit', t.audit_title], ['sessions', t.logout_all_title]];
  const main = html`<h1>${t.acc_title}</h1>
<nav class="jump" aria-label="${t.acc_jump}"><ul>${jump.map(([id, label]) => html`<li><a href="#${id}">${label}</a></li>`)}</ul></nav>
<div class="grid2">
<section class="card"><dl class="facts">
<div><dt>${t.account_name}</dt><dd>${a.name}</dd></div>
<div><dt>${t.account_email}</dt><dd>${a.email ?? '-'}</dd></div>
</dl>
<h2 id="billing">${t.billing_title}</h2>
${notice ? html`<p class="alert${a.paused ? ' alert--urgent' : ''}" id="billing-notice">${notice}</p>` : ''}
<dl class="facts">
<div><dt>${t.plan}</dt><dd>${a.plan ? a.plan[0]!.toUpperCase() + a.plan.slice(1) : t.plan_none}</dd></div>
<div><dt>${t.billing_status}</dt><dd>${status}</dd></div>
${a.refundable_until ? html`<div><dt>${t.refund_until}</dt><dd>${when(a.refundable_until, n.lang)}</dd></div>` : ''}
</dl>
${stripe ? html`<form method="post" action="/app/billing/portal" class="billing-form">${csrfInput(n)}<button class="btn${notice && bs !== 'trialing' ? ' btn--call' : ''}" type="submit">${t.billing_manage}</button><p class="hint">${t.billing_manage_hint}</p></form>`
    : html`<p class="hint">${t.billing_manual_hint}</p>`}
</section>
<section class="card"><h2>${t.embed_title}</h2>
${copyBox('pub-key', a.publishable_key, t, t.publishable_key)}
<form class="api-form" data-api="PUT /app/api/v1/embed" data-done="saved" novalidate>
<label for="origins">${t.allowed_origins}</label>
<textarea id="origins" name="allowed_origins" data-type="lines" rows="3" class="mono">${a.allowed_origins.join('\n')}</textarea>
<button class="btn" type="submit" data-busy="${t.saving}" data-saved="${t.saved}">${t.save}</button>${formError}
</form></section>
</div>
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
<section class="card"><h2>${t.mcp_title}</h2><p class="muted">${t.mcp_hint}</p>
${copyBox('mcp-json', mcpSnippet('wc_live_...'), t, 'JSON', true)}
${copyBox('mcp-cli', mcpCli('wc_live_...'), t, 'Claude Code')}
</section>
${appsSection(n, a.connections ?? [])}
${hooksSection(n, a.webhooks ?? [])}
${auditSection(n, a)}
<section class="card" id="sessions"><h2>${t.logout_all_title}</h2><p class="muted">${t.logout_all_hint}</p>
<form method="post" action="/app/logout-all">${csrfInput(n)}<button class="btn btn--danger" type="submit">${t.logout_all}</button></form>
</section>`;
  return layout({ ...n, active: 'account' }, t.acc_title, main, { wide: true });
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
