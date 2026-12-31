import type { Context, Hono } from 'hono';
import { z } from 'zod';
import type { TransactionSql } from 'postgres';
import type { Sql } from './db.js';
import { err, errorLog, parseBody, type Env } from './http.js';
import { checkoutHash, hashKey, insertKey, mintKey, seal, unseal } from './keys.js';
import { clientIpOf, limiter } from './embed.js';
import { html } from './page.js';
import { CURRENCY, PLANS, PLAN_PRICE_CENTS, RECORDING_NOTICE_DAYS, RECORDING_RETENTION_DAYS, isPlan, planRefund, refundDecision, refundableUntil, type Plan } from './plans.js';
import { TENANT_GRACE_DAYS } from './retention.js';
import type { Config } from './app.js';
import { enqueueAccountMail } from './mail.js';
import { backOf, langOf } from './host.js';
import { setCookie } from 'hono/cookie';
import { hostCopyFor } from './host-copy.js';
import { claimPage, hostCsp, sendPage, signupPage, type ClaimView, type SignupState } from './host-views.js';
import { csrfToken, currentSession, startSession } from './session.js';
import { platformAvailable } from './agent.js';
import { StripeError, stripeClient, stripeKeyMode, verifyStripeSignature, type PlanPrices, type StripeClient, type StripeConfig } from './stripe.js';
import { oauthSignupSource, takeOAuthReturn } from './oauth.js';

const CLAIM_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const CHECKOUT_RATE_MAX = 10; // checkout sessions per address per 10 minutes
const CHECKOUT_RATE_WINDOW_MS = 10 * 60_000;

// agent_addon / agent=1: the agent add-on (Webinarclose AI) as a second line on the same subscription.
const checkoutBody = z.object({ plan: z.enum(PLANS), email: z.email().max(320).optional(), agent_addon: z.boolean().optional() });
// The site's plan buttons send only plan (and optionally agent=1). No email on this path: a cross-site form must not be able to lock the billing email.
const checkoutForm = z.object({ plan: z.enum(PLANS), agent: z.literal('1').optional() }).strict();
const addonBody = z.object({ enabled: z.boolean() }).strict();
// /app/signup: our own form (CSRF checked by the /app/* middleware in src/host.ts). No control characters: these go to
// Stripe metadata, the tenant name and mail greetings.
const profileText = z.string().trim().min(1).max(100).regex(/^[^\p{Cc}]*$/u);
const signupForm = z.object({
  _csrf: z.string(), plan: z.enum(PLANS), agent: z.literal('1').optional(),
  name: profileText, email: z.string().trim().toLowerCase().max(320).pipe(z.email()), company: profileText,
}).strict();

const FORM_ERRORS = {
  invalid: {
    en: 'This checkout request is not valid. Choose a plan on the pricing page and try again.',
    nl: 'Dit checkout-verzoek klopt niet. Kies een abonnement op de prijzenpagina en probeer het opnieuw.',
  },
  not_configured: {
    en: 'Payments are not available on this server right now.',
    nl: 'Betalen is op deze server nu niet mogelijk.',
  },
  rate_limited: {
    en: 'Too many checkout attempts from this address. Please wait a few minutes and try again.',
    nl: 'Te veel checkout-pogingen vanaf dit adres. Wacht een paar minuten en probeer het opnieuw.',
  },
  plan_unavailable: {
    en: 'This plan is not available yet. Choose another plan on the pricing page or contact us.',
    nl: 'Dit abonnement is nog niet beschikbaar. Kies een ander abonnement op de prijzenpagina of neem contact met ons op.',
  },
  stripe: {
    en: 'We could not start the payment. Nothing was charged. Please try again in a minute.',
    nl: 'We konden de betaling niet starten. Er is niets afgeschreven. Probeer het over een minuut opnieuw.',
  },
} as const;

