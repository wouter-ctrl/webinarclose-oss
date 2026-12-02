import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp, type Config } from '../src/app.js';
import type { Sql } from '../src/db.js';
import { createTenant, hashKey } from '../src/keys.js';
import { REFUND_WINDOW_MS } from '../src/plans.js';
import { signStripePayload, stripeClient } from '../src/stripe.js';
import { startDb } from './helpers/pglite.js';
import { documentedRoutes, servedRoutes } from './helpers/openapi.js';

const WHSEC = 'whsec_test_local';
const cfg: Config = {
  livekitUrl: 'ws://127.0.0.1:1', livekitApiKey: 'devkey', livekitApiSecret: 'x'.repeat(32),
  stripe: {
    secretKey: 'sk_test_local', webhookSecret: WHSEC, publicUrl: 'https://wc.example',
    prices: { starter: 'price_starter', pro: 'price_pro', business: 'price_business', scale: 'price_scale' },
  },
};

// Fake Stripe at the HTTP level, so the real stripeClient (paths, form bodies, guards) is exercised.
type Call = { method: string; url: URL; body: URLSearchParams; idem: string | null; auth: string | null };
let calls: Call[] = [];
let charges: unknown[] = [];
let linePrices: string[] = ['price_pro'];
let lineItemsFail = false;
const fakeFetch: typeof fetch = async (input, init) => {
  const url = new URL(String(input));
  const headers = new Headers(init?.headers);
  calls.push({ method: init?.method ?? 'GET', url, body: new URLSearchParams(String(init?.body ?? '')), idem: headers.get('Idempotency-Key'), auth: headers.get('Authorization') });
  const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'Content-Type': 'application/json' } });
  const route = `${init?.method ?? 'GET'} ${url.pathname}`;
  if (route === 'POST /v1/checkout/sessions') return json({ id: 'cs_test_new', url: 'https://checkout.stripe.com/c/pay/cs_test_new' });
  if (route === 'GET /v1/charges') return json({ data: charges });
  if (/^GET \/v1\/checkout\/sessions\/cs_\w+\/line_items$/.test(route)) {
    return lineItemsFail ? json({ error: { message: 'boom' } }, 500) : json({ data: linePrices.map((id) => ({ price: { id } })) });
  }
  if (route === 'POST /v1/billing_portal/sessions') return json({ id: 'bps_1', url: 'https://billing.stripe.com/p/session/test_1' });
  if (route === 'POST /v1/refunds') return json({ id: 're_1', status: 'succeeded', amount: 0 });
  if (route.startsWith('DELETE /v1/subscriptions/')) return json({ id: url.pathname.split('/').pop(), status: 'canceled' });
  return json({ error: { code: 'resource_missing', message: 'no such route' } }, 404);
};

let clock = new Date('2026-12-01T10:00:00Z');
let db: Awaited<ReturnType<typeof startDb>>;
let sql: Sql;
let app: ReturnType<typeof createApp>;

beforeAll(async () => {
  db = await startDb();
  sql = db.sql;
});
afterAll(async () => db.stop());
beforeEach(async () => {
  // A new app per test: the checkout limiter (10 per address per 10 min, JSON and form together) starts empty.
  app = createApp(sql, cfg, { stripe: stripeClient(cfg.stripe!, fakeFetch), now: () => clock, rooms: { deleteRoom: async () => {} } });
  await sql`truncate tenants, events cascade`;
  calls = [];
  linePrices = ['price_pro'];
  lineItemsFail = false;
  charges = [{ id: 'ch_1', amount: 1905, currency: 'eur', paid: true, refunded: false, status: 'succeeded' }];
  clock = new Date('2026-12-01T10:00:00Z');
});

