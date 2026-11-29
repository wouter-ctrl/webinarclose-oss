import type { Hono } from 'hono';
import { z } from 'zod';
import type { TransactionSql } from 'postgres';
import type { Sql } from './db.js';
import { err, errorLog, parseBody, type Env } from './http.js';
import { checkoutHash, insertKey, mintKey, seal, unseal } from './keys.js';
import { clientIpOf, limiter } from './embed.js';
import { html } from './page.js';
import { CURRENCY, PLANS, RECORDING_NOTICE_DAYS, RECORDING_RETENTION_DAYS, isPlan, planRefund, refundDecision, refundableUntil, type Plan } from './plans.js';
import { TENANT_GRACE_DAYS } from './retention.js';
import type { Config } from './app.js';
import { enqueueAccountMail } from './mail.js';
import { backOf, langOf } from './host.js';
import { hostCopyFor } from './host-copy.js';
import { claimPage, sendPage, type ClaimView } from './host-views.js';
import { csrfToken, currentSession, startSession } from './session.js';
import { StripeError, stripeClient, stripeKeyMode, verifyStripeSignature, type PlanPrices, type StripeClient, type StripeConfig } from './stripe.js';

const CLAIM_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const CHECKOUT_RATE_MAX = 10; // checkout sessions per address per 10 minutes
const CHECKOUT_RATE_WINDOW_MS = 10 * 60_000;

const checkoutBody = z.object({ plan: z.enum(PLANS), email: z.email().max(320).optional() });
// The site's plan buttons send only plan. No email on this path: a cross-site form must not be able to lock the billing email.
const checkoutForm = z.object({ plan: z.enum(PLANS) }).strict();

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
}

export type CheckoutRejection = 'not_subscription' | 'not_paid' | 'wrong_currency' | 'unknown_plan' | 'price_mismatch' | 'missing_ids';

/**
 * Decides whether a completed checkout session may create a tenant. Pure, so it is tested directly.
 * linePrices: the price ids on the session (Stripe line items); prices: our configured price id per plan.
 */
