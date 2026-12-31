import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp, type Config } from '../src/app.js';
import { checkRecovery } from '../src/billing.js';
import type { Sql } from '../src/db.js';
import { tick, type MailMessage, type SendMail } from '../src/mail.js';
import { CHECKOUT_RECOVERY_EXPIRES_S, signStripePayload, stripeClient, type StripeConfig } from '../src/stripe.js';
import { startDb } from './helpers/pglite.js';

// Abandoned checkout recovery behind WC_CHECKOUT_RECOVERY=on (config.stripe.checkoutRecovery).
const WHSEC = 'whsec_test_local';
const stripeCfg = (checkoutRecovery: boolean): StripeConfig => ({
  secretKey: 'sk_test_local', webhookSecret: WHSEC, publicUrl: 'https://wc.example', checkoutRecovery,
  prices: { starter: 'price_starter', pro: 'price_pro', business: 'price_business', scale: 'price_scale' },
});
const cfgWith = (on: boolean): Config => ({ livekitUrl: 'ws://127.0.0.1:1', livekitApiKey: 'devkey', livekitApiSecret: 'x'.repeat(32), stripe: stripeCfg(on) });

let calls: URLSearchParams[] = [];
const fakeFetch: typeof fetch = async (input, init) => {
  const url = new URL(String(input));
  if ((init?.method ?? 'GET') === 'POST' && url.pathname === '/v1/checkout/sessions') {
    calls.push(new URLSearchParams(String(init?.body ?? '')));
    return new Response(JSON.stringify({ id: 'cs_test_new', url: 'https://checkout.stripe.com/c/pay/cs_test_new' }), { status: 200 });
  }
  return new Response('{}', { status: 404 });
};

const NOW = new Date('2026-12-08T10:00:00Z');
let clock = NOW;
let db: Awaited<ReturnType<typeof startDb>>;
let sql: Sql;
const appFor = (on: boolean) => createApp(sql, cfgWith(on), { stripe: stripeClient(stripeCfg(on), fakeFetch), now: () => clock, rooms: { deleteRoom: async () => {} } });

beforeAll(async () => { db = await startDb(); sql = db.sql; });
afterAll(async () => db.stop());
beforeEach(async () => {
  await sql`truncate tenants, events, mail_outbox, mail_suppressions cascade`;
  calls = [];
  clock = NOW;
});

let seq = 0;
const RECOVERY_URL = 'https://buy.stripe.com/r/test_abc123';
const expired = (patch: Record<string, unknown> = {}) => ({
  id: `evt_exp_${seq++}`, type: 'checkout.session.expired', created: Math.floor(clock.getTime() / 1000),
  data: { object: {
    id: `cs_test_exp${seq}`, object: 'checkout.session', mode: 'subscription', status: 'expired',
    metadata: { plan: 'pro', lang: 'nl', company: 'Coach BV', contact_name: 'Ann' },
    customer_email: 'Ann@Coach.example', customer_details: { email: 'Ann@Coach.example' },
    consent: { promotions: 'opt_in' },
    after_expiration: { recovery: { enabled: true, url: RECOVERY_URL, allow_promotion_codes: true, expires_at: Math.floor(clock.getTime() / 1000) + 30 * 86400 } },
    ...patch,
  } },
});
const hook = (app: ReturnType<typeof createApp>, event: unknown) => {
  const body = JSON.stringify(event);
  return app.request('/stripe/webhook', { method: 'POST', body, headers: { 'Stripe-Signature': signStripePayload(body, WHSEC, Math.floor(clock.getTime() / 1000)) } });
};
const abandoned = async () => (await sql<{ payload: { mailed: boolean; reason: string | null; plan: string } }[]>`
  select payload from events where type = 'checkout_abandoned' order by created_at, id`).map((r) => r.payload);
const outbox = () => sql<{ kind: string; to_email: string; lang: string; secret: string | null; tenant_id: string | null; status: string; send_at: Date }[]>`
  select kind, to_email, lang, secret, tenant_id, status, send_at from mail_outbox where kind = 'checkout_recovery'`;

describe('checkout session params', () => {
  it('flag on: consent box, recovery link with promotion codes, 2 h expiry', async () => {
    const res = await appFor(true).request('/billing/checkout', { method: 'POST', body: '{"plan":"pro","email":"a@b.io"}', headers: { 'Content-Type': 'application/json' } });
    expect(res.status).toBe(201);
    const p = Object.fromEntries(calls[0]!);
    expect(p).toMatchObject({ 'consent_collection[promotions]': 'auto', 'after_expiration[recovery][enabled]': 'true', 'after_expiration[recovery][allow_promotion_codes]': 'true' });
    const exp = Number(p.expires_at) - Math.floor(Date.now() / 1000);
    expect(exp).toBeGreaterThan(CHECKOUT_RECOVERY_EXPIRES_S - 60);
    expect(exp).toBeLessThanOrEqual(CHECKOUT_RECOVERY_EXPIRES_S);
    expect(exp).toBeGreaterThanOrEqual(30 * 60); // Stripe minimum
  });
  it('flag off: the session is exactly as before', async () => {
    await appFor(false).request('/billing/checkout', { method: 'POST', body: '{"plan":"pro"}', headers: { 'Content-Type': 'application/json' } });
    const keys = [...calls[0]!.keys()];
    expect(keys.some((k) => k.startsWith('consent_collection') || k.startsWith('after_expiration') || k === 'expires_at')).toBe(false);
  });
});

