import { afterEach, describe, expect, it } from 'vitest';
import { checkCheckout } from '../src/billing.js';
import { seal, unseal } from '../src/keys.js';
import {
  DEFAULT_MAX_CONCURRENT_VIEWERS, PLAN_MAX_VIEWERS, PLAN_PRICE_CENTS, REFUND_WINDOW_MS, apiRegDailyCap, mailDailyCap, maxViewersFor,
  planMaxViewers, planRefund, refundDecision, type ChargeLike,
} from '../src/plans.js';
import { RECORDING_NOTICE_DAYS, RECORDING_RETENTION_DAYS, recordingExpiresAt } from '../src/plans.js';
import { signStripePayload, verifyStripeSignature } from '../src/stripe.js';

describe('14-day refund window', () => {
  const paid = new Date('2026-12-01T10:00:00Z');
  const at = (ms: number) => new Date(paid.getTime() + ms);
  it('is eligible up to and including 14 days, not one ms later', () => {
    expect(REFUND_WINDOW_MS).toBe(1_209_600_000);
    expect(refundDecision({ billing_status: 'active', paid_at: paid }, at(0))).toBe('eligible');
    expect(refundDecision({ billing_status: 'active', paid_at: paid }, at(REFUND_WINDOW_MS))).toBe('eligible');
    expect(refundDecision({ billing_status: 'active', paid_at: paid }, at(REFUND_WINDOW_MS + 1))).toBe('window_expired');
  });
  it('refuses refunded, canceled and manual tenants', () => {
    expect(refundDecision({ billing_status: 'refunded', paid_at: paid }, paid)).toBe('not_active');
    expect(refundDecision({ billing_status: 'canceled', paid_at: paid }, paid)).toBe('not_active');
    expect(refundDecision({ billing_status: 'manual', paid_at: null }, paid)).toBe('not_stripe_tenant');
  });
});

describe('refund outbound guard', () => {
  const ch = (id: string, amount: number, extra: Partial<ChargeLike> = {}): ChargeLike =>
    ({ id, amount, currency: 'eur', paid: true, refunded: false, status: 'succeeded', ...extra });
  it('refunds the open charges of the plan, VAT included', () => {
    expect(PLAN_PRICE_CENTS).toEqual({ starter: 500, pro: 1500, business: 3900, scale: 7900 });
    expect(planRefund('pro', [ch('ch_1', 1905), ch('ch_0', 1500, { refunded: true })]))
      .toEqual({ ok: true, charges: [ch('ch_1', 1905)], totalCents: 1905 }); // 1500 * 1.27
    expect(planRefund('business', [ch('ch_1', 4953)])).toMatchObject({ ok: true, totalCents: 4953 }); // 3900 * 1.27
  });
  it('counts the agent add-on on the same invoice (plan + add-on, VAT included)', () => {
    // Pro 15 + an add-on of 9 (test value; the real price is not set) at 27% VAT = 3048 cents.
    expect(planRefund('pro', [ch('ch_1', 3048)])).toEqual({ ok: false, reason: 'charge_out_of_bounds' });
    expect(planRefund('pro', [ch('ch_1', 3048)], 900)).toMatchObject({ ok: true, totalCents: 3048 });
    expect(planRefund('pro', [ch('ch_1', 3049)], 900)).toEqual({ ok: false, reason: 'charge_out_of_bounds' });
    expect(planRefund('pro', [ch('ch_1', 1905)], -5000)).toMatchObject({ ok: true }); // a bad add-on value never lowers the cap below the plan
  });
  it('blocks anything it cannot explain', () => {
    expect(planRefund('starter', [])).toEqual({ ok: false, reason: 'no_charge' });
    expect(planRefund('starter', [ch('ch_1', 636)])).toEqual({ ok: false, reason: 'charge_out_of_bounds' });
    expect(planRefund('starter', [ch('ch_1', 500, { currency: 'usd' })])).toEqual({ ok: false, reason: 'charge_out_of_bounds' });
    expect(planRefund('starter', [ch('a', 500), ch('b', 500), ch('c', 500)])).toEqual({ ok: false, reason: 'too_many_charges' });
    expect(planRefund('starter', [ch('ch_1', 500, { status: 'failed', paid: false })])).toEqual({ ok: false, reason: 'no_charge' });
  });
});

