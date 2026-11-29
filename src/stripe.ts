import { createHmac, timingSafeEqual } from 'node:crypto';
import type { ChargeLike, Plan } from './plans.js';

/** Stripe price id per plan. scale is optional: without it a scale checkout answers 503 plan_unavailable. */
export type PlanPrices = Omit<Record<Plan, string>, 'scale'> & { scale?: string };

export interface StripeConfig {
  secretKey: string;     // sk_test_... / sk_live_...
  webhookSecret: string; // whsec_...
  prices: PlanPrices; // Stripe price ids for the EUR 5 / 15 / 39 / 79 monthly prices; scale optional
  publicUrl: string;     // base URL of this API (it also serves the host app): checkout success/cancel, portal return to /app/account
}

const SIGNATURE_TOLERANCE_S = 300;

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
 * The only way this app talks to Stripe. Outbound guard: fixed origin, six fixed operations,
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
    createCheckoutSession: (plan: Plan, email?: string) => {
      // Defence in depth: never ask Stripe for a checkout without a price.
      const price = cfg.prices[plan];
      if (!price) return Promise.reject(new StripeError(503, 'plan_unavailable', `no Stripe price is set for the ${plan} plan`));
      return call<{ id: string; url: string }>('POST', '/v1/checkout/sessions', form({
        mode: 'subscription',
        'line_items[0][price]': price,
        'line_items[0][quantity]': 1,
        'metadata[plan]': plan,
        'subscription_data[metadata][plan]': plan,
        allow_promotion_codes: 'true', // coupons like PRODUCTHUNT; the webhook checks the price id, not the amount
        payment_method_collection: 'always', // a card on file even when a 100% code makes the first invoice zero
        customer_email: email,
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
        form({ customer: id(customerId, 'cus'), return_url: `${cfg.publicUrl}/app/account` })),
    refundCharge: async (chargeId: string) =>
      call<{ id: string; status: string; amount: number }>('POST', '/v1/refunds',
        form({ charge: id(chargeId, 'ch'), reason: 'requested_by_customer' }), `wc-refund-${chargeId}`),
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
