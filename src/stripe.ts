import { createHmac, timingSafeEqual } from 'node:crypto';
import type { ChargeLike, Plan } from './plans.js';

/** Stripe price id per plan. scale is optional: without it a scale checkout answers 503 plan_unavailable. */
export type PlanPrices = Omit<Record<Plan, string>, 'scale'> & { scale?: string };

export interface StripeConfig {
  secretKey: string;     // sk_test_... / sk_live_...
  webhookSecret: string; // whsec_...
  agentAddonCents?: number; // STRIPE_AGENT_ADDON_CENTS: the add-on's net monthly price, for the refund guard only
  agentAddonPrice?: string; // STRIPE_PRICE_AGENT_ADDON: subscription item that turns on Webinarclose AI (agent_plan)
  prices: PlanPrices; // Stripe price ids for the EUR 5 / 15 / 39 / 79 monthly prices; scale optional
  checkoutRecovery?: boolean; // WC_CHECKOUT_RECOVERY=on: consent box + Stripe recovery link + shorter expiry, so an abandoned checkout can get one mail (billing.ts)
  automaticTax?: boolean; // STRIPE_AUTOMATIC_TAX=on: Stripe Tax computes VAT, Checkout collects address + VAT id (needs Stripe Tax set up in the account)
  publicUrl: string;     // base URL of this API (it also serves the host app): checkout success/cancel, portal return to /app/settings/billing
}

const SIGNATURE_TOLERANCE_S = 300;

/** An abandoned session expires (and fires checkout.session.expired) this long after creation. Stripe: 30 min to 24 h. */
export const CHECKOUT_RECOVERY_EXPIRES_S = 2 * 3600;

/**
 * Checkout Session params for abandoned-cart recovery (docs.stripe.com/payments/checkout/abandoned-carts):
 * ask for promotions consent, have Stripe make a 30-day recovery URL on expiry, keep promotion codes on the copy,
 * and expire after 2 h instead of 24 h so the mail arrives while the buyer still remembers.
 */
export const checkoutRecoveryParams = (nowMs: number) => ({
  'consent_collection[promotions]': 'auto',
  'after_expiration[recovery][enabled]': 'true',
  'after_expiration[recovery][allow_promotion_codes]': 'true',
  expires_at: Math.floor(nowMs / 1000) + CHECKOUT_RECOVERY_EXPIRES_S,
});

/** Keys minted by a test-mode Stripe account are wc_test_ keys, so a sandbox purchase never looks live. */
export const stripeKeyMode = (secretKey: string): 'live' | 'test' => (/^(sk|rk)_test_/.test(secretKey) ? 'test' : 'live');

/**
 * Verifies a `Stripe-Signature` header (t=...,v1=...) the way Stripe documents it:
 * HMAC-SHA256 over `${t}.${rawBody}` with the endpoint secret, constant-time compare, 5 min tolerance.
 */
export function verifyStripeSignature(rawBody: string, header: string | undefined, secret: string, now = Date.now()): boolean {
  if (!header) return false;
  const parts = header.split(',').map((p) => p.split('=') as [string, string | undefined]);
  const t = Number(parts.find(([k]) => k === 't')?.[1]);
  const sigs = parts.filter(([k, v]) => k === 'v1' && v).map(([, v]) => v!);
  if (!Number.isInteger(t) || !sigs.length) return false;
  if (Math.abs(Math.floor(now / 1000) - t) > SIGNATURE_TOLERANCE_S) return false;
  const expected = createHmac('sha256', secret).update(`${t}.${rawBody}`).digest();
  return sigs.some((s) => {
    const got = Buffer.from(s, 'hex');
    return got.length === expected.length && timingSafeEqual(got, expected);
  });
}

/** Test helper and docs: builds a valid header for a body. */
export function signStripePayload(rawBody: string, secret: string, t = Math.floor(Date.now() / 1000)): string {
  return `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex')}`;
}

export class StripeError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message);
  }
}

const STRIPE_ORIGIN = 'https://api.stripe.com';
const STRIPE_ID = /^[a-z]{2,4}_[A-Za-z0-9]+$/;

function form(params: Record<string, string | number | undefined>): string {
  const f = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined) f.append(k, String(v));
  return f.toString();
}

/**
 * The only way this app talks to Stripe. Outbound guard: fixed origin, a fixed set of operations,
 * ids checked against Stripe's id shape before they go into a path, idempotency keys on writes.
 */