let seq = 0;
const sessionEvent = (patch: Record<string, unknown> = {}, sessionId = 'cs_test_a1b2c3d4e5f6g7') => ({
  id: `evt_test_${seq++}`, type: 'checkout.session.completed', created: Math.floor(clock.getTime() / 1000),
  data: { object: {
    id: sessionId, object: 'checkout.session', mode: 'subscription', payment_status: 'paid', currency: 'eur',
    amount_subtotal: 1500, amount_total: 1905, customer: 'cus_A1', subscription: 'sub_A1', metadata: { plan: 'pro' },
    customer_details: { email: 'buyer@example.com', name: 'Buyer BV' }, ...patch,
  } },
});
const webhook = (event: unknown, sign: (body: string) => string | undefined = (b) => signStripePayload(b, WHSEC, Math.floor(clock.getTime() / 1000))) => {
  const body = JSON.stringify(event);
  const sig = sign(body);
  return app.request('/stripe/webhook', { method: 'POST', body, headers: sig ? { 'Stripe-Signature': sig } : {} });
};
const call = (method: string, path: string, key?: string, body?: unknown) =>
  app.request(path, {
    method, headers: { ...(key ? { Authorization: `Bearer ${key}` } : {}), 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
// The JSON contract of the claim route (API clients). Browsers get the HTML page: see test/host-app.test.ts.
const claim = (sessionId = 'cs_test_a1b2c3d4e5f6g7') => app.request(`/billing/claim?session_id=${sessionId}`, { headers: { Accept: 'application/json' } });
const provision = async () => {
  expect((await webhook(sessionEvent())).status).toBe(200);
  const res = await claim();
  expect(res.status).toBe(200);
  return ((await res.json()) as { api_key: string; tenant_id: string });
};
const tenantCount = async () => ((await sql`select count(*)::int as n from tenants`)[0] as { n: number }).n;

describe('checkout', () => {
  it('creates a Stripe checkout session for the plan price with plan metadata', async () => {
    const res = await call('POST', '/billing/checkout', undefined, { plan: 'business', email: 'a@b.io' });
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ checkout_url: 'https://checkout.stripe.com/c/pay/cs_test_new' });
    const [c] = calls;
    expect(c!.url.href).toBe('https://api.stripe.com/v1/checkout/sessions');
    expect(c!.auth).toBe('Bearer sk_test_local');
    expect(Object.fromEntries(c!.body)).toMatchObject({
      mode: 'subscription', 'line_items[0][price]': 'price_business', 'line_items[0][quantity]': '1',
      'metadata[plan]': 'business', customer_email: 'a@b.io',
      success_url: 'https://wc.example/billing/claim?session_id={CHECKOUT_SESSION_ID}',
    });
  });
  it('adds Stripe Tax, VAT id and address collection only when automaticTax is on', async () => {
    const s = stripeClient({ ...cfg.stripe!, automaticTax: true }, fakeFetch);
    await s.createCheckoutSession('starter', 'a@b.io');
    expect(Object.fromEntries(calls.at(-1)!.body)).toMatchObject({
      'automatic_tax[enabled]': 'true', 'tax_id_collection[enabled]': 'true', billing_address_collection: 'required',
    });
    await stripeClient(cfg.stripe!, fakeFetch).createCheckoutSession('starter');
    expect(Object.keys(Object.fromEntries(calls.at(-1)!.body))).not.toContain('automatic_tax[enabled]');
  });
  it('rejects an unknown plan without calling Stripe', async () => {
    expect((await call('POST', '/billing/checkout', undefined, { plan: 'free' })).status).toBe(400);
    expect(calls).toHaveLength(0);
  });
  const form = (body: string) =>
    app.request('/billing/checkout', { method: 'POST', body, headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
  const expectHtmlError = async (res: Response, status: number) => {
    expect(res.status).toBe(status);
    expect(res.headers.get('Content-Type')).toMatch(/^text\/html/);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    const page = await res.text();
    expect(page).not.toContain('href="http'); // no link to a marketing site: self-hosted installs have none
    expect(page).toContain('lang="nl"'); // en + nl on one page: the form sends no language
    expect(page).not.toMatch(/<script/i);
    return page;
  };
  it('HTML form post with only plan -> 303 redirect to Stripe Checkout, no email sent to Stripe', async () => {
    const res = await form('plan=starter');
    expect(res.status).toBe(303);
    expect(res.headers.get('Location')).toBe('https://checkout.stripe.com/c/pay/cs_test_new');
    const body = Object.fromEntries(calls[0]!.body);
    expect(body).toMatchObject({ 'line_items[0][price]': 'price_starter', 'metadata[plan]': 'starter' });
    expect(body).not.toHaveProperty('customer_email');
  });
  it('form with a duplicate plan -> 400 HTML page, no Stripe call', async () => {
    await expectHtmlError(await form('plan=starter&plan=business'), 400);
    expect(calls).toHaveLength(0);
  });
  it('form with an email field (even empty) -> 400 HTML page: the form path takes only plan', async () => {
    await expectHtmlError(await form('plan=pro&email=a%40b.io'), 400);
    await expectHtmlError(await form('plan=pro&email='), 400);
    expect(calls).toHaveLength(0);
  });
  it('form with an unknown field, an invalid plan or no body -> 400 HTML page, no Stripe call', async () => {
    await expectHtmlError(await form('plan=starter&coupon=FREE'), 400);
    await expectHtmlError(await form('plan=free'), 400);
    await expectHtmlError(await form(''), 400);
    await expectHtmlError(await form('plan=%3Cscript%3E'), 400);
    expect(calls).toHaveLength(0);
  });
  it('form when Stripe fails -> 500 HTML page (en + nl), not JSON', async () => {
    const failing = createApp(sql, cfg, {
      stripe: stripeClient(cfg.stripe!, async () => new Response('{"error":{"code":"rate_limit","message":"slow down"}}', { status: 429 })),
      rooms: { deleteRoom: async () => {} },
    });
    const page = await expectHtmlError(await failing.request('/billing/checkout', {
      method: 'POST', body: 'plan=pro', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    }), 500);
    expect(page).toContain('Nothing was charged');
    expect(page).toContain('Er is niets afgeschreven');
    expect(page).not.toContain('slow down'); // Stripe's message is not shown to the buyer
  });
  it('form on an install without Stripe -> 503 HTML page', async () => {
    const bare = createApp(sql, { ...cfg, stripe: undefined }, { rooms: { deleteRoom: async () => {} } });
    await expectHtmlError(await bare.request('/billing/checkout', {
      method: 'POST', body: 'plan=pro', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    }), 503);
  });
  it('multipart is not a form path: it takes the JSON path and gets a 400 JSON error, no Stripe call', async () => {
    const fd = new FormData();
    fd.set('plan', 'pro');
    const res = await app.request('/billing/checkout', { method: 'POST', body: fd });
    expect(res.status).toBe(400);
    expect(res.headers.get('Content-Type')).toMatch(/^application\/json/);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('invalid_request');
    expect(calls).toHaveLength(0);
  });
  it('a body over 64 KB -> 413, no Stripe call', async () => {
    const big = `plan=pro&x=${'a'.repeat(70 * 1024)}`;
    const res = await app.request('/billing/checkout', {
      method: 'POST', body: big, headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': String(big.length) },
    });
    expect(res.status).toBe(413);
    const json = await app.request('/billing/checkout', { method: 'POST', body: JSON.stringify({ plan: 'pro', pad: 'a'.repeat(70 * 1024) }), headers: { 'Content-Type': 'application/json' } });
    expect(json.status).toBe(413);
    expect(calls).toHaveLength(0);
  });
  it('JSON still answers 201 with checkout_url (no redirect)', async () => {
    const res = await call('POST', '/billing/checkout', undefined, { plan: 'starter' });
    expect(res.status).toBe(201);
    expect(res.headers.get('Location')).toBeNull();
    expect(await res.json()).toEqual({ checkout_url: 'https://checkout.stripe.com/c/pay/cs_test_new' });
  });
  it('scale checkout (JSON) -> 201, Stripe gets the scale price and plan metadata', async () => {
    const res = await call('POST', '/billing/checkout', undefined, { plan: 'scale' });
    expect(res.status).toBe(201);
    expect(calls).toHaveLength(1);
    expect(Object.fromEntries(calls[0]!.body)).toMatchObject({ 'line_items[0][price]': 'price_scale', 'metadata[plan]': 'scale' });
  });
  it('scale checkout (form post) -> 303 redirect to Stripe Checkout', async () => {
    const res = await form('plan=scale');
    expect(res.status).toBe(303);
    expect(res.headers.get('Location')).toBe('https://checkout.stripe.com/c/pay/cs_test_new');
    expect(Object.fromEntries(calls[0]!.body)).toMatchObject({ 'line_items[0][price]': 'price_scale', 'metadata[plan]': 'scale' });
  });
  describe('without a scale price configured', () => {
    const { scale: _unset, ...noScalePrices } = cfg.stripe!.prices;
    const noScaleCfg: Config = { ...cfg, stripe: { ...cfg.stripe!, prices: noScalePrices } };
    const noScaleApp = () => createApp(sql, noScaleCfg, { stripe: stripeClient(noScaleCfg.stripe!, fakeFetch), rooms: { deleteRoom: async () => {} } });
    it('JSON scale checkout -> 503 plan_unavailable, Stripe is never called', async () => {
      const res = await noScaleApp().request('/billing/checkout', { method: 'POST', body: '{"plan":"scale"}', headers: { 'Content-Type': 'application/json' } });
      expect(res.status).toBe(503);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe('plan_unavailable');
      expect(calls).toHaveLength(0);
    });
    it('form scale checkout -> 503 HTML page in en and nl, Stripe is never called', async () => {
      const page = await expectHtmlError(await noScaleApp().request('/billing/checkout', {
        method: 'POST', body: 'plan=scale', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      }), 503);
      expect(page).toContain('This plan is not available yet. Choose another plan on the pricing page or contact us.');
      expect(page).toContain('Dit abonnement is nog niet beschikbaar. Kies een ander abonnement op de prijzenpagina of neem contact met ons op.');
      expect(calls).toHaveLength(0);
    });
    it('after a refused scale checkout, starter on the same app still answers 201', async () => {
      const a = noScaleApp();
      expect((await a.request('/billing/checkout', { method: 'POST', body: '{"plan":"scale"}', headers: { 'Content-Type': 'application/json' } })).status).toBe(503);
      const res = await a.request('/billing/checkout', { method: 'POST', body: '{"plan":"starter"}', headers: { 'Content-Type': 'application/json' } });
      expect(res.status).toBe(201);
      expect(Object.fromEntries(calls[0]!.body)).toMatchObject({ 'line_items[0][price]': 'price_starter', 'metadata[plan]': 'starter' });
    });
  });
  it('answers 503 on an install without Stripe', async () => {
    const bare = createApp(sql, { ...cfg, stripe: undefined }, { rooms: { deleteRoom: async () => {} } });
    expect((await bare.request('/billing/checkout', { method: 'POST', body: '{"plan":"pro"}' })).status).toBe(503);
    expect((await bare.request('/stripe/webhook', { method: 'POST', body: '{}' })).status).toBe(503);
  });
});

describe('Stripe webhook provisioning', () => {
  it('rejects unsigned, wrongly signed and stale events', async () => {
    const ev = sessionEvent();
    expect((await webhook(ev, () => undefined)).status).toBe(401);
    expect((await webhook(ev, (b) => signStripePayload(b, 'whsec_wrong'))).status).toBe(401);
    expect((await webhook(ev, (b) => signStripePayload(b, WHSEC, Math.floor(clock.getTime() / 1000) - 3600))).status).toBe(401);
    expect(await tenantCount()).toBe(0);
  });

  it('paid checkout -> tenant on the plan + live API key, claimable exactly once, works on /v1', async () => {
    const res = await webhook(sessionEvent());
    expect(await res.json()).toMatchObject({ ok: true, provisioned: true });
    const [t] = await sql`select * from tenants`;
    expect(t).toMatchObject({
      name: 'Buyer BV', plan: 'pro', billing_status: 'active', billing_email: 'buyer@example.com',
      stripe_customer_id: 'cus_A1', stripe_subscription_id: 'sub_A1', paid_at: clock,
    });
    // The session id itself is never stored, only a hash.
    expect(JSON.stringify(await sql`select * from tenants`)).not.toContain('cs_test_a1b2c3d4e5f6g7');

    const first = await claim();
    expect(first.status).toBe(200);
    expect(first.headers.get('Cache-Control')).toBe('no-store');
    const { api_key, tenant_id, plan } = (await first.json()) as { api_key: string; tenant_id: string; plan: string };
    expect([tenant_id, plan]).toEqual([t!.id, 'pro']);
    expect(api_key).toMatch(/^wc_test_/); // sk_test_ Stripe key: a sandbox purchase never gets a live key
    const keys = await sql`select * from api_keys where tenant_id = ${t!.id}`;
    expect(keys.map((k) => k.key_hash)).toEqual([hashKey(api_key)]);
    expect(JSON.stringify(await sql`select * from key_claims`)).not.toContain(api_key);

    expect((await claim()).status).toBe(410);
    expect((await claim('cs_test_someoneelse123')).status).toBe(404);
    expect((await call('POST', '/v1/webinars', api_key, {
      title: 'Launch', starts_at: '2026-12-10T15:00:00Z', duration_min: 30, max_viewers: 50,
    })).status).toBe(201);
    expect(await (await call('GET', '/v1/billing', api_key)).json()).toEqual({
      plan: 'pro', billing_status: 'active', paid_at: clock.toISOString(), refunded_at: null,
      refundable_until: new Date(clock.getTime() + REFUND_WINDOW_MS).toISOString(), refund: 'eligible', agent_plan: 'none', agent_addon_available: false,
    });
  });

  it('is idempotent on event retries and on a second event for the same subscription', async () => {
    const ev = sessionEvent();
    await webhook(ev);
    expect(await (await webhook(ev)).json()).toEqual({ ok: true, duplicate: true });
    expect(await (await webhook(sessionEvent())).json()).toMatchObject({ provisioned: false });
    expect(await tenantCount()).toBe(1);
    expect(((await sql`select count(*)::int as n from api_keys`)[0] as { n: number }).n).toBe(1);
  });

  it.each([
    [{ payment_status: 'unpaid' }, 'not_paid'],
    [{ metadata: { plan: 'enterprise' } }, 'unknown_plan'],
  ])('does not provision %o (%s)', async (patch, reason) => {
    expect(await (await webhook(sessionEvent(patch))).json()).toEqual({ ok: true, ignored: true, reason });
    expect(await tenantCount()).toBe(0);
  });

  it('claim link expires after 7 days', async () => {
    await webhook(sessionEvent());
    clock = new Date(clock.getTime() + 8 * 24 * 3600 * 1000);
    const res = await claim();
    expect(res.status).toBe(410);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('claim_expired');
  });

  it('subscription deleted -> canceled; the key stays read-only so the tenant can export', async () => {
    const { api_key } = await provision();
    await webhook({ id: `evt_test_${seq++}`, type: 'customer.subscription.deleted', created: 0, data: { object: { id: 'sub_A1' } } });
    expect((await call('GET', '/v1/webinars', api_key)).status).toBe(200);
    expect((await call('POST', '/v1/webinars', api_key, { title: 'X', starts_at: '2026-12-20T15:00:00Z', duration_min: 30, max_viewers: 10 })).status).toBe(402);
    expect((await sql`select billing_status from tenants`)[0]).toEqual({ billing_status: 'canceled' });
  });
});

describe('14-day money back', () => {
  it('within 14 days: refunds the charge, cancels the subscription, revokes the key', async () => {
    const { api_key } = await provision();
    calls = []; // provisioning read the checkout line items
    clock = new Date(clock.getTime() + REFUND_WINDOW_MS); // last moment that still counts
    const res = await call('POST', '/v1/billing/refund', api_key);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'refunded', refunded_cents: 1905, currency: 'eur', api_keys: 'revoked' });
    expect(calls.map((c) => `${c.method} ${c.url.pathname}`)).toEqual(['GET /v1/charges', 'POST /v1/refunds', 'DELETE /v1/subscriptions/sub_A1']);
    expect(calls[0]!.url.searchParams.get('customer')).toBe('cus_A1');
    expect(Object.fromEntries(calls[1]!.body)).toEqual({ charge: 'ch_1', reason: 'requested_by_customer' });
    expect(calls[1]!.idem).toBe('wc-refund-ch_1');
    expect((await sql`select billing_status, refunded_at from tenants`)[0]).toEqual({ billing_status: 'refunded', refunded_at: clock });
    expect((await call('GET', '/v1/webinars', api_key)).status).toBe(401);
    expect((await call('POST', '/v1/billing/refund', api_key)).status).toBe(401);
  });

  it('after 14 days: refused, Stripe is not called', async () => {
    const { api_key } = await provision();
    clock = new Date(clock.getTime() + REFUND_WINDOW_MS + 1);
    calls = [];
    const res = await call('POST', '/v1/billing/refund', api_key);
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('window_expired');
    expect(calls).toHaveLength(0);
    expect((await call('GET', '/v1/webinars', api_key)).status).toBe(200);
  });

  it('guard: a charge larger than the plan can explain is not refunded', async () => {
    const { api_key } = await provision();
    charges = [{ id: 'ch_big', amount: 59000, currency: 'eur', paid: true, refunded: false, status: 'succeeded' }];
    calls = [];
    const res = await call('POST', '/v1/billing/refund', api_key);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: { code: 'refund_needs_review', details: { reason: 'charge_out_of_bounds' } } });
    expect(calls.map((c) => c.method)).toEqual(['GET']);
    expect((await sql`select billing_status from tenants`)[0]).toEqual({ billing_status: 'active' });
  });

  it('manual (non-Stripe) tenants cannot refund', async () => {
    const { apiKey } = await createTenant(sql, 'Manual', 'test');
    const res = await call('POST', '/v1/billing/refund', apiKey);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('not_stripe_tenant');
    expect(calls).toHaveLength(0);
  });

  it('stripe client refuses ids that are not Stripe ids (no path injection)', async () => {
    const s = stripeClient(cfg.stripe!, fakeFetch);
    await expect(s.refundCharge('ch_1/../../v1/payouts')).rejects.toThrow(/not a Stripe ch id/);
    await expect(s.cancelSubscription('cus_1')).rejects.toThrow(/not a Stripe sub id/);
    expect(calls).toHaveLength(0);
  });
});