describe('checkRecovery (pure)', () => {
  const base = expired().data.object as Parameters<typeof checkRecovery>[0];
  const now = NOW.getTime();
  it('accepts an opted-in session with an email and a live recovery link', () => {
    expect(checkRecovery(base, now)).toEqual({ ok: true, email: 'ann@coach.example', url: RECOVERY_URL, lang: 'nl', plan: 'pro' });
  });
  it.each([
    [{ consent: { promotions: 'opt_out' } }, 'no_consent'],
    [{ consent: null }, 'no_consent'],
    [{ after_expiration: null }, 'no_recovery_url'],
    [{ after_expiration: { recovery: { enabled: true, url: 'http://evil.example/x' } } }, 'no_recovery_url'],
    [{ after_expiration: { recovery: { enabled: true, url: RECOVERY_URL, expires_at: now / 1000 - 1 } } }, 'recovery_expired'],
    [{ customer_email: null, customer_details: null }, 'no_email'],
  ])('skips %j -> %s', (patch, reason) => {
    expect(checkRecovery({ ...base, ...(patch as object) }, now)).toEqual({ ok: false, reason });
  });
});

describe('checkout.session.expired webhook', () => {
  it('flag on + opt-in: queues one tenantless recovery mail 10 min later and logs the abandon without the address', async () => {
    const res = await hook(appFor(true), expired());
    expect(res.status).toBe(200);
    const [m] = await outbox();
    expect(m).toMatchObject({ to_email: 'ann@coach.example', lang: 'nl', secret: RECOVERY_URL, tenant_id: null, status: 'pending' });
    expect(m!.send_at.getTime() - NOW.getTime()).toBe(10 * 60_000);
    const ev = await abandoned();
    expect(ev).toEqual([expect.objectContaining({ mailed: true, reason: null, plan: 'pro' })]);
    expect(JSON.stringify(ev)).not.toContain('coach.example');
  });
  it('never twice to one address within 30 days, again after', async () => {
    const app = appFor(true);
    await hook(app, expired());
    await hook(app, expired());
    clock = new Date(NOW.getTime() + 31 * 86_400_000);
    await hook(app, expired());
    expect((await abandoned()).map((e) => e.reason)).toEqual([null, 'already_mailed', null]);
    expect(await outbox()).toHaveLength(2);
  });
  it('a duplicate delivery of the same event is a no-op', async () => {
    const app = appFor(true);
    const e = expired();
    await hook(app, e);
    await hook(app, e);
    expect(await outbox()).toHaveLength(1);
  });
  it('no mail to an existing customer, a hard bounce, no consent, or with the flag off; all still counted', async () => {
    const last = async () => { const e = await abandoned(); return [e.at(-1)!.mailed, e.at(-1)!.reason]; };
    await sql`insert into tenants (name, billing_email) values ('Existing', 'ann@coach.example')`;
    await hook(appFor(true), expired());
    expect(await last()).toEqual([false, 'customer']);
    await sql`update tenants set billing_email = 'other@example.com'`;
    await sql`insert into mail_suppressions (email, reason) values ('ann@coach.example', 'bounce')`;
    await hook(appFor(true), expired());
    expect(await last()).toEqual([false, 'suppressed']);
    await sql`truncate mail_suppressions`;
    await hook(appFor(true), expired({ consent: { promotions: 'opt_out' } }));
    expect(await last()).toEqual([false, 'no_consent']);
    await hook(appFor(false), expired());
    expect(await last()).toEqual([false, 'recovery_off']);
    expect(await outbox()).toHaveLength(0);
  });
});

describe('outbox delivery', () => {
  it('sends the recovery link in the buyer language, Reply-To support, then forgets the link', async () => {
    await hook(appFor(true), expired());
    const sent: MailMessage[] = [];
    const send: SendMail = Object.assign(async (m: MailMessage) => { sent.push(m); return { id: `re_${sent.length}` }; }, {
      batch: async (ms: MailMessage[]) => ms.map((m) => { sent.push(m); return { id: `re_${sent.length}` }; }),
    });
    const run = (at: Date) => tick(sql, { send, from: 'Webinarclose <noreply@webinarclose.com>', publicUrl: 'https://wc.example', now: () => at });
    await run(new Date(NOW.getTime() + 5 * 60_000));
    expect(sent).toHaveLength(0); // not before the 10 min pause
    await run(new Date(NOW.getTime() + 11 * 60_000));
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ to: 'ann@coach.example', subject: 'Je bestelling bij Webinarclose staat nog open' });
    expect(sent[0]!.html).toContain(RECOVERY_URL);
    expect(sent[0]!.text).toContain('Webinarclose Pro-abonnement');
    const [m] = await outbox();
    expect(m).toMatchObject({ status: 'sent', secret: null });
  });
});
