import type { Context } from 'hono';
import { err } from './http.js';
import { SITE_URL, html, raw } from './page.js';

export type Lang = 'en' | 'nl';
export type Raw = ReturnType<typeof raw>; // page.ts keeps its Raw class private; html`` and raw() both return it
export type ErrorKind = 'not_found' | 'webinar_not_found' | 'link_not_found' | 'unsub_invalid';

export const wantsHtml = (c: Context) => /text\/html/i.test(c.req.header('Accept') ?? '');

/** hint (webinar page.language) > ?lang=en|nl > Accept-Language by q > 'en'. */
export function pickLang(c: Context, hint?: string): Lang {
  if (hint === 'en' || hint === 'nl') return hint;
  const q = c.req.query('lang');
  if (q === 'en' || q === 'nl') return q;
  const ranked = (c.req.header('Accept-Language') ?? '').split(',').map((part) => {
    const [tag, ...params] = part.trim().toLowerCase().split(';');
    const qv = params.map((p) => /^\s*q=([\d.]+)\s*$/.exec(p)?.[1]).find(Boolean);
    return { lang: tag!.split('-')[0]!, q: qv === undefined ? 1 : Number(qv) };
  }).filter((x) => x.q > 0).sort((a, b) => b.q - a.q);
  const hit = ranked.find((x) => x.lang === 'en' || x.lang === 'nl');
  return (hit?.lang as Lang | undefined) ?? 'en';
}

export const LOGO_PATH = '/assets/brand/webinarclose-lockup-small-dark.svg';
/** BRAND.md: next to a butter button the lockup goes one colour. Use on every page that has a .btn-primary. */
export const LOGO_MONO_PATH = '/assets/brand/webinarclose-lockup-small-mono-white.svg';

// Brand tokens (ref/BRAND.md, E Zwerm dark). Fonts: no Google Fonts (the CSP forbids it and it would add a data
// recipient) and no self-hosted files: TASK allows self-hosting only a woff2 from ref/, and ref/ ships only TTFs
// (ref/logo/source/fonts). So Outfit/Onest/JetBrains Mono are local() names that render when installed, else the
// system stack below.
const CSS = `
:root{color-scheme:dark;--ground:#22101F;--panel:#331A2B;--deep:#170B16;--line:#5A3E52;--text:#FBF4F0;--muted:#C9A9A6;--call:#FFD35C;
--display:Outfit,"Onest",ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;
--font:Onest,ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;
--mono:"JetBrains Mono",ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
*,*::before,*::after{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{margin:0;background:var(--ground);color:var(--text);font:17px/1.6 var(--font);min-height:100vh;display:flex;flex-direction:column;overflow-wrap:break-word}
a{color:inherit;text-underline-offset:3px}
a:hover{color:var(--muted)}
:focus-visible{outline:2px solid var(--text);outline-offset:3px;border-radius:16px}
h1,h2{font-family:var(--display);text-wrap:balance;margin:0}
h1{font-weight:600;font-size:clamp(30px,5vw,44px);line-height:1.12;letter-spacing:-.01em}
h2{font-weight:600;font-size:21px;line-height:1.3}
p{margin:0}
code{font-family:var(--mono);font-size:.84em;background:var(--deep);padding:2px 8px;border-radius:999px;white-space:nowrap}
article li code{white-space:normal;overflow-wrap:anywhere}
.skip{position:absolute;left:-9999px;top:8px;background:var(--text);color:var(--ground);padding:8px 16px;border-radius:999px;z-index:5}
.skip:focus{left:16px}
.wrap{width:100%;max-width:1120px;margin:0 auto;padding:0 20px}
@media(min-width:900px){.wrap{padding:0 48px}}
.draft{background:var(--panel);border-bottom:1px solid var(--line);padding:12px 20px;text-align:center;font-size:15px;line-height:1.45}
.draft .dot{display:inline-block;width:10px;height:10px;border-radius:999px;background:var(--text);margin-right:8px;vertical-align:1px}
.top{display:flex;align-items:center;justify-content:space-between;gap:16px;min-height:76px}
.top img{display:block;width:160px;height:auto}
.pill{display:inline-flex;align-items:center;min-height:40px;padding:0 16px;border-radius:999px;box-shadow:inset 0 0 0 1.5px var(--muted);text-decoration:none;font-size:15px;font-weight:500;white-space:nowrap}
.pill:hover{background:var(--panel);color:var(--text)}
main{flex:1}
footer{border-top:1px solid var(--line);margin-top:72px;padding-block:24px 32px;color:var(--muted);font-size:15px}
footer .wrap{display:flex;flex-wrap:wrap;gap:8px 24px;justify-content:space-between}
footer ul{list-style:none;margin:0;padding:0;display:flex;flex-wrap:wrap;gap:8px 20px}
.err{max-width:36em;padding-top:56px}
@media(min-width:900px){.err{padding-top:112px}}
.err .label{font-family:var(--mono);font-size:14px;color:var(--muted);margin-bottom:16px}
.err .lead{font-size:clamp(18px,2vw,20px);margin-top:20px;color:var(--text)}
.err .note{margin-top:16px;color:var(--muted)}
.actions{display:flex;flex-wrap:wrap;gap:12px;margin-top:32px}
.btn{display:inline-flex;align-items:center;justify-content:center;min-height:48px;padding:0 24px;border-radius:999px;font-weight:600;text-decoration:none}
.btn-primary{background:var(--call);color:var(--ground)}
.btn-primary:hover{background:#FFDD80;color:var(--ground)}
.btn-secondary{box-shadow:inset 0 0 0 1.5px var(--muted)}
.btn-secondary:hover{background:var(--panel);color:var(--text)}
article{max-width:38em;min-width:0}
article .status{font-size:14px;color:var(--muted);margin-bottom:12px}
article .draft-status{font-family:var(--mono);font-size:14px;color:var(--muted);margin-bottom:16px}
article .draft-status::before{content:"";display:inline-block;width:8px;height:8px;border-radius:999px;background:var(--text);margin-right:8px;vertical-align:1px}
article .intro{font-size:clamp(18px,2vw,20px);margin-top:20px}
article section{margin-top:40px}
article h2{margin-bottom:12px}
article p+p,article ul+p,article .tbl+p,article p+ul{margin-top:12px}
article ul{margin:0;padding-left:1.25em}
article li{margin-top:8px}
article li::marker{color:var(--muted)}
.tbl{background:var(--panel);border-radius:16px;overflow:hidden;margin-top:4px}
table{width:100%;border-collapse:collapse;font-size:16px;line-height:1.5}
th{text-align:left;font-weight:500;font-size:14px;color:var(--muted);padding:12px 16px}
td{padding:12px 16px;border-top:1px solid var(--line);vertical-align:top}
td:first-child{font-weight:600}
@media(max-width:640px){thead{display:none}table,tbody,tr,td{display:block}tr+tr{border-top:1px solid var(--line)}tr{padding:8px 0}
td{border:0;padding:4px 16px}td::before{content:attr(data-label);display:block;font-size:13px;font-weight:500;color:var(--muted)}}
dl{background:var(--panel);border-radius:16px;margin:0;padding:8px 0;display:grid}
dl div{padding:10px 20px;display:grid;gap:2px}
@media(min-width:640px){dl div{grid-template-columns:220px 1fr;gap:16px}}
dt{color:var(--muted);font-size:15px}
dd{margin:0;font-weight:500}
`.replace(/\n/g, '');