export function stripeClient(cfg: StripeConfig, fetchImpl: typeof fetch = fetch) {
  const id = (v: string, prefix: string) => {
    // Checkout session ids carry the mode: cs_test_... / cs_live_...
    const shape = prefix === 'cs' ? /^cs_(?:test|live)_[A-Za-z0-9]+$/ : STRIPE_ID;
    if (!shape.test(v) || !v.startsWith(`${prefix}_`)) throw new StripeError(400, 'bad_id', `not a Stripe ${prefix} id`);
    return v;
  };
  const call = async <T>(method: 'GET' | 'POST' | 'DELETE', path: string, body?: string, idempotencyKey?: string): Promise<T> => {
    const res = await fetchImpl(new URL(path, STRIPE_ORIGIN), {
      method,
      headers: {
        Authorization: `Bearer ${cfg.secretKey}`,
        ...(body ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
        ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
      },
      body,
    });
    const json = (await res.json().catch(() => ({}))) as { error?: { code?: string; message?: string } };
    if (!res.ok) throw new StripeError(res.status, json.error?.code ?? 'stripe_error', json.error?.message ?? `Stripe ${res.status}`);
    return json as T;
  };

  return {
    /** agent: also the agent add-on (STRIPE_PRICE_AGENT_ADDON) as a second line on the same subscription. */
    /** profile: from /app/signup (our own validated form), carried in metadata so the webhook can name the tenant. */
    createCheckoutSession: (plan: Plan, email?: string, agent = false, profile?: { name: string; company: string; lang: 'en' | 'nl'; source?: string }) => {
      // Defence in depth: never ask Stripe for a checkout without a price.
      const price = cfg.prices[plan];
      if (!price) return Promise.reject(new StripeError(503, 'plan_unavailable', `no Stripe price is set for the ${plan} plan`));
      if (agent && !cfg.agentAddonPrice) return Promise.reject(new StripeError(503, 'addon_unavailable', 'no Stripe price is set for the agent add-on'));
      return call<{ id: string; url: string }>('POST', '/v1/checkout/sessions', form({
        mode: 'subscription',
        'line_items[0][price]': price,
        'line_items[0][quantity]': 1,
        ...(agent ? { 'line_items[1][price]': cfg.agentAddonPrice, 'line_items[1][quantity]': 1, 'metadata[agent_addon]': '1' } : {}),
        'metadata[plan]': plan,
        ...(profile ? { 'metadata[contact_name]': profile.name, 'metadata[company]': profile.company, 'metadata[lang]': profile.lang, 'metadata[source]': profile.source } : {}),
        'subscription_data[metadata][plan]': plan,
        allow_promotion_codes: 'true', // coupons like PRODUCTHUNT; the webhook checks the price id, not the amount
        payment_method_collection: 'always', // a card on file even when a 100% code makes the first invoice zero
        customer_email: email,
        ...(cfg.checkoutRecovery ? checkoutRecoveryParams(Date.now()) : {}),
        ...(cfg.automaticTax ? { 'automatic_tax[enabled]': 'true', 'tax_id_collection[enabled]': 'true', billing_address_collection: 'required' } : {}),
        success_url: `${cfg.publicUrl}/billing/claim?session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${cfg.publicUrl}/`,
      }));
    },
    listCharges: async (customerId: string) =>
      (await call<{ data: ChargeLike[] }>('GET', `/v1/charges?${form({ customer: id(customerId, 'cus'), limit: 10 })}`)).data,
    /** Price ids on a checkout session, in line order. The webhook payload does not carry line items. */
    listLineItemPrices: async (sessionId: string) =>
      (await call<{ data: { price?: { id?: string } | null }[] }>('GET', `/v1/checkout/sessions/${id(sessionId, 'cs')}/line_items?limit=10`))
        .data.map((li) => li.price?.id ?? ''),
    createPortalSession: async (customerId: string) =>
      call<{ id: string; url: string }>('POST', '/v1/billing_portal/sessions',
        form({ customer: id(customerId, 'cus'), return_url: `${cfg.publicUrl}/app/settings/billing` })),
    refundCharge: async (chargeId: string) =>
      call<{ id: string; status: string; amount: number }>('POST', '/v1/refunds',
        form({ charge: id(chargeId, 'ch'), reason: 'requested_by_customer' }), `wc-refund-${chargeId}`),
    /** Price id per item of a subscription (the agent add-on is found by its price). */
    getSubscriptionItems: async (subscriptionId: string) =>
      (await call<{ items?: { data?: { id: string; price?: { id?: string } | null }[] } }>('GET', `/v1/subscriptions/${id(subscriptionId, 'sub')}`))
        .items?.data?.map((i) => ({ id: i.id, price: i.price?.id ?? '' })) ?? [],
    /**
     * Adds the agent add-on to a running subscription. Charged now, prorated for the rest of the period
     * (always_invoice), and refused when that payment fails (error_if_incomplete), so access is never ahead of payment.
     */
    addAgentAddon: async (subscriptionId: string, idempotencyKey: string) => {
      if (!cfg.agentAddonPrice) throw new StripeError(503, 'addon_unavailable', 'no Stripe price is set for the agent add-on');
      return call<{ id: string }>('POST', '/v1/subscription_items', form({
        subscription: id(subscriptionId, 'sub'), price: cfg.agentAddonPrice, quantity: 1,
        proration_behavior: 'always_invoice', payment_behavior: 'error_if_incomplete',
      }), idempotencyKey);
    },
    /** Removes the add-on item. No credit for the rest of the period (proration none): the agent stops now. */
    removeSubscriptionItem: async (itemId: string) => {
      try {
        await call('DELETE', `/v1/subscription_items/${id(itemId, 'si')}?${form({ proration_behavior: 'none' })}`);
      } catch (e) {
        if (!(e instanceof StripeError && e.status === 404)) throw e; // already gone is fine
      }
    },
    cancelSubscription: async (subscriptionId: string) => {
      try {
        await call('DELETE', `/v1/subscriptions/${id(subscriptionId, 'sub')}`);
      } catch (e) {
        if (!(e instanceof StripeError && e.status === 404)) throw e; // already gone is fine
      }
    },
  };
}
export type StripeClient = ReturnType<typeof stripeClient>;