describe('checkout validation', () => {
  const good = {
    id: 'cs_test_1', mode: 'subscription', payment_status: 'paid', currency: 'eur', amount_subtotal: 1500,
    customer: 'cus_1', subscription: 'sub_1', metadata: { plan: 'pro' },
  };
  const prices = { starter: 'price_starter', pro: 'price_pro', business: 'price_business', scale: 'price_scale' };
  it('accepts a paid EUR subscription at the plan price', () => expect(checkCheckout(good, ['price_pro'], prices)).toEqual({ ok: true, plan: 'pro', agent: false }));
  // Promotion codes: the amount no longer matters, the price id does.
  it('accepts a partly discounted total', () =>
    expect(checkCheckout({ ...good, amount_subtotal: 1500 }, ['price_pro'], prices)).toEqual({ ok: true, plan: 'pro', agent: false }));
  it('accepts a 100% discount (no_payment_required)', () =>
    expect(checkCheckout({ ...good, payment_status: 'no_payment_required', amount_subtotal: 1500 }, ['price_pro'], prices)).toEqual({ ok: true, plan: 'pro', agent: false }));
  it.each([
    [['price_starter']], [[]], [['price_pro', 'price_pro']], [['price_someone_else']],
  ])('rejects line prices %o as price_mismatch', (lines) =>
    expect(checkCheckout(good, lines, prices)).toEqual({ ok: false, reason: 'price_mismatch' }));
  it.each([
    [{ mode: 'payment' }, 'not_subscription'],
    [{ payment_status: 'unpaid' }, 'not_paid'],
    [{ currency: 'usd' }, 'wrong_currency'],
    [{ metadata: { plan: 'enterprise' } }, 'unknown_plan'],
    [{ metadata: null }, 'unknown_plan'],
    [{ subscription: null }, 'missing_ids'],
  ])('rejects %o as %s', (patch, reason) => expect(checkCheckout({ ...good, ...patch }, ['price_pro'], prices)).toEqual({ ok: false, reason }));
});

describe('Stripe signature', () => {
  const secret = 'whsec_test_secret';
  const body = '{"id":"evt_1"}';
  const now = 1_800_000_000_000;
  const t = now / 1000;
  it('accepts a valid signature, also among several v1 values', () => {
    expect(verifyStripeSignature(body, signStripePayload(body, secret, t), secret, now)).toBe(true);
    expect(verifyStripeSignature(body, `t=${t},v1=${'0'.repeat(64)},${signStripePayload(body, secret, t).split(',')[1]}`, secret, now)).toBe(true);
  });
  it('rejects tampering, wrong secret, stale or missing headers', () => {
    expect(verifyStripeSignature(body.replace('1', '2'), signStripePayload(body, secret, t), secret, now)).toBe(false);
    expect(verifyStripeSignature(body, signStripePayload(body, 'whsec_other', t), secret, now)).toBe(false);
    expect(verifyStripeSignature(body, signStripePayload(body, secret, t - 301), secret, now)).toBe(false);
    expect(verifyStripeSignature(body, undefined, secret, now)).toBe(false);
    expect(verifyStripeSignature(body, 'garbage', secret, now)).toBe(false);
  });
});

describe('key sealing', () => {
  it('round-trips with the session id and fails with any other', () => {
    const s = seal('wc_live_abc', 'cs_test_session');
    expect(s).not.toContain('wc_live');
    expect(unseal(s, 'cs_test_session')).toBe('wc_live_abc');
    expect(() => unseal(s, 'cs_test_other')).toThrow();
  });
});

describe('health token', () => {
  it('unset means off; a short token refuses to start', async () => {
    const { healthToken } = await import('../src/config.js');
    expect(healthToken(undefined)).toBeUndefined();
    expect(healthToken('')).toBeUndefined();
    expect(() => healthToken('short')).toThrow(/at least 32/);
    expect(healthToken('a'.repeat(48))).toBe('a'.repeat(48));
  });
});