const SHELL_COPY: Record<Lang, { skip: string; home: string }> = {
  en: { skip: 'Skip to content', home: 'Webinarclose home' },
  nl: { skip: 'Naar de inhoud', home: 'Webinarclose home' },
};

/**
 * Shared page shell for error pages: brand tokens, logo, footer. No scripts, no external
 * resources (CSP default-src 'none'; style-src 'unsafe-inline'; img-src 'self').
 * Optional extras: head (e.g. hreflang links), headerEnd (e.g. a language switch).
 * mono: one-colour lockup, required when the page has a butter (.btn-primary) button (BRAND.md one accent).
 * siteLink: false drops the footer link to WC_SITE_URL when the page body already links there as a button.
 */
export function brandShell(o: {
  lang: Lang; title: string; body: Raw; noindex?: boolean; banner?: Raw; head?: Raw; headerEnd?: Raw; mono?: boolean; siteLink?: boolean;
}): string {
  const t = SHELL_COPY[o.lang];
  return html`<!doctype html><html lang="${o.lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
${o.noindex ? raw('<meta name="robots" content="noindex">') : ''}<meta name="theme-color" content="#22101F"><title>${o.title}</title>${o.head ?? ''}<style>${raw(CSS)}</style></head>
<body><a class="skip" href="#main">${t.skip}</a>${o.banner ?? ''}
<header class="wrap top"><a href="${SITE_URL || '/'}" aria-label="${t.home}"><img src="${o.mono ? LOGO_MONO_PATH : LOGO_PATH}" alt="Webinarclose" width="160" height="16"></a>${o.headerEnd ?? ''}</header>
<main id="main" class="wrap">${o.body}</main>
<footer><div class="wrap"><span>Webinarclose</span>${o.siteLink === false || !SITE_URL ? '' : html`<nav><ul><li><a href="${SITE_URL}">${new URL(SITE_URL).host}</a></li></ul></nav>`}</div></footer>
</body></html>`.s;
}

