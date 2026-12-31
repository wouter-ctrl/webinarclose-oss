import type { Context } from 'hono';
import { html, raw } from './page.js';
import { fill } from './mail-templates.js';
import { hostCsp, layout, type Nav } from './host-views.js';
import type { OAuthCopy } from './oauth-copy.js';
import type { Scope } from './scopes.js';

// OAuth pages (/oauth/authorize): login-first and consent. Same layout, CSS and CSP as the host app; no scripts of
// their own (plain forms). Every value goes through the html`` tag, so a client name from registration is escaped.

/**
 * Like sendPage (src/host-views.ts), but the consent form's POST answers with a redirect to the client, and browsers
 * apply form-action to that redirect too: the client's redirect origin is added to form-action.
 */
export function sendOAuthPage(c: Context, livekitUrl: string, body: string, status: 200 | 400 | 403 = 200, formTarget?: string) {
  let csp = hostCsp(livekitUrl);
  if (formTarget) csp = csp.replace("form-action 'self'", `form-action 'self' ${new URL(formTarget).origin}`);
  c.header('Content-Security-Policy', csp);
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('Referrer-Policy', 'same-origin');
  c.header('Cache-Control', 'no-store');
  c.header('Permissions-Policy', 'camera=(), microphone=(), display-capture=()');
  return c.html(body, status);
}

/**
 * signup (WC_OAUTH_SIGNUP=on with Stripe set): someone who found Webinarclose in an MCP directory and has no account
 * gets a way in instead of a dead end. The saved /oauth/authorize return cookie survives Stripe Checkout (30 min,
 * SameSite=Lax on a top-level GET), and /billing/claim sends a fresh account back to this consent flow.
 */
export function loginFirstPage(n: Nav, oc: OAuthCopy, client: string, signup = false) {
  const plan = n.lang === 'nl' ? '/app/signup?plan=starter&lang=nl' : '/app/signup?plan=starter';
  return layout(n, fill(oc.login_title, { client }), html`<section class="card narrow">
<h1>${fill(oc.login_title, { client })}</h1>
<p>${fill(oc.login_body, { client })}</p>
<a class="btn btn--call" href="/app/login">${oc.login_button}</a>
<p class="muted">${fill(oc.login_hint, { client })}</p>
${signup ? html`<hr>
<p><strong>${oc.signup_lead}</strong> <a href="${plan}">${oc.signup_cta}</a></p>
<p class="muted">${fill(oc.signup_hint, { client })}</p>` : ''}
</section>`);
}

export interface ConsentView {
  client: string; account: string; mode: 'live' | 'test';
  redirectHost: string; clientHost?: string;
  unverified?: { registered: string }; // a self-registered client whose redirect host is not a known app's (YYYY-MM-DD)
  scopes: readonly Scope[]; // what may be chosen (capped at requested and at the session)
  selected: Scope;
  hidden: Record<string, string>; // the authorize request, posted back with the decision
  error?: string;
}

export function consentPage(n: Nav, oc: OAuthCopy, v: ConsentView) {
  const title = fill(oc.consent_title, { client: v.client });
  return layout(n, title, html`<section class="card narrow">
<h1>${title}</h1>
${v.error ? html`<p class="alert" role="alert">${v.error}</p>` : ''}
<p>${fill(oc.consent_intro, { client: v.client, account: v.account })}</p>
${v.unverified ? html`<p class="alert" data-unverified>${fill(oc.consent_unverified, { date: v.unverified.registered, host: v.redirectHost })}</p>` : ''}
<p class="muted">${fill(oc.consent_redirect, { host: v.redirectHost })}${v.clientHost ? html` ${fill(oc.consent_site, { host: v.clientHost })}` : ''}</p>
<p class="muted">${v.mode === 'live' ? oc.consent_mode_live : oc.consent_mode_test}</p>
<form method="post" action="/oauth/authorize">
<input type="hidden" name="_csrf" value="${n.csrf}">
${Object.entries(v.hidden).map(([k, val]) => html`<input type="hidden" name="${k}" value="${val}">`)}
<fieldset class="item">
<legend>${oc.consent_scope}</legend>
${v.scopes.map((s) => html`<label class="check"><input type="radio" name="scope" value="${s}"${s === v.selected ? raw(' checked') : ''}> <span>${oc[`scope_${s}`]}</span></label>`)}
</fieldset>
<p class="muted">${oc.consent_expiry}</p>
<button class="btn btn--call" type="submit" name="decision" value="allow">${oc.allow}</button>
<button class="btn btn--quiet" type="submit" name="decision" value="deny">${oc.deny}</button>
</form>
</section>`);
}