describe('coupons and price check', () => {
  it('checkout allows promotion codes', async () => {
    await call('POST', '/billing/checkout', undefined, { plan: 'pro' });
    expect(calls[0]!.body.get('allow_promotion_codes')).toBe('true');
    expect(calls[0]!.body.get('payment_method_collection')).toBe('always'); // a 100% code still needs a card
  });
  it('the site form path allows promotion codes too', async () => {
    const res = await app.request('/billing/checkout', { method: 'POST', body: 'plan=starter', headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
    expect(res.status).toBe(303);
    expect(calls[0]!.body.get('allow_promotion_codes')).toBe('true');
    expect(calls[0]!.body.get('payment_method_collection')).toBe('always');
  });
  it('partial discount: provisions on the price id, whatever the amount', async () => {
    const res = await webhook(sessionEvent({ amount_subtotal: 1500, amount_total: 750, total_details: { amount_discount: 750 } }));
    expect(await res.json()).toMatchObject({ provisioned: true });
    expect(calls.map((c) => `${c.method} ${c.url.pathname}`)).toEqual(['GET /v1/checkout/sessions/cs_test_a1b2c3d4e5f6g7/line_items']);
  });
  it('100% discount (no_payment_required, total 0): provisions', async () => {
    const res = await webhook(sessionEvent({ payment_status: 'no_payment_required', amount_total: 0 }));
    expect(await res.json()).toMatchObject({ provisioned: true });
    expect((await sql`select plan from tenants`)[0]).toEqual({ plan: 'pro' });
  });
  it('a price that is not the plan price is refused', async () => {
    linePrices = ['price_starter'];
    expect(await (await webhook(sessionEvent())).json()).toEqual({ ok: true, ignored: true, reason: 'price_mismatch' });
    expect(await tenantCount()).toBe(0);
  });
  it('Stripe down while reading line items: 502 so Stripe retries, and the retry provisions', async () => {
    const ev = sessionEvent();
    lineItemsFail = true;
    expect((await webhook(ev)).status).toBe(502);
    expect(await tenantCount()).toBe(0);
    lineItemsFail = false;
    expect(await (await webhook(ev)).json()).toMatchObject({ provisioned: true });
  });
  it('a sk_live_ Stripe key mints wc_live_ keys', async () => {
    const liveCfg = { ...cfg.stripe!, secretKey: 'sk_live_local' };
    const live = createApp(sql, { ...cfg, stripe: liveCfg }, { stripe: stripeClient(liveCfg, fakeFetch), now: () => clock, rooms: { deleteRoom: async () => {} } });
    const body = JSON.stringify(sessionEvent());
    await live.request('/stripe/webhook', { method: 'POST', body, headers: { 'Stripe-Signature': signStripePayload(body, WHSEC, Math.floor(clock.getTime() / 1000)) } });
    const res = await live.request('/billing/claim?session_id=cs_test_a1b2c3d4e5f6g7');
    expect(((await res.json()) as { api_key: string }).api_key).toMatch(/^wc_live_/);
    expect((await sql`select mode from api_keys`)[0]).toEqual({ mode: 'live' });
  });
});

describe('checkout rate limit', () => {
  it('10 checkouts per address per 10 minutes, then 429 without calling Stripe; other addresses unaffected', async () => {
    const a = createApp(sql, { ...cfg, trustProxy: true }, { stripe: stripeClient(cfg.stripe!, fakeFetch), rooms: { deleteRoom: async () => {} } });
    const go = (ip: string) => a.request('/billing/checkout', { method: 'POST', body: '{"plan":"pro"}', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': ip } });
    for (let i = 0; i < 10; i++) expect((await go('10.1.1.1')).status).toBe(201);
    const res = await go('10.1.1.1');
    expect(res.status).toBe(429);
    expect(res.headers.get('Retry-After')).toBe('600');
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('rate_limited');
    expect(calls).toHaveLength(10);
    expect((await go('10.1.1.2')).status).toBe(201);
  });
  const limited = () => createApp(sql, { ...cfg, trustProxy: true }, { stripe: stripeClient(cfg.stripe!, fakeFetch), rooms: { deleteRoom: async () => {} } });
  const formPost = (a: ReturnType<typeof createApp>, ip: string) => a.request('/billing/checkout', { method: 'POST', body: 'plan=pro', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Forwarded-For': ip } });
  const jsonPost = (a: ReturnType<typeof createApp>, ip: string) => a.request('/billing/checkout', { method: 'POST', body: '{"plan":"pro"}', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': ip } });
  it('form posts are limited too: the 11th gets the 429 HTML page (en + nl) with Retry-After, Stripe not called', async () => {
    const a = limited();
    for (let i = 0; i < 10; i++) expect((await formPost(a, '10.2.2.2')).status).toBe(303);
    const res = await formPost(a, '10.2.2.2');
    expect(res.status).toBe(429);
    expect(res.headers.get('Retry-After')).toBe('600');
    expect(res.headers.get('Content-Type')).toMatch(/^text\/html/);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    const page = await res.text();
    expect(page).toContain('Too many checkout attempts from this address');
    expect(page).toContain('Te veel checkout-pogingen vanaf dit adres');
    expect(page).not.toMatch(/<script/i);
    expect(calls).toHaveLength(10);
    expect((await formPost(a, '10.2.2.3')).status).toBe(303); // another address is not affected
  });
  it('JSON and form posts share one limiter per address', async () => {
    const a = limited();
    for (let i = 0; i < 5; i++) expect((await formPost(a, '10.3.3.3')).status).toBe(303);
    for (let i = 0; i < 5; i++) expect((await jsonPost(a, '10.3.3.3')).status).toBe(201);
    const json = await jsonPost(a, '10.3.3.3');
    expect(json.status).toBe(429);
    expect(json.headers.get('Retry-After')).toBe('600');
    expect(((await json.json()) as { error: { code: string } }).error.code).toBe('rate_limited');
    const form = await formPost(a, '10.3.3.3');
    expect(form.status).toBe(429);
    expect(form.headers.get('Content-Type')).toMatch(/^text\/html/);
    expect(calls).toHaveLength(10);
    expect((await jsonPost(a, '10.3.3.4')).status).toBe(201);
    expect((await formPost(a, '10.3.3.4')).status).toBe(303);
  });
});

describe('Stripe lifecycle', () => {
  const ev = (type: string, object: Record<string, unknown>, createdOffsetS = 60) =>
    ({ id: `evt_test_${seq++}`, type, created: Math.floor(clock.getTime() / 1000) + createdOffsetS, data: { object } });
  const sub = (status: string, price = 'price_pro') => ({ id: 'sub_A1', object: 'subscription', status, items: { data: [{ price: { id: price } }] } });
  const tenant = async () => (await sql<{ billing_status: string; plan: string; past_due_since: Date | null }[]>`select billing_status, plan, past_due_since from tenants`)[0]!;

  it('subscription.updated: status and plan change (price lookup)', async () => {
    await provision();
    expect(await (await webhook(ev('customer.subscription.updated', sub('active', 'price_business')))).json())
      .toMatchObject({ updated: true, billing_status: 'active', plan: 'business' });
    expect(await tenant()).toMatchObject({ billing_status: 'active', plan: 'business', past_due_since: null });
    await webhook(ev('customer.subscription.updated', sub('past_due', 'price_business'), 120));
    expect(await tenant()).toMatchObject({ billing_status: 'past_due', past_due_since: new Date((Math.floor(clock.getTime() / 1000) + 120) * 1000) });
    await webhook(ev('customer.subscription.updated', sub('unpaid', 'price_business'), 180));
    expect((await tenant()).billing_status).toBe('unpaid');
  });

  it('invoice.payment_failed -> past_due (grace starts at the first failure), invoice.paid -> active', async () => {
    await provision();
    const first = ev('invoice.payment_failed', { id: 'in_1', subscription: 'sub_A1' }, 60);
    await webhook(first);
    const since = (await tenant()).past_due_since;
    expect((await tenant()).billing_status).toBe('past_due');
    // A second failure keeps the original grace start; the newer API shape (parent.subscription_details) works too.
    await webhook(ev('invoice.payment_failed', { id: 'in_1', parent: { subscription_details: { subscription: 'sub_A1' } } }, 3600));
    expect((await tenant()).past_due_since).toEqual(since);
    expect(await (await webhook(ev('invoice.paid', { id: 'in_1', subscription: 'sub_A1' }, 7200))).json()).toMatchObject({ updated: true, billing_status: 'active' });
    expect(await tenant()).toMatchObject({ billing_status: 'active', past_due_since: null });
  });

  it('idempotent: a retried event changes nothing, an older event that arrives late is ignored', async () => {
    await provision();
    const failed = ev('invoice.payment_failed', { id: 'in_1', subscription: 'sub_A1' }, 60);
    await webhook(failed);
    await webhook(ev('invoice.paid', { id: 'in_1', subscription: 'sub_A1' }, 120));
    expect(await (await webhook(failed)).json()).toEqual({ ok: true, duplicate: true });
    // Same failure under a new event id but older than the paid one: out of order, ignored.
    expect(await (await webhook({ ...failed, id: `evt_test_${seq++}` })).json()).toMatchObject({ updated: false });
    expect((await tenant()).billing_status).toBe('active');
  });

  it('an event that changes nothing still moves the clock: an older payment_failed after it is ignored', async () => {
    await provision();
    expect(await (await webhook(ev('invoice.paid', { id: 'in_1', subscription: 'sub_A1' }, 200))).json()).toMatchObject({ updated: false });
    expect(await (await webhook(ev('invoice.payment_failed', { id: 'in_0', subscription: 'sub_A1' }, 100))).json()).toMatchObject({ updated: false });
    expect((await tenant()).billing_status).toBe('active');
  });

  it('an unknown price never keeps a pricier plan: starter, logged; paused counts as unpaid', async () => {
    await provision();
    await webhook(ev('customer.subscription.updated', sub('active', 'price_business'), 60));
    expect(await (await webhook(ev('customer.subscription.updated', sub('active', 'price_yearly_cheap'), 120))).json()).toMatchObject({ updated: true, plan: 'starter' });
    expect((await sql`select count(*)::int as n from events where type = 'billing_unknown_price'`)[0]).toEqual({ n: 1 });
    await webhook(ev('customer.subscription.updated', sub('paused', 'price_pro'), 180));
    expect(await tenant()).toMatchObject({ billing_status: 'unpaid', plan: 'pro' });
  });

  it('checkout.session.completed with the scale price and scale metadata -> tenant on scale', async () => {
    linePrices = ['price_scale'];
    expect(await (await webhook(sessionEvent({ metadata: { plan: 'scale' } }))).json()).toMatchObject({ provisioned: true });
    expect((await sql`select plan from tenants`)[0]).toEqual({ plan: 'scale' });
  });
  it('subscription.updated to the scale price -> plan scale', async () => {
    await provision();
    expect(await (await webhook(ev('customer.subscription.updated', sub('active', 'price_scale')))).json()).toMatchObject({ updated: true, plan: 'scale' });
    expect((await tenant()).plan).toBe('scale');
  });
  it('without a scale price, an item without a price id maps to starter and is logged, never to scale', async () => {
    const { scale: _unset, ...noScalePrices } = cfg.stripe!.prices;
    const noScaleCfg: Config = { ...cfg, stripe: { ...cfg.stripe!, prices: noScalePrices } };
    app = createApp(sql, noScaleCfg, { stripe: stripeClient(noScaleCfg.stripe!, fakeFetch), now: () => clock, rooms: { deleteRoom: async () => {} } });
    await provision();
    const noPrice = { id: 'sub_A1', object: 'subscription', status: 'active', items: { data: [{}] } };
    expect(await (await webhook(ev('customer.subscription.updated', noPrice))).json()).toMatchObject({ updated: true, plan: 'starter' });
    expect((await tenant()).plan).toBe('starter');
    expect((await sql`select count(*)::int as n from events where type = 'billing_unknown_price'`)[0]).toEqual({ n: 1 });
  });

  it('never revives a refunded or canceled tenant', async () => {
    await provision();
    await webhook({ id: `evt_test_${seq++}`, type: 'customer.subscription.deleted', created: Math.floor(clock.getTime() / 1000), data: { object: { id: 'sub_A1' } } });
    expect(await (await webhook(ev('invoice.paid', { id: 'in_2', subscription: 'sub_A1' }))).json()).toMatchObject({ updated: false });
    expect(await (await webhook(ev('customer.subscription.updated', sub('active')))).json()).toMatchObject({ updated: false });
    expect((await tenant()).billing_status).toBe('canceled');
  });

  it('billing gate on /v1: past_due keeps working 7 days, then writes are 402 while reads and the portal still work', async () => {
    const { api_key } = await provision();
    await webhook(ev('invoice.payment_failed', { id: 'in_1', subscription: 'sub_A1' }, 0));
    const create = () => call('POST', '/v1/webinars', api_key, { title: 'X', starts_at: '2026-12-20T15:00:00Z', duration_min: 30, max_viewers: 10 });
    clock = new Date(clock.getTime() + 6 * 24 * 3600 * 1000);
    expect((await create()).status).toBe(201);
    clock = new Date(clock.getTime() + 2 * 24 * 3600 * 1000); // 8 days after the failure
    const res = await create();
    expect(res.status).toBe(402);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('billing_inactive');
    const list = await call('GET', '/v1/webinars', api_key);
    expect(list.status).toBe(200);
    expect(((await list.json()) as { data: unknown[] }).data).toHaveLength(1);
    expect((await call('POST', '/v1/billing/portal', api_key)).status).toBe(201);
  });
});

describe('billing portal', () => {
  it('returns a Stripe Billing Portal URL for the tenant customer', async () => {
    const { api_key } = await provision();
    calls = [];
    const res = await call('POST', '/v1/billing/portal', api_key);
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ portal_url: 'https://billing.stripe.com/p/session/test_1' });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url.href).toBe('https://api.stripe.com/v1/billing_portal/sessions');
    expect(Object.fromEntries(calls[0]!.body)).toEqual({ customer: 'cus_A1', return_url: 'https://wc.example/app/settings/billing' });
  });
  it('manual tenants: 409 not_stripe_tenant, no Stripe call', async () => {
    const { apiKey } = await createTenant(sql, 'Manual', 'test');
    const res = await call('POST', '/v1/billing/portal', apiKey);
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('not_stripe_tenant');
    expect(calls).toHaveLength(0);
  });
  it('needs an API key', async () => expect((await call('POST', '/v1/billing/portal')).status).toBe(401));
});

describe('openapi.yaml', () => {
  it('documents exactly the routes the app serves, billing included', async () => {
    expect((await documentedRoutes()).sort()).toEqual(servedRoutes(app.routes).sort());
  });
});