describe('pricing v2: scale plan', () => {
  const ENV_KEYS = ['STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET', 'STRIPE_PRICE_STARTER', 'STRIPE_PRICE_PRO', 'STRIPE_PRICE_BUSINESS', 'STRIPE_PRICE_SCALE', 'WC_PUBLIC_URL', 'WC_MAX_CONCURRENT_VIEWERS', 'WC_PLAN_MAX_VIEWERS', 'WC_HEALTH_TOKEN'];
  const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });
  const stripeEnv = () => {
    Object.assign(process.env, {
      STRIPE_SECRET_KEY: 'sk_test_x', STRIPE_WEBHOOK_SECRET: 'whsec_x', STRIPE_PRICE_STARTER: 'price_starter',
      STRIPE_PRICE_PRO: 'price_pro', STRIPE_PRICE_BUSINESS: 'price_business', WC_PUBLIC_URL: 'https://wc.example',
    });
    delete process.env.STRIPE_PRICE_SCALE;
  };

  it('caps viewers per plan at 20/100/300/750', () =>
    expect(PLAN_MAX_VIEWERS).toEqual({ starter: 20, pro: 100, business: 300, scale: 750 }));
  it('gives scale 750 viewers, never above the server cap', () => {
    expect(maxViewersFor('scale')).toBe(750);
    expect(maxViewersFor('scale', PLAN_MAX_VIEWERS, 300)).toBe(300);
  });
  it('accepts scale in WC_PLAN_MAX_VIEWERS and rejects unknown plans', () => {
    expect(planMaxViewers('scale=500')).toEqual({ starter: 20, pro: 100, business: 300, scale: 500 });
    expect(() => planMaxViewers('enterprise=5')).toThrow(/bad entry/);
  });

  it('defaults the server cap to 750 viewers', () => expect(DEFAULT_MAX_CONCURRENT_VIEWERS).toBe(750));
  it('loadConfig uses the 750 server cap without env and honours WC_MAX_CONCURRENT_VIEWERS', async () => {
    const { loadConfig } = await import('../src/config.js');
    for (const k of ['STRIPE_SECRET_KEY', 'WC_PLAN_MAX_VIEWERS', 'WC_HEALTH_TOKEN', 'WC_MAX_CONCURRENT_VIEWERS']) delete process.env[k];
    expect(loadConfig().maxConcurrentViewers).toBe(750);
    process.env.WC_MAX_CONCURRENT_VIEWERS = '120';
    expect(loadConfig().maxConcurrentViewers).toBe(120);
  });

  it('gives scale mail and API registration caps of 60000; no plan keeps 30000', () => {
    expect(mailDailyCap('scale')).toBe(60_000);
    expect(apiRegDailyCap('scale')).toBe(60_000);
    expect(mailDailyCap(null)).toBe(30_000);
  });

  it('checkCheckout rejects a scale session as price_mismatch when no scale price is configured', () => {
    const scaleSession = { id: 'cs_test_s', mode: 'subscription', payment_status: 'paid', currency: 'eur', customer: 'cus_1', subscription: 'sub_1', metadata: { plan: 'scale' } };
    const noScale = { starter: 'price_starter', pro: 'price_pro', business: 'price_business' };
    expect(checkCheckout(scaleSession, ['price_scale'], noScale)).toEqual({ ok: false, reason: 'price_mismatch' });
  });

  it('loadConfig boots with Stripe but without STRIPE_PRICE_SCALE; scale price stays undefined', async () => {
    const { loadConfig } = await import('../src/config.js');
    stripeEnv();
    const cfg = loadConfig();
    expect(cfg.stripe?.prices).toEqual({ starter: 'price_starter', pro: 'price_pro', business: 'price_business' });
    expect(cfg.stripe?.prices.scale).toBeUndefined();
  });
  it('loadConfig still throws when STRIPE_PRICE_PRO is missing', async () => {
    const { loadConfig } = await import('../src/config.js');
    stripeEnv();
    delete process.env.STRIPE_PRICE_PRO;
    expect(() => loadConfig()).toThrow(/STRIPE_PRICE_PRO/);
  });
});

describe('recording retention per plan', () => {
  const made = new Date('2027-02-15T09:30:00Z');
  it('starter 30 days, pro 1 year, business, scale and manual tenants no expiry', () => {
    expect(RECORDING_RETENTION_DAYS).toEqual({ starter: 30, pro: 365, business: null, scale: null });
    expect(recordingExpiresAt('starter', made)?.toISOString()).toBe('2027-03-17T09:30:00.000Z');
    expect(recordingExpiresAt('pro', made)?.toISOString()).toBe('2028-02-15T09:30:00.000Z');
    expect(recordingExpiresAt('business', made)).toBeNull();
    expect(recordingExpiresAt('scale', made)).toBeNull();
    expect(recordingExpiresAt(null, made)).toBeNull();
    expect(recordingExpiresAt(undefined, made)).toBeNull();
  });
  it('counts exact days over a leap day and gives a 7-day notice', () => {
    expect(recordingExpiresAt('pro', new Date('2028-01-01T00:00:00Z'))?.toISOString()).toBe('2028-12-31T00:00:00.000Z');
    expect(RECORDING_NOTICE_DAYS).toBe(7);
  });
});