/** Headers of every standalone HTML page here (and the /c gone page): no scripts, not framable, never cached. */
export const pageHeaders = (c: Context) => {
  c.header('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('Referrer-Policy', 'no-referrer');
  c.header('Cache-Control', 'no-store');
};

export const ERROR_COPY: Record<Lang, Record<ErrorKind, { title: string; body: string; note?: string }> & { label: string; website: string }> = {
  en: {
    label: 'Error',
    website: 'Go to the website',
    not_found: { title: 'Page not found', body: 'There is nothing at this address. Check the link for typos.' },
    webinar_not_found: { title: 'This webinar page does not exist', body: 'The link may be mistyped, or the organiser has removed this webinar.', note: 'Ask the organiser for a new link.' },
    link_not_found: { title: 'This link does not work anymore', body: 'The button you clicked no longer points anywhere. The organiser may have changed or removed it.' },
    unsub_invalid: { title: 'This unsubscribe link is not valid', body: 'You may already have unsubscribed, or the organiser removed this webinar.', note: 'Still getting reminders? Use the link in the most recent email.' },
  },
  nl: {
    label: 'Fout',
    website: 'Naar de website',
    not_found: { title: 'Pagina niet gevonden', body: 'Op dit adres staat niets. Controleer of de link klopt.' },
    webinar_not_found: { title: 'Deze webinarpagina bestaat niet', body: 'Misschien is de link verkeerd overgenomen, of heeft de organisator dit webinar verwijderd.', note: 'Vraag de organisator om een nieuwe link.' },
    link_not_found: { title: 'Deze link werkt niet meer', body: 'De knop waarop je klikte verwijst nergens meer naar. Misschien heeft de organisator hem aangepast of verwijderd.' },
    unsub_invalid: { title: 'Deze afmeldlink is niet geldig', body: 'Misschien ben je al afgemeld, of heeft de organisator dit webinar verwijderd.', note: 'Krijg je nog herinneringen? Gebruik dan de link in de nieuwste mail.' },
  },
};

// JSON keeps today's shape { error: { code, message } }; code follows the status (404 not_found, 410 gone).
const JSON_CODE: Record<404 | 410, string> = { 404: 'not_found', 410: 'gone' };
const JSON_MESSAGE: Record<ErrorKind, string> = {
  not_found: 'Not found',
  webinar_not_found: 'Webinar not found',
  link_not_found: 'Link not found',
  unsub_invalid: 'Unsubscribe link not valid',
};

/**
 * Branded HTML if the client asks for text/html (every browser, iframes included), else err() JSON.
 * Choice: the page routes (/w, /embed, /c, /u) follow the same rule as the API. A request without an Accept header
 * (curl, a server, app.request in tests) gets JSON; existing tests only assert the 404 status, which is unchanged.
 */
export function errorPage(c: Context, status: 404 | 410, kind: ErrorKind, langHint?: string): Response {
  if (!wantsHtml(c)) return err(c, status, JSON_CODE[status], JSON_MESSAGE[kind]);
  const lang = pickLang(c, langHint);
  const t = ERROR_COPY[lang], k = t[kind];
  pageHeaders(c);
  return c.html(brandShell({
    lang, title: `${k.title} | Webinarclose`, noindex: true, siteLink: false,
    body: html`<section class="err"><p class="label">${t.label} ${status}</p><h1>${k.title}</h1><p class="lead">${k.body}</p>
${k.note ? html`<p class="note">${k.note}</p>` : ''}${SITE_URL ? html`<p class="actions"><a class="btn btn-secondary" href="${SITE_URL}">${t.website}</a></p>` : ''}</section>`,
  }), status);
}

export const notFoundResponse = (c: Context) => errorPage(c, 404, 'not_found');

export const API_ROOT_COPY: Record<Lang, { lead: string; note: string; docs: string; website: string }> = {
  en: {
    lead: 'This is the API server of Webinarclose. It runs the API and the hosted webinar pages of our customers.',
    note: 'Building with it? Start with the API reference.',
    docs: 'API reference (openapi.yaml)',
    website: 'Website',
  },
  nl: {
    lead: 'Dit is de API-server van Webinarclose. Hier draaien de API en de gehoste webinarpagina\'s van onze klanten.',
    note: 'Bouw je ermee? Begin bij de API-referentie.',
    docs: 'API-referentie (openapi.yaml)',
    website: 'Website',
  },
};

/** GET /: what this host is, with links to the API docs and the website. */
export function apiRoot(c: Context): Response {
  if (!wantsHtml(c)) return c.json({ name: 'Webinarclose API', docs: '/openapi.yaml', website: SITE_URL || undefined });
  const lang = pickLang(c);
  const t = API_ROOT_COPY[lang];
  pageHeaders(c);
  return c.html(brandShell({
    lang, title: 'Webinarclose API', mono: true, siteLink: false,
    body: html`<section class="err"><p class="label">GET /</p><h1>Webinarclose API</h1><p class="lead">${t.lead}</p><p class="note">${t.note}</p>
<p class="actions"><a class="btn btn-primary" href="/openapi.yaml">${t.docs}</a>${SITE_URL ? html`<a class="btn btn-secondary" href="${SITE_URL}">${t.website}</a>` : ''}</p></section>`,
  }));
}

