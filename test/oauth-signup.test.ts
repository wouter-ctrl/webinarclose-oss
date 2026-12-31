import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createHash, randomBytes } from 'node:crypto';
import { createApp, type Config } from '../src/app.js';
import type { Sql } from '../src/db.js';
import { OAUTH_RETURN_COOKIE } from '../src/oauth.js';
import { OAUTH_COPY } from '../src/oauth-copy.js';
import { PLAN_MAX_VIEWERS, PLAN_PRICE_CENTS } from '../src/plans.js';
import { SESSION_COOKIE } from '../src/session.js';
import { signStripePayload, stripeClient } from '../src/stripe.js';
import { startDb } from './helpers/pglite.js';

// WC_OAUTH_SIGNUP=on: someone who finds Webinarclose in an MCP directory and connects from claude.ai/ChatGPT without
// an account gets a signup link on the login-first page, and after Stripe Checkout the claim link sends the new
// account straight back to the consent screen instead of /app. Off by default: the page and claim stay as they were.
// No network: Stripe is a stub, the webhook is signed locally.

const PUB = 'https://wc.example';
const REDIRECT = 'https://claude.ai/api/mcp/auth_callback';
const WHSEC = 'whsec_test_local';
const SESSION_ID = 'cs_test_oauthsignup1234';
const base: Config = {
  livekitUrl: 'ws://127.0.0.1:1', livekitApiKey: 'devkey', livekitApiSecret: 'x'.repeat(32), publicUrl: PUB, remoteMcp: true, trustProxy: true,
  stripe: { secretKey: 'sk_test_local', webhookSecret: WHSEC, publicUrl: PUB, prices: { starter: 'price_starter', pro: 'price_pro', business: 'price_business', scale: 'price_scale' } },
};
let checkoutBody: URLSearchParams | undefined;
const noNetwork: typeof fetch = async (input, init) => {
  const route = `${init?.method ?? 'GET'} ${new URL(String(input)).pathname}`;
  if (route === 'POST /v1/checkout/sessions') {
    checkoutBody = new URLSearchParams(String(init?.body));
    return new Response(JSON.stringify({ id: SESSION_ID, url: 'https://checkout.stripe.com/c/pay/x' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }
  if (/^GET \/v1\/checkout\/sessions\/cs_\w+\/line_items$/.test(route)) return new Response(JSON.stringify({ data: [{ price: { id: 'price_starter' } }] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  throw new Error(`no network in tests: ${route}`);
};

let db: Awaited<ReturnType<typeof startDb>>;
let sql: Sql;
let ipSeq = 0;
beforeAll(async () => { db = await startDb(); sql = db.sql; }, 60_000);
afterAll(async () => db.stop());
beforeEach(async () => { checkoutBody = undefined; await sql`truncate tenants, oauth_clients, events cascade`; });

function setup(oauthSignup: boolean) {
  const cfg = { ...base, oauthSignup };
  const app = createApp(sql, cfg, { stripe: stripeClient(cfg.stripe!, noNetwork), rooms: { deleteRoom: async () => {} } });
  const ip = `10.77.0.${++ipSeq}`;
  const jar = new Map<string, string>();
  const get = async (path: string) => {
    const res = await app.request(path, { headers: { 'X-Forwarded-For': ip, Accept: 'text/html', ...(jar.size ? { Cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; ') } : {}) } });
    for (const c of res.headers.getSetCookie()) {
      const [pair, ...attrs] = c.split(';');
      const [name, ...v] = pair!.split('=');
      if (attrs.some((a) => /^\s*max-age=0$/i.test(a))) jar.delete(name!.trim()); else jar.set(name!.trim(), v.join('='));
    }
    return res;
  };
  const connect = async (redirect = REDIRECT) => {
    const reg = await app.request('/oauth/register', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': ip }, body: JSON.stringify({ client_name: 'Claude', redirect_uris: [redirect] }) });
    const { client_id } = (await reg.json()) as { client_id: string };
    const challenge = createHash('sha256').update(randomBytes(32).toString('base64url')).digest('base64url');
    const qs = new URLSearchParams({ response_type: 'code', client_id, redirect_uri: redirect, code_challenge: challenge, code_challenge_method: 'S256', state: 'st-1' });
    return { path: `/oauth/authorize?${qs}`, res: await get(`/oauth/authorize?${qs}`) };
  };
  /** Fills in our own signup form, as the browser does after the link on the connect page. */
  const signup = async () => {
    const csrf = /name="_csrf" value="([^"]+)"/.exec(await (await get('/app/signup?plan=starter')).text())![1]!;
    const res = await app.request('/app/signup', {
      method: 'POST', body: new URLSearchParams({ _csrf: csrf, plan: 'starter', name: 'New Buyer', email: 'new@buyer.example', company: 'Buyer BV' }).toString(),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: PUB, 'X-Forwarded-For': ip, Cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; ') },
    });
    expect(res.status).toBe(303);
    return checkoutBody!.get('metadata[source]');
  };
  const paid = async (source?: string) => {
    const now = Math.floor(Date.now() / 1000);
    const body = JSON.stringify({ id: `evt_os_${ipSeq}`, type: 'checkout.session.completed', created: now, data: { object: {
      id: SESSION_ID, object: 'checkout.session', mode: 'subscription', payment_status: 'paid', currency: 'eur', amount_subtotal: 500, amount_total: 605,
      customer: 'cus_OS', subscription: 'sub_OS', metadata: { plan: 'starter', ...(source ? { source } : {}) }, customer_details: { email: 'new@buyer.example', name: 'New Buyer' } } } });
    const res = await app.request('/stripe/webhook', { method: 'POST', body, headers: { 'Stripe-Signature': signStripePayload(body, WHSEC, now) } });
    expect(await res.json()).toMatchObject({ provisioned: true });
  };
  return { app, jar, get, connect, signup, paid };
}

describe('WC_OAUTH_SIGNUP', () => {
  it('on: the login-first page offers signup next to login (EN and NL)', async () => {
    const { res } = await setup(true).connect();
    const page = await res.text();
    expect(page).toContain('href="/app/login"');
    expect(page).toContain('href="/app/signup?plan=starter"');
    expect(page).toContain(OAUTH_COPY.en.signup_cta);
    expect(page).toContain('connect Claude');
    for (const oc of [OAUTH_COPY.en, OAUTH_COPY.nl]) { // the copy names the starter plan's price and size
      expect(oc.signup_cta).toContain(`EUR ${PLAN_PRICE_CENTS.starter / 100} `);
      expect(oc.signup_hint).toContain(`${PLAN_MAX_VIEWERS.starter} live`);
    }
  });

  it('on: a paid signup from that page lands on the consent screen, logged in, not on /app', async () => {
    const s = setup(true);
    const { path } = await s.connect();
    expect(s.jar.has(OAUTH_RETURN_COOKIE)).toBe(true);
    await s.paid();
    const claim = await s.get(`/billing/claim?session_id=${SESSION_ID}`);
    expect(claim.status).toBe(303);
    expect(claim.headers.get('Location')).toBe(path);
    expect(s.jar.has(SESSION_COOKIE)).toBe(true);
    expect(s.jar.has(OAUTH_RETURN_COOKIE)).toBe(false); // used once
    const consent = await (await s.get(path)).text();
    expect(consent).toContain('Allow access'); // the buyer still decides; nothing is granted by the redirect
    expect((await sql`select count(*)::int as n from oauth_codes`)[0]!.n).toBe(0);
  });

  it('on: the source goes to Stripe and into the provisioned event, by known host only', async () => {
    const s = setup(true);
    await s.connect();
    expect(await s.signup()).toBe('mcp:claude.ai');
    expect(s.jar.has(OAUTH_RETURN_COOKIE)).toBe(true); // reading the source keeps the way back
    await s.paid('mcp:claude.ai');
    expect((await sql`select payload->>'source' as source from events where type = 'tenant_provisioned'`)[0]!.source).toBe('mcp:claude.ai');
    const other = setup(true);
    await other.connect('https://some-client.example/cb');
    expect(await other.signup()).toBe('mcp:other');
    expect(await setup(true).signup()).toBeNull(); // straight from the site
    const off = setup(false);
    await off.connect();
    expect(await off.signup()).toBeNull();
  });

  it('on: a claim without a pending connection still goes to /app', async () => {
    const s = setup(true);
    await s.paid();
    expect((await s.get(`/billing/claim?session_id=${SESSION_ID}`)).headers.get('Location')).toBe('/app');
  });

  it('off (default): no signup link, and the claim goes to /app as before', async () => {
    const s = setup(false);
    const { res } = await s.connect();
    expect(await res.text()).not.toContain('/app/signup');
    await s.paid();
    expect((await s.get(`/billing/claim?session_id=${SESSION_ID}`)).headers.get('Location')).toBe('/app');
  });
});