export function checkCheckout(s: CheckoutSession, linePrices: string[], prices: PlanPrices): { ok: true; plan: Plan } | { ok: false; reason: CheckoutRejection } {
  if (s.mode !== 'subscription') return { ok: false, reason: 'not_subscription' };
  // no_payment_required: a 100% promotion code, so the first invoice is zero.
  if (s.payment_status !== 'paid' && s.payment_status !== 'no_payment_required') return { ok: false, reason: 'not_paid' };
  if (s.currency !== CURRENCY) return { ok: false, reason: 'wrong_currency' };
  const plan = s.metadata?.plan;
  if (!isPlan(plan)) return { ok: false, reason: 'unknown_plan' };
  // A promotion code lowers the amount, so the amount proves nothing. The price id says what was bought.
  // An unset price (scale is optional) never matches, not even an empty line price.
  if (!prices[plan] || linePrices.length !== 1 || linePrices[0] !== prices[plan]) return { ok: false, reason: 'price_mismatch' };
  if (!s.id || !s.customer || !s.subscription) return { ok: false, reason: 'missing_ids' };
  return { ok: true, plan };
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

export function registerBilling(app: Hono<Env>, sql: Sql, appCfg: Pick<Config, 'stripe' | 'livekitUrl' | 'trustProxy'>, deps: { stripe?: StripeClient; now?: () => Date }) {
  const cfg: StripeConfig | undefined = appCfg.stripe;
  const stripe = deps.stripe ?? (cfg ? stripeClient(cfg) : undefined);
  const now = deps.now ?? (() => new Date());
  const notConfigured = (c: Parameters<typeof err>[0]) => err(c, 503, 'billing_not_configured', 'Stripe billing is not configured on this server');
  const checkouts = limiter(CHECKOUT_RATE_MAX, CHECKOUT_RATE_WINDOW_MS);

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
      if (!cfg.prices[parsed.data.plan]) return page('plan_unavailable', 503);
      try {
        const s = await stripe.createCheckoutSession(parsed.data.plan);
        return c.redirect(s.url, 303);
      } catch (e) {
        console.error(...errorLog(e));
        return page('stripe', 500); // same status as app.onError gives the JSON path
      }
    }
    const body = await parseBody(c, checkoutBody);
    if (!body.ok) return body.res;
    if (!cfg.prices[body.data.plan]) return err(c, 503, 'plan_unavailable', `The ${body.data.plan} plan is not available on this server yet`);
    const s = await stripe.createCheckoutSession(body.data.plan, body.data.email);
    return c.json({ checkout_url: s.url }, 201);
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
    if (!(await currentSession(c, sql, now()))) await startSession(c, sql, result.tenant_id, 'claim', now());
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
        const check = checkCheckout(s, linePrices, cfg.prices);
        if (!check.ok) {
          await tx`insert into events (type, payload) values ('stripe_checkout_rejected', ${tx.json({ session: s.id, reason: check.reason })})`;
          return { ignored: true, reason: check.reason };
        }
        const [existing] = await tx`select id from tenants where stripe_subscription_id = ${s.subscription!}`;
        if (existing) return { tenant_id: existing.id as string, provisioned: false };
        const email = s.customer_details?.email ?? s.customer_email ?? null;
        const [t] = await tx<{ id: string }[]>`
          insert into tenants (name, plan, billing_status, billing_email, stripe_customer_id, stripe_subscription_id,
                               stripe_checkout_hash, paid_at)
          values (${s.customer_details?.name || email || 'Stripe customer'}, ${check.plan}, 'active', ${email},
                  ${s.customer!}, ${s.subscription!}, ${checkoutHash(s.id)}, ${new Date(event.created * 1000)})
          returning id`;
        const mode = stripeKeyMode(cfg.secretKey); // a sandbox purchase gets a wc_test_ key
        const key = mintKey(mode);
        await insertKey(tx as unknown as Sql, t!.id, key, mode);
        await tx`insert into key_claims (checkout_hash, tenant_id, sealed, expires_at)
                 values (${checkoutHash(s.id)}, ${t!.id}, ${seal(key, s.id)}, ${new Date(now().getTime() + CLAIM_TTL_MS)})`;
        await tx`insert into events (tenant_id, type, payload) values (${t!.id}, 'tenant_provisioned', ${tx.json({ plan: check.plan })})`;
        // Welcome mail with a link to log in to the dashboard. Never the key.
        if (email) await enqueueAccountMail(tx as unknown as Sql, { tenantId: t!.id, kind: 'welcome', to: email.toLowerCase() }, now());
        return { tenant_id: t!.id, provisioned: true };
      }

      if (event.type === 'customer.subscription.deleted') {
        const [t] = await tx<{ id: string }[]>`
          update tenants set billing_status = 'canceled', past_due_since = null, stripe_event_at = ${at}
          where stripe_subscription_id = ${String(obj.id)} and billing_status in ('active', 'trialing', 'past_due', 'unpaid') returning id`;
        // Keys stay: the billing gate makes /v1 read-only (402 on writes), so the tenant can still export. A refund revokes them.
        if (t) await tx`insert into events (tenant_id, type, payload) values (${t.id}, 'billing_updated', ${tx.json({ billing_status: 'canceled' })})`;
        if (t) await capRecordingExpiry(tx, t.id, now());
        return { tenant_id: t?.id ?? null, canceled: Boolean(t) };
      }

      // Lifecycle events below only apply when newer than the last one applied (Stripe does not guarantee order),
      // and never touch refunded, canceled or manual tenants.
      if (event.type === 'customer.subscription.updated') {
        const sub = obj as { id?: string; status?: string; items?: { data?: { price?: { id?: string } | null }[] } };
        const status = SUB_STATUS[sub.status ?? ''] ?? null;
        const items = sub.items?.data ?? [];
        // Plan change in the portal = another price. A price we do not know never keeps a pricier plan: starter, and logged.
        // An unset price (scale is optional) must not match an item without a price id (undefined === undefined).
        const known = items.length === 1 ? PLANS.find((p) => !!cfg.prices[p] && cfg.prices[p] === items[0]!.price?.id) ?? null : null;
        const unknownPrice = items.length > 0 && !known;
        const plan = known ?? (unknownPrice ? 'starter' : null);
        if (unknownPrice) await tx`insert into events (type, payload) values ('billing_unknown_price', ${tx.json({ subscription: sub.id ?? null })})`;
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
      stripe_customer_id: string | null; stripe_subscription_id: string | null;
    }[]>`select plan, billing_status, paid_at, refunded_at, stripe_customer_id, stripe_subscription_id from tenants where id = ${id}`;
    return t!;
  };

  app.get('/v1/billing', async (c) => {
    const t = await loadTenant(c.var.tenantId);
    return c.json({
      plan: t.plan, billing_status: t.billing_status, paid_at: t.paid_at, refunded_at: t.refunded_at,
      refundable_until: t.paid_at ? refundableUntil(t.paid_at) : null,
      refund: refundDecision(t, now()),
    });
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
      const plan = planRefund(t.plan!, await stripe.listCharges(t.stripe_customer_id!));
      if (!plan.ok) {
        await sql`insert into events (tenant_id, type, payload) values (${tenantId}, 'refund_needs_review', ${sql.json({ reason: plan.reason })})`;
        return err(c, 409, 'refund_needs_review', 'This refund needs a manual check; nothing was refunded', { reason: plan.reason });
      }
      for (const ch of plan.charges) await stripe.refundCharge(ch.id);
      await stripe.cancelSubscription(t.stripe_subscription_id!);
      await sql.begin(async (tx) => {
        await tx`update tenants set billing_status = 'refunded', refunded_at = ${now()} where id = ${tenantId}`;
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