/** Error page for the plain HTML form path. The form sends no language, so en and nl are on one page. No script. */
export const checkoutErrorPage = (kind: keyof typeof FORM_ERRORS) => html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Checkout could not start | Checkout kon niet starten</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:36rem;margin:3rem auto;padding:0 1.25rem;color:#22101F}h1{font-size:1.4rem}section+section{margin-top:2rem;border-top:1px solid #ddd;padding-top:1.5rem}a{color:inherit}</style>
</head>
<body>
<section lang="en">
<h1>Checkout could not start</h1>
<p>${FORM_ERRORS[kind].en}</p>
</section>
<section lang="nl">
<h1>Checkout kon niet starten</h1>
<p>${FORM_ERRORS[kind].nl}</p>
</section>
</body>
</html>
`.s;

interface CheckoutSession {
  id: string; mode?: string; payment_status?: string; currency?: string; amount_subtotal?: number;
  customer?: string | null; subscription?: string | null; metadata?: Record<string, string> | null;
  customer_email?: string | null; customer_details?: { email?: string | null; name?: string | null } | null;
  recovered_from?: string | null; consent?: { promotions?: string | null } | null;
  after_expiration?: { recovery?: { enabled?: boolean; url?: string | null; expires_at?: number | null } | null } | null;
}

export const RECOVERY_MAIL_GAP_MS = 30 * 86_400_000; // at most one recovery mail per address per 30 days
const RECOVERY_DELAY_MS = 10 * 60_000; // a short pause: a buyer who comes back on their own in the meantime gets nothing

export type RecoverySkip = 'no_recovery_url' | 'no_consent' | 'no_email' | 'recovery_expired';
/**
 * Whether an expired checkout session may get one recovery mail. Pure, so it is tested directly.
 * Needs Stripe's recovery URL (WC_CHECKOUT_RECOVERY=on made the session), an email, and an explicit promotions
 * opt-in from the consent box: abandoned-cart mail is promotional mail (docs.stripe.com/payments/checkout/abandoned-carts).
 */
export function checkRecovery(s: CheckoutSession, nowMs: number):
  { ok: true; email: string; url: string; lang: 'en' | 'nl'; plan: string | null } | { ok: false; reason: RecoverySkip } {
  const rec = s.after_expiration?.recovery;
  if (!rec?.enabled || !rec.url || !/^https:\/\//.test(rec.url)) return { ok: false, reason: 'no_recovery_url' };
  if (rec.expires_at && rec.expires_at * 1000 <= nowMs) return { ok: false, reason: 'recovery_expired' };
  if (s.consent?.promotions !== 'opt_in') return { ok: false, reason: 'no_consent' };
  const email = (s.customer_details?.email ?? s.customer_email ?? '').trim().toLowerCase();
  if (!email || !email.includes('@')) return { ok: false, reason: 'no_email' };
  return { ok: true, email, url: rec.url, lang: s.metadata?.lang === 'nl' ? 'nl' : 'en', plan: s.metadata?.plan ?? null };
}

export type CheckoutRejection = 'not_subscription' | 'not_paid' | 'wrong_currency' | 'unknown_plan' | 'price_mismatch' | 'missing_ids';

/**
 * Decides whether a completed checkout session may create a tenant. Pure, so it is tested directly.
 * linePrices: the price ids on the session (Stripe line items); prices: our configured price id per plan.
 */
export function checkCheckout(s: CheckoutSession, linePrices: string[], prices: PlanPrices, addonPrice?: string):
  { ok: true; plan: Plan; agent: boolean } | { ok: false; reason: CheckoutRejection } {
  if (s.mode !== 'subscription') return { ok: false, reason: 'not_subscription' };
  // no_payment_required: a 100% promotion code, so the first invoice is zero.
  if (s.payment_status !== 'paid' && s.payment_status !== 'no_payment_required') return { ok: false, reason: 'not_paid' };
  if (s.currency !== CURRENCY) return { ok: false, reason: 'wrong_currency' };
  const plan = s.metadata?.plan;
  if (!isPlan(plan)) return { ok: false, reason: 'unknown_plan' };
  // A promotion code lowers the amount, so the amount proves nothing. The price id says what was bought.
  // An unset price (scale is optional) never matches, not even an empty line price.
  // Besides the plan, at most one more line: the agent add-on (only when its price is configured).
  const planLines = linePrices.filter((p) => !addonPrice || p !== addonPrice);
  const agent = planLines.length < linePrices.length;
  if (!prices[plan] || planLines.length !== 1 || planLines[0] !== prices[plan] || linePrices.length > 2) return { ok: false, reason: 'price_mismatch' };
  if (!s.id || !s.customer || !s.subscription) return { ok: false, reason: 'missing_ids' };
  return { ok: true, plan, agent };
}

interface StripeEvent { id: string; type: string; created: number; data: { object: Record<string, unknown> } }

/** Stripe subscription status -> our billing_status. Statuses not listed (incomplete, paused) leave the status alone. */
const SUB_STATUS: Record<string, string> = {
  active: 'active', trialing: 'trialing', past_due: 'past_due', unpaid: 'unpaid', canceled: 'canceled', incomplete_expired: 'canceled',
  paused: 'unpaid', // paused at trial end without a card: gated like unpaid until it resumes
};
/**
 * An event that changed nothing (e.g. invoice.paid for an already active tenant) still moves stripe_event_at forward,
 * so an older event that arrives after it (an earlier payment_failed) cannot apply.
 */
const bump = (tx: Sql | TransactionSql, subId: string, at: Date) => tx`
  update tenants set stripe_event_at = greatest(coalesce(stripe_event_at, ${at}), ${at}) where stripe_subscription_id = ${subId}`;

const DAY_MS = 86_400_000;
/** agent_addon_since: kept while the add-on stays on, set when it turns on, cleared when it turns off. */
const addonSince = (tx: Sql | TransactionSql, plan: string, at: Date) =>
  plan === 'included' ? tx`agent_addon_since = coalesce(agent_addon_since, ${at})` : tx`agent_addon_since = null`;

/**
 * Plan change: every recording gets the expiry of the new plan (created_at + days, src/plans.ts; null = kept while
 * subscribed). A shorter expiry (downgrade) is never earlier than now + 7 days, so the warning mail still fits, and never
 * later than it already was. A changed expiry clears expiry_warned_at, so the warning goes out again for the new date.
 */
export const recomputeRecordingExpiry = async (tx: Sql | TransactionSql, tenantId: string, plan: Plan, now: Date) => {
  const days = RECORDING_RETENTION_DAYS[plan];
  const floor = new Date(now.getTime() + RECORDING_NOTICE_DAYS * DAY_MS);
  // Seconds, not calendar days: the same ms math as recordingExpiresAt, whatever the session time zone.
  return (await tx`
    with n as (select id, expires_at as prev,
                      case when ${days}::int is null then null else created_at + make_interval(secs => ${days}::int * 86400) end as next
               from recordings where tenant_id = ${tenantId} and status <> 'purging'), -- being purged: its files are going
         v as (select id, prev, case when next is null then null::timestamptz
                                     when prev is null then greatest(next, ${floor}::timestamptz)
                                     when next >= prev then next
                                     else least(prev, greatest(next, ${floor}::timestamptz)) end as val from n)
    update recordings r set expires_at = v.val, expiry_warned_at = null
    from v where r.id = v.id and r.tenant_id = ${tenantId} and v.val is distinct from v.prev`).count;
};

/**
 * Cancel or refund: the account grace (TENANT_GRACE_DAYS, like a deletion request) applies to every recording,
 * an earlier expiry stays. Then the daily purge deletes them.
 */
export const capRecordingExpiry = async (tx: Sql | TransactionSql, tenantId: string, now: Date) => {
  const until = new Date(now.getTime() + TENANT_GRACE_DAYS * DAY_MS);
  return (await tx`update recordings set expires_at = ${until}, expiry_warned_at = null
                   where tenant_id = ${tenantId} and (expires_at is null or expires_at > ${until})`).count;
};

/** The subscription an invoice belongs to: `subscription` on older API versions, `parent.subscription_details` on newer ones. */
const invoiceSubscription = (o: Record<string, unknown>): string | undefined => {
  const p = (o.parent as { subscription_details?: { subscription?: unknown } } | undefined)?.subscription_details?.subscription;
  const v = o.subscription ?? p;
  return typeof v === 'string' ? v : typeof v === 'object' && v && typeof (v as { id?: unknown }).id === 'string' ? (v as { id: string }).id : undefined;
};

export function registerBilling(app: Hono<Env>, sql: Sql, appCfg: Pick<Config, 'stripe' | 'livekitUrl' | 'trustProxy' | 'agent' | 'oauthSignup'>, deps: { stripe?: StripeClient; now?: () => Date }) {
  const cfg: StripeConfig | undefined = appCfg.stripe;
  const stripe = deps.stripe ?? (cfg ? stripeClient(cfg) : undefined);
  const now = deps.now ?? (() => new Date());
  const notConfigured = (c: Parameters<typeof err>[0]) => err(c, 503, 'billing_not_configured', 'Stripe billing is not configured on this server');
  const checkouts = limiter(CHECKOUT_RATE_MAX, CHECKOUT_RATE_WINDOW_MS);
  /** The add-on is only offered when its price is set and the paid AI can actually run on this server. */
  const addonSellable = () => !!cfg?.agentAddonPrice && platformAvailable(appCfg.agent);

  // Public: starts a Stripe Checkout for a plan. The webhook below does the provisioning.
  // JSON answers 201 {checkout_url}. A plain HTML form post (urlencoded, exactly one `plan`) gets a 303 to Stripe,
  // and on any error a small HTML page with the same status instead of JSON. Other content types take the JSON path.
  app.post('/billing/checkout', async (c) => {
    const isForm = /^application\/x-www-form-urlencoded\b/i.test(c.req.header('Content-Type') ?? '');
    const page = (kind: keyof typeof FORM_ERRORS, status: 400 | 429 | 500 | 503) => {
      c.header('Cache-Control', 'no-store');
      return c.html(checkoutErrorPage(kind), status);
    };
    if (!stripe || !cfg) return isForm ? page('not_configured', 503) : notConfigured(c);
    // One limiter for JSON and form posts together, checked before Stripe is called.
    const ip = clientIpOf(c, appCfg.trustProxy);
    if (checkouts.over(ip)) {
      c.header('Retry-After', String(CHECKOUT_RATE_WINDOW_MS / 1000));
      return isForm ? page('rate_limited', 429) : err(c, 429, 'rate_limited', 'Too many checkout attempts from this address, try again later');
    }
    checkouts.hit(ip);
    if (isForm) {
      const form = await c.req.parseBody({ all: true }).catch(() => undefined);
      // A repeated key arrives as an array, which fails z.enum: duplicates are a 400, never "last one wins".
      const parsed = checkoutForm.safeParse(form);
      if (!parsed.success) return page('invalid', 400);
      const agent = parsed.data.agent === '1';
      if (!cfg.prices[parsed.data.plan] || (agent && !addonSellable())) return page('plan_unavailable', 503);
      try {
        const s = await stripe.createCheckoutSession(parsed.data.plan, undefined, agent);
        return c.redirect(s.url, 303);
      } catch (e) {
        console.error(...errorLog(e));
        return page('stripe', 500); // same status as app.onError gives the JSON path
      }
    }
    const body = await parseBody(c, checkoutBody);
    if (!body.ok) return body.res;
    if (!cfg.prices[body.data.plan]) return err(c, 503, 'plan_unavailable', `The ${body.data.plan} plan is not available on this server yet`);
    if (body.data.agent_addon && !addonSellable()) return err(c, 503, 'addon_unavailable', 'The agent add-on is not available on this server yet');
    const s = await stripe.createCheckoutSession(body.data.plan, body.data.email, !!body.data.agent_addon);
    return c.json({ checkout_url: s.url }, 201);
  });

  // Signup: the profile (name, email, company) before Stripe Checkout, so the account is named and the email prefilled.
  // GET ?plan=starter (and agent=1, lang=nl from the site's plan buttons). POST validates, then 303 to Stripe.
  const sellable = () => PLANS.filter((p) => !!cfg?.prices[p]).map((id) => ({ id, cents: PLAN_PRICE_CENTS[id] }));
  const signupView = (c: Context, s: SignupState, status: 200 | 400 | 429 | 500 = 200, lang = langOf(c)) => {
    c.header('Cache-Control', 'no-store');
    // The language toggle returns here: without lang=, or the query would switch the language right back.
    const back = new URL(c.req.url);
    back.searchParams.delete('lang');
    const res = sendPage(c, appCfg.livekitUrl, signupPage({ lang, t: hostCopyFor(lang), csrf: csrfToken(c), back: back.pathname + back.search }, sellable(), s), status);
    // Browsers apply form-action to the redirect after a form post too: the form ends at Stripe Checkout.
    res.headers.set('Content-Security-Policy', hostCsp(appCfg.livekitUrl).replace("form-action 'self'", "form-action 'self' https://checkout.stripe.com"));
    return res;
  };
  app.get('/app/signup', async (c) => {
    if (!stripe || !cfg || !sellable().length) { c.header('Cache-Control', 'no-store'); return c.html(checkoutErrorPage('not_configured'), 503); }
    const qlang = c.req.query('lang');
    if (qlang === 'en' || qlang === 'nl') {
      // The site's Dutch pages link with lang=nl: remember it like the language toggle does, so the POST and /app keep it.
      setCookie(c, 'wc_lang', qlang, { httpOnly: true, secure: true, sameSite: 'Lax', path: '/', maxAge: 365 * 24 * 3600 });
    }
    const q = c.req.query('plan');
    const plan = sellable().find((p) => p.id === q)?.id ?? sellable()[0]!.id;
    return signupView(c, { plan, agent: c.req.query('agent') === '1' && addonSellable() }, 200, qlang === 'en' || qlang === 'nl' ? qlang : langOf(c));
  });
  app.post('/app/signup', async (c) => {
    if (!stripe || !cfg || !sellable().length) { c.header('Cache-Control', 'no-store'); return c.html(checkoutErrorPage('not_configured'), 503); }
    const f = await c.req.parseBody();
    const str = (k: string) => (typeof f[k] === 'string' ? (f[k] as string).slice(0, 400) : undefined);
    const t = hostCopyFor(langOf(c));
    const back: SignupState = { plan: str('plan') ?? 'starter', agent: str('agent') === '1', name: str('name'), email: str('email'), company: str('company') };
    const ip = clientIpOf(c, appCfg.trustProxy);
    if (checkouts.over(ip)) {
      c.header('Retry-After', String(CHECKOUT_RATE_WINDOW_MS / 1000));
      return signupView(c, { ...back, notice: t.login_rate }, 429);
    }
    const parsed = signupForm.safeParse(f);
    const errors: SignupState['errors'] = {};
    if (!parsed.success) {
      for (const i of parsed.error.issues) {
        const k = i.path[0];
        if (k === 'name' || k === 'email' || k === 'company' || k === 'plan') errors[k] = t[`su_err_${k}`];
      }
      // Only unknown or missing hidden fields failed (a stale or tampered form): say so instead of an empty error.
      return signupView(c, { ...back, errors, notice: Object.keys(errors).length ? undefined : FORM_ERRORS.invalid[langOf(c)] }, 400);
    }
    const d = parsed.data;
    const agent = d.agent === '1';
    if (!cfg.prices[d.plan]) return signupView(c, { ...back, errors: { plan: t.su_err_plan } }, 400);
    if (agent && !addonSellable()) return signupView(c, { ...back, agent: false, notice: FORM_ERRORS.plan_unavailable[langOf(c)] }, 400);
    checkouts.hit(ip);
    try {
      const s = await stripe.createCheckoutSession(d.plan, d.email, agent, { name: d.name, company: d.company, lang: langOf(c), source: appCfg.oauthSignup ? oauthSignupSource(c) : undefined });
      return c.redirect(s.url, 303);
    } catch (e) {
      console.error(...errorLog(e));
      return signupView(c, { ...back, notice: FORM_ERRORS.stripe[langOf(c)] }, 500);
    }
  });

  const CLAIM_TRIES = 40;
  // Stripe redirects the buyer here after paying. Shows the API key exactly once (HTML page; JSON for API clients),
  // and logs the buyer in to the host app: they just proved they hold the checkout session.
  app.get('/billing/claim', async (c) => {
    // HTML only for browsers (they accept text/html); curl, scripts and agents (*/*, or no Accept) keep the JSON contract.
    const wantsJson = !/text\/html/.test(c.req.header('Accept') ?? '');
    const lang = langOf(c);
    const n = { lang, t: hostCopyFor(lang), csrf: csrfToken(c), back: backOf(c) };
    const view = (v: ClaimView, status: 200 | 400 | 404 | 410) => sendPage(c, appCfg.livekitUrl, claimPage(n, v), status, false, true); // session_id is in the URL
    const sessionId = c.req.query('session_id') ?? '';
    if (!/^cs_[A-Za-z0-9_]{10,}$/.test(sessionId)) return wantsJson ? err(c, 400, 'invalid_request', 'session_id is required') : view({ kind: 'bad' }, 400);
    c.header('Cache-Control', 'no-store');
    const result = await sql.begin(async (tx) => {
      const [claim] = await tx<{ tenant_id: string; sealed: string | null; expires_at: Date; plan: Plan; billing_email: string | null }[]>`
        select k.tenant_id, k.sealed, k.expires_at, t.plan, t.billing_email from key_claims k join tenants t on t.id = k.tenant_id
        where k.checkout_hash = ${checkoutHash(sessionId)} for update of k`;
      if (!claim) return 'not_ready' as const;
      if (!claim.sealed) return 'already_claimed' as const;
      if (claim.expires_at.getTime() < now().getTime()) return 'claim_expired' as const;
      await tx`update key_claims set sealed = null, claimed_at = ${now()} where checkout_hash = ${checkoutHash(sessionId)}`;
      return { tenant_id: claim.tenant_id, plan: claim.plan, api_key: unseal(claim.sealed, sessionId), mailed: !!claim.billing_email };
    });
    if (result === 'not_ready') {
      if (wantsJson) return err(c, 404, 'not_ready', 'Payment not processed yet; retry in a few seconds');
      // The page reloads itself every 3 seconds, counting in ?try=, and stops after CLAIM_TRIES (about 2 minutes).
      const tries = /^\d{1,3}$/.test(c.req.query('try') ?? '') ? Number(c.req.query('try')) : 0;
      const again = `/billing/claim?session_id=${sessionId}`;
      return view({ kind: 'not_ready', again, next: tries < CLAIM_TRIES ? `${again}&try=${tries + 1}` : undefined }, 404);
    }
    if (result === 'already_claimed') return wantsJson ? err(c, 410, 'already_claimed', 'This API key was already shown once') : view({ kind: 'already_claimed' }, 410);
    if (result === 'claim_expired') return wantsJson ? err(c, 410, 'claim_expired', 'The claim link expired; contact support for a new key') : view({ kind: 'claim_expired' }, 410);
    // A browser that is already logged in keeps its session: a GET carries no CSRF token, so someone else's claim link
    // must not silently switch it to their tenant (login CSRF), nor replace a session of the same tenant.
    // A browser without a session lands in the dashboard, logged in. The key goes along once, sealed with the new
    // session token (only its hash is in the table), and the dashboard shows it folded away for developers.
    if (!(await currentSession(c, sql, now()))) {
      const token = await startSession(c, sql, result.tenant_id, 'claim', now());
      if (!wantsJson) {
        await sql`update app_sessions set welcome_key_sealed = ${seal(result.api_key, token)} where token_hash = ${hashKey(token)}`;
        // WC_OAUTH_SIGNUP=on: a buyer who came from an MCP client's login-first page goes back to its consent screen
        // (takeOAuthReturn only accepts /oauth/authorize paths). Consent still needs their click; the key waits in /app.
        return c.redirect((appCfg.oauthSignup && takeOAuthReturn(c)) || '/app', 303);
      }
    }
    const { mailed, ...data } = result;
    if (wantsJson) return c.json({ ...data, note: 'Shown once. Only its sha256 hash is stored.' });
    return view({ kind: 'key', apiKey: result.api_key, plan: result.plan, mailed }, 200);
  });

  app.post('/stripe/webhook', async (c) => {
    if (!cfg) return notConfigured(c);
    const raw = await c.req.text();
    if (!verifyStripeSignature(raw, c.req.header('Stripe-Signature'), cfg.webhookSecret, now().getTime())) {
      return err(c, 401, 'invalid_signature', 'Webhook signature invalid');
    }
    const event = JSON.parse(raw) as StripeEvent;
    const obj = event.data?.object ?? {};
    const at = new Date(event.created * 1000);

    // Line items are not in the payload: fetch them before the transaction (no network call while holding locks).
    let linePrices: string[] = [];
    if (event.type === 'checkout.session.completed' && stripe) {
      const [seen] = await sql`select 1 from events where source_id = ${event.id}`;
      if (!seen) {
        try {
          linePrices = await stripe.listLineItemPrices(String(obj.id ?? ''));
        } catch (e) {
          // 502 makes Stripe retry the event later; nothing was logged, so the retry is processed in full.
          if (e instanceof StripeError) return err(c, 502, 'stripe_error', e.message);
          throw e;
        }
      }
    }

    const outcome = await sql.begin(async (tx) => {
      const logged = await tx`
        insert into events (type, source_id, payload) values (${`stripe:${event.type}`}, ${event.id}, ${tx.json({ object_id: obj.id ?? null } as never)})
        on conflict (source_id) do nothing returning id`;
      if (!logged.length) return { duplicate: true };

      if (event.type === 'checkout.session.completed') {
        const s = obj as unknown as CheckoutSession;
        const check = checkCheckout(s, linePrices, cfg.prices, cfg.agentAddonPrice);
        if (!check.ok) {
          await tx`insert into events (type, payload) values ('stripe_checkout_rejected', ${tx.json({ session: s.id, reason: check.reason })})`;
          return { ignored: true, reason: check.reason };
        }
        const [existing] = await tx`select id from tenants where stripe_subscription_id = ${s.subscription!}`;
        if (existing) return { tenant_id: existing.id as string, provisioned: false };
        const email = s.customer_details?.email ?? s.customer_email ?? null;
        // From /app/signup (src/stripe.ts createCheckoutSession profile). Set by our server, read from the signed event.
        const meta = s.metadata ?? {};
        const company = meta.company?.trim().slice(0, 100) || null;
        const contact = meta.contact_name?.trim().slice(0, 100) || null;
        const lang = meta.lang === 'nl' ? 'nl' : 'en';
        const [t] = await tx<{ id: string }[]>`
          insert into tenants (name, contact_name, plan, billing_status, billing_email, stripe_customer_id, stripe_subscription_id,
                               stripe_checkout_hash, paid_at, agent_plan, agent_addon_since)
          values (${company || s.customer_details?.name || email || 'Stripe customer'}, ${contact}, ${check.plan}, 'active', ${email},
                  ${s.customer!}, ${s.subscription!}, ${checkoutHash(s.id)}, ${new Date(event.created * 1000)}, ${check.agent ? 'included' : 'none'}, ${check.agent ? at : null})
          returning id`;
        const mode = stripeKeyMode(cfg.secretKey); // a sandbox purchase gets a wc_test_ key
        const key = mintKey(mode);
        await insertKey(tx as unknown as Sql, t!.id, key, mode);
        await tx`insert into key_claims (checkout_hash, tenant_id, sealed, expires_at)
                 values (${checkoutHash(s.id)}, ${t!.id}, ${seal(key, s.id)}, ${new Date(now().getTime() + CLAIM_TTL_MS)})`;
        await tx`insert into events (tenant_id, type, payload) values (${t!.id}, 'tenant_provisioned', ${tx.json({ plan: check.plan, agent_addon: check.agent, ...(meta.source ? { source: meta.source } : {}) })})`;
        // Bought through a recovery link (checkout.session.expired below): the measure of whether those mails pay off.
        if (s.recovered_from) await tx`insert into events (tenant_id, type, payload) values (${t!.id}, 'checkout_recovered', ${tx.json({ session: s.id, recovered_from: s.recovered_from, plan: check.plan })})`;
        // Welcome mail with a link to log in to the dashboard. Never the key.
        if (email) await enqueueAccountMail(tx as unknown as Sql, { tenantId: t!.id, kind: 'welcome', to: email.toLowerCase(), lang }, now());
        return { tenant_id: t!.id, provisioned: true };
      }

      // Abandoned checkout: always counted (otherwise invisible), and with WC_CHECKOUT_RECOVERY=on at most one mail
      // with Stripe's recovery link. Never to an address that already has an account, never twice in 30 days.
      if (event.type === 'checkout.session.expired') {
        const s = obj as unknown as CheckoutSession;
        const r = checkRecovery(s, now().getTime());
        let reason: string | null = r.ok ? null : r.reason;
        if (r.ok && !cfg.checkoutRecovery) reason = 'recovery_off';
        if (r.ok && !reason) {
          const [hit] = await tx<{ why: string }[]>`
            select 'customer' as why from tenants where lower(billing_email) = ${r.email}
            union all select 'already_mailed' from mail_outbox where kind = 'checkout_recovery' and to_email = ${r.email}
              and created_at > ${new Date(now().getTime() - RECOVERY_MAIL_GAP_MS)}
            union all select 'suppressed' from mail_suppressions where email = ${r.email} and tenant_id is null
            limit 1`;
          reason = hit?.why ?? null;
        }
        const mailed = r.ok && !reason;
        if (mailed) {
          const sendAt = new Date(now().getTime() + RECOVERY_DELAY_MS);
          await tx`insert into mail_outbox (tenant_id, kind, to_email, lang, secret, meta, send_at, next_attempt_at, created_at)
                   values (null, 'checkout_recovery', ${r.email}, ${r.lang}, ${r.url}, ${tx.json({ plan: r.plan })}, ${sendAt}, ${sendAt}, ${now()})`;
        }
        // No address in the event: the plan and why it was or was not mailed are enough to count the funnel.
        await tx`insert into events (type, payload) values ('checkout_abandoned', ${tx.json({ session: s.id ?? null, plan: s.metadata?.plan ?? null, ...(s.metadata?.source ? { source: s.metadata.source } : {}), consent: s.consent?.promotions ?? null, mailed, reason })})`;
        return { abandoned: true, mailed };
      }

      if (event.type === 'customer.subscription.deleted') {
        const [t] = await tx<{ id: string }[]>`
          update tenants set billing_status = 'canceled', past_due_since = null, stripe_event_at = ${at}, agent_plan = 'none', agent_addon_since = null
          where stripe_subscription_id = ${String(obj.id)} and billing_status in ('active', 'trialing', 'past_due', 'unpaid') returning id`;
        // Keys stay: the billing gate makes /v1 read-only (402 on writes), so the tenant can still export. A refund revokes them.
        if (t) await tx`insert into events (tenant_id, type, payload) values (${t.id}, 'billing_updated', ${tx.json({ billing_status: 'canceled' })})`;
        if (t) await capRecordingExpiry(tx, t.id, now());
        return { tenant_id: t?.id ?? null, canceled: Boolean(t) };
      }

      // Lifecycle events below only apply when newer than the last one applied (Stripe does not guarantee order),
      // and never touch refunded, canceled or manual tenants.
      // created: normally before checkout.session.completed made the tenant (then it matches no row); handled the same
      // way so the add-on and the plan are right whichever arrives first.
      if (event.type === 'customer.subscription.updated' || event.type === 'customer.subscription.created') {
        const sub = obj as { id?: string; status?: string; items?: { data?: { price?: { id?: string } | null }[] } };
        const status = SUB_STATUS[sub.status ?? ''] ?? null;
        const all = sub.items?.data ?? [];
        // The agent add-on (STRIPE_PRICE_AGENT_ADDON) is its own item on the same subscription: it sets agent_plan and is
        // not a plan price. Without a configured add-on price nothing matches and agent_plan stays as it is.
        const isAddon = (i: { price?: { id?: string } | null }) => !!cfg.agentAddonPrice && i.price?.id === cfg.agentAddonPrice;
        const items = all.filter((i) => !isAddon(i));
        // A cancel that arrives as updated(status canceled) also ends the add-on.
        const agentPlan = sub.status === 'canceled' ? 'none' : cfg.agentAddonPrice && all.length ? (all.some(isAddon) ? 'included' : 'none') : null;
        // Plan change in the portal = another price. A price we do not know never keeps a pricier plan: starter, and logged.
        // An unset price (scale is optional) must not match an item without a price id (undefined === undefined).
        const known = items.length === 1 ? PLANS.find((p) => !!cfg.prices[p] && cfg.prices[p] === items[0]!.price?.id) ?? null : null;
        const unknownPrice = items.length > 0 && !known;
        const plan = known ?? (unknownPrice ? 'starter' : null);
        if (unknownPrice) await tx`insert into events (type, payload) values ('billing_unknown_price', ${tx.json({ subscription: sub.id ?? null })})`;
        if (agentPlan) await tx`update tenants set agent_plan = ${agentPlan}, ${addonSince(tx, agentPlan, at)} where stripe_subscription_id = ${String(sub.id)}
          and billing_status in ('active', 'trialing', 'past_due', 'unpaid') and (stripe_event_at is null or stripe_event_at <= ${at})`;
        if (!status && !plan) { await bump(tx, String(sub.id), at); return { ignored: true }; }
        const [before] = await tx<{ plan: Plan | null; billing_status: string }[]>`
          select plan, billing_status from tenants where stripe_subscription_id = ${String(sub.id)} for update`;
        const [t] = await tx<{ id: string; billing_status: string; plan: Plan }[]>`
          update tenants set billing_status = coalesce(${status}::text, billing_status), plan = coalesce(${plan}::text, plan),
            past_due_since = case when coalesce(${status}::text, billing_status) = 'past_due' then coalesce(past_due_since, ${at}) else null end,
            stripe_event_at = ${at}
          where stripe_subscription_id = ${String(sub.id)} and billing_status in ('active', 'trialing', 'past_due', 'unpaid')
            and (stripe_event_at is null or stripe_event_at <= ${at})
          returning id, billing_status, plan`;
        if (t) await tx`insert into events (tenant_id, type, payload) values (${t.id}, 'billing_updated', ${tx.json({ billing_status: t.billing_status, plan: t.plan })})`;
        else await bump(tx, String(sub.id), at);
        if (t && isPlan(t.plan) && t.plan !== before?.plan) await recomputeRecordingExpiry(tx, t.id, t.plan, now());
        // A cancel can arrive as updated(status canceled); the later deleted then matches no row, so cap here as well.
        if (t && t.billing_status === 'canceled' && before?.billing_status !== 'canceled') await capRecordingExpiry(tx, t.id, now());
        return { tenant_id: t?.id ?? null, updated: Boolean(t), ...(t ? { billing_status: t.billing_status, plan: t.plan } : {}) };
      }

      if (event.type === 'invoice.payment_failed' || event.type === 'invoice.paid') {
        const subId = invoiceSubscription(obj);
        if (!subId) return { ignored: true };
        const failed = event.type === 'invoice.payment_failed';
        // Failed: past_due, the 7 day grace starts at the first failure. Paid: back to active from past_due or unpaid.
        const [t] = failed
          ? await tx<{ id: string }[]>`
            update tenants set billing_status = 'past_due', past_due_since = coalesce(past_due_since, ${at}), stripe_event_at = ${at}
            where stripe_subscription_id = ${subId} and billing_status in ('active', 'trialing', 'past_due')
              and (stripe_event_at is null or stripe_event_at <= ${at}) returning id`
          : await tx<{ id: string }[]>`
            update tenants set billing_status = 'active', past_due_since = null, stripe_event_at = ${at}
            where stripe_subscription_id = ${subId} and billing_status in ('past_due', 'unpaid')
              and (stripe_event_at is null or stripe_event_at <= ${at}) returning id`;
        const billing_status = failed ? 'past_due' : 'active';
        if (t) await tx`insert into events (tenant_id, type, payload) values (${t.id}, 'billing_updated', ${tx.json({ billing_status })})`;
        else await bump(tx, subId, at);
        return { tenant_id: t?.id ?? null, updated: Boolean(t), ...(t ? { billing_status } : {}) };
      }
      return { ignored: true };
    });
    return c.json({ ok: true, ...outcome });
  });

  const loadTenant = async (id: string) => {
    const [t] = await sql<{
      plan: Plan | null; billing_status: string; paid_at: Date | null; refunded_at: Date | null;
      stripe_customer_id: string | null; stripe_subscription_id: string | null; agent_plan: string;
    }[]>`select plan, billing_status, paid_at, refunded_at, stripe_customer_id, stripe_subscription_id, agent_plan from tenants where id = ${id}`;
    return t!;
  };

  app.get('/v1/billing', async (c) => {
    const t = await loadTenant(c.var.tenantId);
    return c.json({
      plan: t.plan, billing_status: t.billing_status, paid_at: t.paid_at, refunded_at: t.refunded_at,
      refundable_until: t.paid_at ? refundableUntil(t.paid_at) : null,
      refund: refundDecision(t, now()),
      agent_plan: t.agent_plan, agent_addon_available: addonSellable() && !!t.stripe_subscription_id,
    });
  });

  // The agent add-on (Webinarclose AI) on or off for the running subscription, from Settings > Billing. Only the
  // configured add-on price is ever added or removed: no product or price is created, the plan item is never touched.
  app.post('/v1/billing/agent-addon', async (c) => {
    if (!stripe || !cfg) return notConfigured(c);
    const body = await parseBody(c, addonBody);
    // Adding needs a paid AI that can run here; removing always works (security review M2).
    if (!cfg.agentAddonPrice || (body.ok && body.data.enabled && !addonSellable())) return err(c, 503, 'addon_unavailable', 'The agent add-on is not available on this server');
    if (!body.ok) return body.res;
    const tenantId = c.var.tenantId;
    const t = await loadTenant(tenantId);
    if (!t.stripe_subscription_id) return err(c, 409, 'not_stripe_tenant', 'This account is not billed through Stripe');
    // Adding is a new charge: only on a subscription in good standing. Removing always works.
    if (body.data.enabled && t.billing_status !== 'active' && t.billing_status !== 'trialing') {
      return err(c, 409, 'billing_not_active', 'Fix billing first; the add-on can only be added to an active subscription');
    }
    try {
      const items = await stripe.getSubscriptionItems(t.stripe_subscription_id);
      const addon = items.find((i) => i.price === cfg.agentAddonPrice);
      if (body.data.enabled && !addon) {
        // Same items and same number of earlier switches = same key: a double click adds the item once, but adding
        // again after a removal is a new key (a replayed Stripe answer would turn the add-on on without a charge).
        const [n] = await sql<{ n: number }[]>`select count(*)::int as n from events where tenant_id = ${tenantId} and type = 'agent_addon'`;
        try {
          await stripe.addAgentAddon(t.stripe_subscription_id, `wc-agent-addon-${t.stripe_subscription_id}-${n!.n}-${items.map((i) => i.id).sort().join('.')}`);
        } catch (e) {
          // 409: the same key is in flight (a double click). The read back below decides.
          if (!(e instanceof StripeError && e.status === 409)) throw e;
        }
        // Read back: only an item that is really on the subscription turns the add-on on.
        if (!(await stripe.getSubscriptionItems(t.stripe_subscription_id)).some((i) => i.price === cfg.agentAddonPrice)) {
          return err(c, 502, 'stripe_error', 'Stripe did not confirm the add-on; nothing was turned on');
        }
      } else if (!body.data.enabled && addon) await stripe.removeSubscriptionItem(addon.id);
    } catch (e) {
      if (e instanceof StripeError && e.status === 402) return err(c, 409, 'payment_failed', 'The payment for the add-on did not go through; nothing was added');
      if (e instanceof StripeError) { console.error(...errorLog(e)); return err(c, 502, 'stripe_error', 'The payment provider did not accept the change; try again later'); }
      throw e;
    }
    // Stripe answered: set it now (the subscription.updated webhook that follows says the same).
    const agent_plan = body.data.enabled ? 'included' : 'none';
    await sql.begin(async (tx) => {
      await tx`update tenants set agent_plan = ${agent_plan}, ${addonSince(tx, agent_plan, now())} where id = ${tenantId} and billing_status in ('active', 'trialing', 'past_due', 'unpaid')`;
      await tx`insert into events (tenant_id, type, payload) values (${tenantId}, 'agent_addon', ${tx.json({ enabled: body.data.enabled })})`;
    });
    return c.json({ agent_plan });
  });

  // Stripe Billing Portal: update the card, change plan, cancel. Plan and status changes come back as webhooks.
  app.post('/v1/billing/portal', async (c) => {
    if (!stripe) return notConfigured(c);
    const t = await loadTenant(c.var.tenantId);
    if (!t.stripe_customer_id) return err(c, 409, 'not_stripe_tenant', 'This account is not billed through Stripe');
    try {
      const s = await stripe.createPortalSession(t.stripe_customer_id);
      return c.json({ portal_url: s.url }, 201);
    } catch (e) {
      if (e instanceof StripeError) return err(c, 502, 'stripe_error', e.message);
      throw e;
    }
  });

  // 14-day money back: refunds the charges, cancels the subscription, revokes every key of the tenant.
  app.post('/v1/billing/refund', async (c) => {
    if (!stripe) return notConfigured(c);
    const tenantId = c.var.tenantId;
    const t = await loadTenant(tenantId);
    const decision = refundDecision(t, now());
    if (decision !== 'eligible') return err(c, 409, decision, `Refund not possible: ${decision}`);
    try {
      const plan = planRefund(t.plan!, await stripe.listCharges(t.stripe_customer_id!), cfg?.agentAddonPrice ? cfg.agentAddonCents ?? 0 : 0);
      if (!plan.ok) {
        await sql`insert into events (tenant_id, type, payload) values (${tenantId}, 'refund_needs_review', ${sql.json({ reason: plan.reason })})`;
        return err(c, 409, 'refund_needs_review', 'This refund needs a manual check; nothing was refunded', { reason: plan.reason });
      }
      for (const ch of plan.charges) await stripe.refundCharge(ch.id);
      await stripe.cancelSubscription(t.stripe_subscription_id!);
      await sql.begin(async (tx) => {
        await tx`update tenants set billing_status = 'refunded', refunded_at = ${now()}, agent_plan = 'none', agent_addon_since = null where id = ${tenantId}`;
        await tx`update api_keys set revoked_at = now() where tenant_id = ${tenantId} and revoked_at is null`;
        await capRecordingExpiry(tx, tenantId, now());
        await tx`insert into events (tenant_id, type, payload)
                 values (${tenantId}, 'refunded', ${tx.json({ cents: plan.totalCents, charges: plan.charges.map((ch) => ch.id) })})`;
      });
      return c.json({ status: 'refunded', refunded_cents: plan.totalCents, currency: CURRENCY, api_keys: 'revoked' });
    } catch (e) {
      if (e instanceof StripeError) return err(c, 502, 'stripe_error', e.message);
      throw e;
    }
  });
}
