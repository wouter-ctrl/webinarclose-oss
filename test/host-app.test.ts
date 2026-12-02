import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { createApp, type Config } from '../src/app.js';
import type { Sql } from '../src/db.js';
import { createTenant, hashKey, mintKey } from '../src/keys.js';
import { tick, type MailMessage, type SendMail } from '../src/mail.js';
import { csvCell } from '../src/host.js';
import { HOST_COPY } from '../src/host-copy.js';
import { MCP_URL } from '../src/host-views.js';
import { ACCOUNT_MAIL_COPY } from '../src/mail-templates.js';
import { SESSION_COOKIE } from '../src/session.js';
import { INTERNAL_KEY_MODE, INTERNAL_TENANT } from '../src/http.js';
import { signStripePayload, stripeClient } from '../src/stripe.js';
import { startDb } from './helpers/pglite.js';

// Host app (/app): magic-link auth, sessions, CSRF, API key login, claim page, key routes, tenant isolation,
// CSV export and the chat helper. Outbound calls are mocked: Stripe never called, mail captured, LiveKit rooms stubbed.

const BASE = 'https://wc.example';
const WHSEC = 'whsec_test_local';
const cfg: Config = {
  livekitUrl: 'ws://127.0.0.1:1', livekitApiKey: 'devkey', livekitApiSecret: 'x'.repeat(32), publicUrl: BASE, trustProxy: true,
  stripe: { secretKey: 'sk_test_local', webhookSecret: WHSEC, publicUrl: BASE, prices: { starter: 'price_starter', pro: 'price_pro', business: 'price_business', scale: 'price_scale' } },
};
const PORTAL_URL = 'https://billing.stripe.com/p/session/test_portal1';
let portalDown = false;
let checkoutDown = false;
// Fake Stripe: the checkout line items (and the billing portal session for the account page) (the webhook checks the plan's price id, #14); nothing else is reachable.
const stripeCalls: { route: string; body: URLSearchParams }[] = [];
const noNetwork: typeof fetch = async (input, init) => {
  const url = new URL(String(input));
  const route = `${init?.method ?? 'GET'} ${url.pathname}`;
  stripeCalls.push({ route, body: new URLSearchParams(String(init?.body ?? '')) });
  const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { 'Content-Type': 'application/json' } });
  if (/^GET \/v1\/checkout\/sessions\/cs_\w+\/line_items$/.test(route)) return json({ data: [{ price: { id: 'price_pro' } }] });
  if (route === 'POST /v1/checkout/sessions') {
    if (checkoutDown) return new Response(JSON.stringify({ error: { code: 'api_error', message: 'down' } }), { status: 500, headers: { 'Content-Type': 'application/json' } });
    return json({ id: 'cs_test_signup1', url: 'https://checkout.stripe.com/c/pay/cs_test_signup1' });
  }
  if (route === 'POST /v1/billing_portal/sessions') {
    if (portalDown) return new Response(JSON.stringify({ error: { code: 'api_error', message: 'down' } }), { status: 500, headers: { 'Content-Type': 'application/json' } });
    return json({ id: 'bps_test1', url: PORTAL_URL });
  }
  throw new Error(`no network in tests: ${route}`);
};

let clock = new Date('2026-12-01T10:00:00Z');
let db: Awaited<ReturnType<typeof startDb>>;
let sql: Sql;
let app: ReturnType<typeof createApp>;
let keyA: string, keyB: string, tenantA: string, tenantB: string;
const EMAIL_A = 'host@a.example';

beforeAll(async () => {
  db = await startDb();
  sql = db.sql;
}, 60_000);
afterAll(async () => db.stop());
beforeEach(async () => {
  clock = new Date('2026-12-01T10:00:00Z');
  stripeCalls.length = 0;
  portalDown = false;
  checkoutDown = false;
  // A fresh app per test: the login rate limiters live in memory per app.
  app = createApp(sql, cfg, { stripe: stripeClient(cfg.stripe!, noNetwork), now: () => clock, rooms: { deleteRoom: async () => {} } });
  await sql`truncate tenants, events cascade`;
  ({ apiKey: keyA, tenantId: tenantA } = await createTenant(sql, 'Tenant A', 'test'));
  ({ apiKey: keyB, tenantId: tenantB } = await createTenant(sql, 'Tenant B', 'test'));
  await sql`update tenants set billing_email = ${EMAIL_A} where id = ${tenantA}`;
  await sql`update tenants set billing_email = 'host@b.example' where id = ${tenantB}`;
});

// ---------- helpers ----------

let ipSeq = 0;
/** A browser: cookie jar, its own client IP, same-origin requests by default. */
function browser(ip = `10.20.${Math.floor(++ipSeq / 250) % 250}.${ipSeq % 250}`) {
  const jar = new Map<string, string>();
  const store = (res: Response) => {
    for (const c of res.headers.getSetCookie()) {
      const [pair, ...attrs] = c.split(';');
      const [name, ...v] = pair!.split('=');
      if (attrs.some((a) => /^\s*max-age=0$/i.test(a))) jar.delete(name!.trim());
      else jar.set(name!.trim(), v.join('='));
    }
    return res;
  };
  const cookie = () => [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
  const req = async (method: string, path: string, o: { form?: Record<string, string>; json?: unknown; headers?: Record<string, string>; origin?: string | null } = {}) => {
    const headers: Record<string, string> = { 'X-Forwarded-For': ip, ...(jar.size ? { Cookie: cookie() } : {}) };
    if (method === 'GET') headers.Accept = 'text/html,application/xhtml+xml,*/*;q=0.8'; // like a browser navigation
    if (o.origin !== null && method !== 'GET') headers.Origin = o.origin ?? 'http://localhost';
    let body: string | undefined;
    if (o.form) { headers['Content-Type'] = 'application/x-www-form-urlencoded'; body = new URLSearchParams(o.form).toString(); }
    if (o.json !== undefined) { headers['Content-Type'] = 'application/json'; body = JSON.stringify(o.json); }
    return store(await app.request(path, { method, headers: { ...headers, ...o.headers }, body }));
  };
  const b = {
    jar, ip,
    get: (path: string, headers?: Record<string, string>) => req('GET', path, { headers }),
    req,
    /** The CSRF token the app's pages hand to this browser right now. */
    csrf: async () => {
      let res = await b.get('/app');
      if (res.status === 302) res = await b.get('/app/login');
      return metaCsrf(await res.text());
    },
    /** Form POST with this browser's current CSRF token. */
    post: async (path: string, form: Record<string, string> = {}) => req('POST', path, { form: { _csrf: await b.csrf(), ...form } }),
    /** JSON call to the app with the CSRF header, the way public/assets/app.js does it. */
    api: async (method: string, path: string, json?: unknown) => req(method, path, { json, headers: { 'X-CSRF-Token': await b.csrf() } }),
  };
  return b;
}
const metaCsrf = (page: string) => page.match(/<meta name="csrf-token" content="([^"]+)">/)![1]!;

const v1 = (method: string, path: string, key: string, body?: unknown) =>
  app.request(path, { method, headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
const newWebinar = async (key: string, title = 'Close more deals') => {
  const res = await v1('POST', '/v1/webinars', key, { title, starts_at: '2026-12-10T15:00:00Z', duration_min: 60, max_viewers: 20 });
  expect(res.status).toBe(201);
  return (await res.json()) as { id: string; slug: string; title: string; status: string };
};

/** Drains the mail outbox into an array instead of Resend. */
const drainMail = async () => {
  const sent: MailMessage[] = [];
  const send: SendMail = async (m) => { sent.push(m); return { id: `re_${sent.length}` }; };
  await tick(sql, { send, from: 'Webinarclose <noreply@example.com>', publicUrl: BASE, now: () => clock });
  return sent;
};
const loginRows = () => sql<{ to_email: string; tenant_id: string }[]>`select to_email, tenant_id from mail_outbox where kind = 'login' order by created_at`;
const tokenOf = (m: MailMessage) => m.text.match(/\/app\/auth\/([A-Za-z0-9_-]{43})/)![1]!;

/** Asks for a magic link and returns the token from the (captured) mail. */
const requestLink = async (b: ReturnType<typeof browser>, email = EMAIL_A) => {
  expect((await b.post('/app/login', { email })).status).toBe(200);
  const mails = (await drainMail()).filter((m) => m.to === email);
  expect(mails).toHaveLength(1);
  return tokenOf(mails[0]!);
};
/** A live key for a tenant (createTenant above gives test keys), inserted the way POST /v1/keys stores it. */
const liveKey = async (tenantId: string) => {
  const key = mintKey('live');
  await sql`insert into api_keys (tenant_id, mode, key_hash, key_hint) values (${tenantId}, 'live', ${hashKey(key)}, ${key.slice(-4)})`;
  return key;
};
/** A browser logged in by magic link (session via magic_link). */
const loginWithLink = async () => {
  const b = browser();
  const token = await requestLink(b);
  expect((await b.post(`/app/auth/${token}`)).status).toBe(303);
  return b;
};
const loginWithKey = async (key: string) => {
  const b = browser();
  const res = await b.post('/app/login/key', { api_key: key });
  expect(res.status).toBe(303);
  return b;
};

// ---------- magic links ----------

describe('magic link login', () => {
  it('mails a login link that logs in once via the confirm page and POST', async () => {
    const b = browser();
    const token = await requestLink(b);
    expect((await b.post(`/app/auth/${token}`)).headers.get('Location')).toBe('/app');
    expect(b.jar.has(SESSION_COOKIE)).toBe(true);
    expect((await b.get('/app')).status).toBe(200);
  });

  it('refuses a token that was already used (410)', async () => {
    const b = browser();
    const token = await requestLink(b);
    expect((await b.post(`/app/auth/${token}`)).status).toBe(303);
    const other = browser();
    expect((await other.post(`/app/auth/${token}`)).status).toBe(410);
    expect((await other.get(`/app/auth/${token}`)).status).toBe(410);
    expect(other.jar.has(SESSION_COOKIE)).toBe(false);
  });

  it('accepts the link until 15 minutes and refuses it from 15 minutes on', async () => {
    const b = browser();
    const token = await requestLink(b);
    clock = new Date(clock.getTime() + 15 * 60_000 - 1000);
    expect((await b.get(`/app/auth/${token}`)).status).toBe(200);
    clock = new Date(clock.getTime() + 1000);
    expect((await b.get(`/app/auth/${token}`)).status).toBe(410);
    expect((await b.post(`/app/auth/${token}`)).status).toBe(410);
    expect(b.jar.has(SESSION_COOKIE)).toBe(false);
  });

  it('answers 404 for a token that never existed', async () => {
    const b = browser();
    expect((await b.get(`/app/auth/${'A'.repeat(43)}`)).status).toBe(404);
    expect((await b.post(`/app/auth/${'A'.repeat(43)}`)).status).toBe(404);
  });

  it('stores only the hash of the token; the raw token leaves the outbox once the mail is sent', async () => {
    const b = browser();
    const token = await requestLink(b);
    const tokens = await sql`select * from app_login_tokens`;
    expect(tokens.map((t) => t.token_hash)).toEqual([hashKey(token)]);
    expect(JSON.stringify(tokens)).not.toContain(token);
    expect(JSON.stringify(await sql`select * from mail_outbox`)).not.toContain(token);
  });

  it('GET /app/auth/:token only shows a confirm page and does not use the token', async () => {
    const b = browser();
    const token = await requestLink(b);
    const res = await b.get(`/app/auth/${token}`);
    expect(res.status).toBe(200);
    const page = await res.text();
    expect(page).toContain(`action="/app/auth/${token}"`);
    expect(page).toContain('Tenant A');
    expect(b.jar.has(SESSION_COOKIE)).toBe(false);
    expect((await sql`select used_at from app_login_tokens`)[0]!.used_at).toBeNull();
    expect((await b.get(`/app/auth/${token}`)).status).toBe(200); // a mail scanner opening it twice burns nothing
  });

  it('using one link closes the other open links of the tenant', async () => {
    const b = browser();
    const first = await requestLink(b);
    const second = await requestLink(b);
    expect((await b.post(`/app/auth/${second}`)).status).toBe(303);
    expect((await browser().post(`/app/auth/${first}`)).status).toBe(410);
  });
});

// ---------- sessions ----------

describe('session cookie', () => {
  it('is HttpOnly, Secure, SameSite=Lax, Path=/ and lasts 30 days', async () => {
    const b = browser();
    const token = await requestLink(b);
    const res = await b.post(`/app/auth/${token}`);
    const set = res.headers.getSetCookie().find((c) => c.startsWith(`${SESSION_COOKIE}=`))!;
    expect(set).toMatch(/;\s*HttpOnly/i);
    expect(set).toMatch(/;\s*Secure/i);
    expect(set).toMatch(/;\s*SameSite=Lax/i);
    expect(set).toMatch(/;\s*Path=\//i);
    expect(set).toMatch(new RegExp(`;\\s*Max-Age=${30 * 24 * 3600}(;|$)`, 'i'));
  });

  it('is stored hashed: the database has the sha256, never the cookie value', async () => {
    const b = await loginWithKey(keyA);
    const value = b.jar.get(SESSION_COOKIE)!;
    const rows = await sql`select * from app_sessions`;
    expect(rows.map((r) => r.token_hash)).toEqual([hashKey(value)]);
    expect(JSON.stringify(rows)).not.toContain(value);
  });

  it('expires after 30 days', async () => {
    const b = await loginWithKey(keyA);
    clock = new Date(clock.getTime() + 30 * 24 * 3600_000 + 1000);
    expect((await b.get('/app')).status).toBe(302);
  });

  it('logout revokes the session in the database, so the old cookie no longer works', async () => {
    const b = await loginWithKey(keyA);
    const value = b.jar.get(SESSION_COOKIE)!;
    const res = await b.post('/app/logout');
    expect(res.status).toBe(303);
    expect(res.headers.get('Location')).toBe('/app/login');
    expect(b.jar.has(SESSION_COOKIE)).toBe(false);
    expect((await sql`select revoked_at from app_sessions where token_hash = ${hashKey(value)}`)[0]!.revoked_at).not.toBeNull();
    const replay = await app.request('/app', { headers: { Cookie: `${SESSION_COOKIE}=${value}` } });
    expect(replay.status).toBe(302);
  });
});

// ---------- login form: enumeration and rate limits ----------

describe('POST /app/login', () => {
  it('gives the same answer for an existing and an unknown email', async () => {
    const b = browser();
    const known = await b.post('/app/login', { email: EMAIL_A });
    const unknown = await b.post('/app/login', { email: 'nobody@nowhere.example' });
    expect(known.status).toBe(unknown.status);
    expect(known.headers.getSetCookie()).toEqual(unknown.headers.getSetCookie());
    expect((await known.text()).replaceAll(EMAIL_A, 'X')).toBe((await unknown.text()).replaceAll('nobody@nowhere.example', 'X'));
  });

  it('queues a login mail only for an email that has an account', async () => {
    const b = browser();
    await b.post('/app/login', { email: 'nobody@nowhere.example' });
    expect(await loginRows()).toHaveLength(0);
    await b.post('/app/login', { email: 'HOST@A.example' });
    expect(await loginRows()).toEqual([{ to_email: EMAIL_A, tenant_id: tenantA }]);
  });

  it('does not queue a login mail for a canceled account', async () => {
    await sql`update tenants set billing_status = 'canceled' where id = ${tenantA}`;
    await browser().post('/app/login', { email: EMAIL_A });
    expect(await loginRows()).toHaveLength(0);
  });

  it('limits one IP to 10 tries per 10 minutes (429) without affecting other IPs', async () => {
    const b = browser('10.99.0.1');
    for (let i = 0; i < 10; i++) expect((await b.post('/app/login', { email: `x${i}@nowhere.example` })).status).toBe(200);
    const limited = await b.post('/app/login', { email: 'x10@nowhere.example' });
    expect(limited.status).toBe(429);
    expect(limited.headers.get('Retry-After')).toBe('600');
    expect((await browser('10.99.0.2').post('/app/login', { email: 'x11@nowhere.example' })).status).toBe(200);
  });

  it('blocks one IP after 3 requests for the same email per hour (429), without blocking the owner elsewhere', async () => {
    const attacker = browser('10.98.0.1');
    for (let i = 0; i < 3; i++) expect((await attacker.post('/app/login', { email: EMAIL_A })).status).toBe(200);
    const blocked = await attacker.post('/app/login', { email: EMAIL_A });
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get('Retry-After')).toBe('3600');
    expect((await attacker.post('/app/login', { email: 'other@nowhere.example' })).status).toBe(200);
    const before = (await loginRows()).length;
    expect((await browser('10.98.0.2').post('/app/login', { email: EMAIL_A })).status).toBe(200);
    expect(await loginRows()).toHaveLength(before + 1); // the owner, from their own IP, still gets a link
  });

  it('sends at most 10 login mails per email per hour, whatever the IP, with an unchanged answer', async () => {
    for (let i = 0; i < 12; i++) expect((await browser().post('/app/login', { email: EMAIL_A })).status).toBe(200);
    expect(await loginRows()).toHaveLength(10);
  });

  it('rejects an invalid email with 400 and queues nothing', async () => {
    expect((await browser().post('/app/login', { email: 'not-an-email' })).status).toBe(400);
    expect(await loginRows()).toHaveLength(0);
  });
});

// ---------- CSRF ----------

describe('CSRF on state-changing /app requests', () => {
  it('refuses a POST without a token (403)', async () => {
    const b = await loginWithKey(keyA);
    const res = await b.req('POST', '/app/logout', { form: {} });
    expect(res.status).toBe(403);
    expect((await b.get('/app')).status).toBe(200); // still logged in
  });

  it('refuses a POST with a wrong token (403)', async () => {
    const b = await loginWithKey(keyA);
    expect((await b.req('POST', '/app/logout', { form: { _csrf: 'A'.repeat(43) } })).status).toBe(403);
  });

  it('refuses a valid token from another Origin (403)', async () => {
    const b = await loginWithKey(keyA);
    const token = await b.csrf();
    expect((await b.req('POST', '/app/logout', { form: { _csrf: token }, origin: 'https://evil.example' })).status).toBe(403);
  });

  it('refuses a valid token without Origin or Sec-Fetch-Site (403)', async () => {
    const b = await loginWithKey(keyA);
    const token = await b.csrf();
    expect((await b.req('POST', '/app/logout', { form: { _csrf: token }, origin: null })).status).toBe(403);
  });

  it('accepts Origin null (no-referrer page) with Sec-Fetch-Site same-origin and a valid token', async () => {
    const b = await loginWithKey(keyA);
    const token = await b.csrf();
    const res = await b.req('POST', '/app/logout', { form: { _csrf: token }, origin: 'null', headers: { 'Sec-Fetch-Site': 'same-origin' } });
    expect(res.status).toBe(303);
  });

  it('refuses Origin null without Sec-Fetch-Site same-origin, or without the token', async () => {
    const b = await loginWithKey(keyA);
    const token = await b.csrf();
    expect((await b.req('POST', '/app/logout', { form: { _csrf: token }, origin: 'null' })).status).toBe(403);
    expect((await b.req('POST', '/app/logout', { form: { _csrf: token }, origin: 'null', headers: { 'Sec-Fetch-Site': 'cross-site' } })).status).toBe(403);
    expect((await b.req('POST', '/app/logout', { form: {}, origin: 'null', headers: { 'Sec-Fetch-Site': 'same-origin' } })).status).toBe(403);
    expect((await b.get('/app')).status).toBe(200);
  });

  it('sends Referrer-Policy same-origin on /app pages and no-referrer where a secret is in the URL', async () => {
    const b = await loginWithKey(keyA);
    expect((await b.get('/app')).headers.get('Referrer-Policy')).toBe('same-origin');
    expect((await browser().get('/app/login')).headers.get('Referrer-Policy')).toBe('same-origin');
    const token = await requestLink(browser());
    expect((await browser().get(`/app/auth/${token}`)).headers.get('Referrer-Policy')).toBe('no-referrer');
    expect((await browser().get(`/billing/claim?session_id=${'cs_test_nothing1234567'}`)).headers.get('Referrer-Policy')).toBe('no-referrer');
  });

  it('accepts a valid token with the own origin or the public URL', async () => {
    const b = await loginWithKey(keyA);
    const token = await b.csrf();
    expect((await b.req('POST', '/app/logout', { form: { _csrf: token }, origin: BASE })).status).toBe(303);
  });

  it('refuses a pre-login form (login) without the token, before anything is queued', async () => {
    const b = browser();
    expect((await b.req('POST', '/app/login', { form: { email: EMAIL_A } })).status).toBe(403);
    expect(await loginRows()).toHaveLength(0);
  });

  it('answers JSON 403 csrf_failed on the API proxy without the header', async () => {
    const b = await loginWithKey(keyA);
    const res = await b.req('POST', '/app/api/v1/webinars', { json: { title: 'X', starts_at: '2026-12-10T15:00:00Z', duration_min: 30, max_viewers: 10 } });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: { code: 'csrf_failed' } });
  });

  it('a token for one browser does not work in another', async () => {
    const a = await loginWithKey(keyA);
    const other = await loginWithKey(keyA);
    expect((await other.req('POST', '/app/logout', { form: { _csrf: await a.csrf() } })).status).toBe(403);
  });
});

describe('header and login links', () => {
  it('logged out: logo to the website and no purchase wording, en and nl', async () => {
    const b = browser();
    const en = await (await b.get('/app/login')).text();
    expect(en).toContain('<a class="logo" href="https://site.example">');
    expect(en).toContain('For developers and agents. Paste an admin API key.');
    expect(en).toContain('<details class="card narrow login-key">'); // folded: e-mail link is the main route
    await b.post('/app/lang', { lang: 'nl', back: '/app/login' });
    const nl = await (await b.get('/app/login')).text();
    expect(nl).toContain('Voor developers en agents. Plak een admin-API-sleutel.');
    for (const h of [en, nl]) expect(h).not.toMatch(/purchase|aankoop/);
  });

  it('logged in: logo to /app, the language toggle comes after Log out', async () => {
    const a = await loginWithKey(keyA);
    const html = await (await a.get('/app')).text();
    expect(html).toContain('<a class="logo" href="/app">');
    const nav = html.slice(html.indexOf('<nav class="nav"'), html.indexOf('</nav>'));
    expect(nav.indexOf('action="/app/logout"')).toBeGreaterThan(nav.indexOf('href="/app/account"'));
    expect(nav.indexOf('action="/app/lang"')).toBeGreaterThan(nav.indexOf('action="/app/logout"'));
  });
});

describe('registrants table on phones', () => {
  it('every cell carries its column label, so the table can stack into cards under 600px', async () => {
    const w = await newWebinar(keyA);
    expect((await v1('POST', `/v1/webinars/${w.id}/registrations`, keyA, { email: 'ann@x.example', name: 'Ann' })).status).toBe(201);
    const a = await loginWithKey(keyA);
    const html = await (await a.get(`/app/webinars/${w.id}/registrants`)).text();
    expect(html).toContain('<div class="table-wrap table-wrap--stack"><table id="reg-table" class="stack">');
    const row = html.slice(html.indexOf('<tr data-search='), html.indexOf('</tr>', html.indexOf('<tr data-search=')));
    const t = HOST_COPY.en;
    for (const l of [t.col_name, t.col_email, t.col_source, t.col_registered, t.col_watched]) expect(row).toContain(`<td data-label="${l}">`);
  });
});

describe('language toggle', () => {
  it('posts the current page as back and returns there', async () => {
    const w = await newWebinar(keyA);
    const a = await loginWithKey(keyA);
    const html = await (await a.get(`/app/webinars/${w.id}/registrants`)).text();
    expect(html).toContain(`name="back" value="/app/webinars/${w.id}/registrants"`);
    const res = await a.post('/app/lang', { lang: 'nl', back: `/app/webinars/${w.id}/registrants` });
    expect(res.status).toBe(303);
    expect(res.headers.get('Location')).toBe(`/app/webinars/${w.id}/registrants`);
    expect(a.jar.get('wc_lang')).toBe('nl');
  });

  it('goes to /app for a back that is not a same-origin /app or /billing path', async () => {
    const b = browser();
    for (const back of ['https://evil.example/app', '//evil.example/app', '/\\evil.example/app', '/v1/webinars', 'javascript:alert(1)', '/application']) {
      expect((await b.post('/app/lang', { lang: 'en', back })).headers.get('Location')).toBe('/app');
    }
    expect((await b.post('/app/lang', { lang: 'en', back: '/billing/claim?session_id=cs_x&try=3' })).headers.get('Location')).toBe('/billing/claim?session_id=cs_x&try=3');
  });

  it('is hidden on the claim key view and present on the other claim views', async () => {
    expect(await (await browser().get(`/billing/claim?session_id=${SESSION_ID}`)).text()).toContain('action="/app/lang"');
    await provisionViaStripe();
    // the key view is only rendered for a browser that is already logged in (a fresh one goes to /app)
    expect(await (await (await loginWithKey(keyA)).get(`/billing/claim?session_id=${SESSION_ID}`)).text()).not.toContain('action="/app/lang"');
  });
});

// ---------- API key login ----------

describe('API key login fallback', () => {
  it('logs in with a valid key', async () => {
    const b = browser();
    const res = await b.post('/app/login/key', { api_key: keyA });
    expect(res.status).toBe(303);
    expect(res.headers.get('Location')).toBe('/app');
    expect((await sql`select tenant_id, via from app_sessions`)).toEqual([{ tenant_id: tenantA, via: 'api_key' }]);
  });

  it('refuses an unknown key with 401 and no session', async () => {
    const b = browser();
    const res = await b.post('/app/login/key', { api_key: 'wc_test_thiskeydoesnotexist' });
    expect(res.status).toBe(401);
    expect(await res.text()).toContain('<details class="card narrow login-key" open>'); // the error stays visible
    expect(b.jar.has(SESSION_COOKIE)).toBe(false);
  });

  it('refuses a revoked key', async () => {
    await sql`update api_keys set revoked_at = now() where key_hash = ${hashKey(keyA)}`;
    expect((await browser().post('/app/login/key', { api_key: keyA })).status).toBe(401);
  });

  it('ends a session started with a key once that key is revoked, but not other sessions', async () => {
    const byKey = await loginWithKey(keyA);
    const byLink = browser();
    await byLink.post(`/app/auth/${await requestLink(byLink)}`);
    const [k] = await sql<{ id: string }[]>`select id from api_keys where key_hash = ${hashKey(keyA)}`;
    expect((await sql`select api_key_id from app_sessions where via = 'api_key'`)[0]!.api_key_id).toBe(k!.id);
    expect((await byKey.api('DELETE', `/app/api/v1/keys/${k!.id}`)).status).toBe(200);
    expect((await byKey.get('/app')).status).toBe(302);
    expect((await byLink.get('/app')).status).toBe(200);
  });
});

describe('sessions', () => {
  it('log out everywhere revokes every session of the tenant, not of others', async () => {
    const a1 = await loginWithKey(keyA);
    const a2 = await loginWithKey(keyA);
    const b = await loginWithKey(keyB);
    expect(await (await a1.get('/app/settings/privacy')).text()).toContain('action="/app/logout-all"');
    const res = await a1.post('/app/logout-all');
    expect(res.status).toBe(303);
    expect(res.headers.get('Location')).toBe('/app/login');
    expect(a1.jar.has(SESSION_COOKIE)).toBe(false);
    expect((await a2.get('/app')).status).toBe(302);
    expect((await b.get('/app')).status).toBe(200);
    expect(await sql`select * from app_sessions where tenant_id = ${tenantA} and revoked_at is null`).toHaveLength(0);
  });

  it('log out everywhere needs the CSRF token', async () => {
    const a1 = await loginWithKey(keyA);
    const a2 = await loginWithKey(keyA);
    expect((await a1.req('POST', '/app/logout-all', { form: {} })).status).toBe(403);
    expect((await a1.req('POST', '/app/logout-all', { form: { _csrf: await a1.csrf() }, origin: 'https://evil.example' })).status).toBe(403);
    expect((await a2.get('/app')).status).toBe(200);
  });

  it('a new login revokes the session the browser had before', async () => {
    const b = await loginWithKey(keyA);
    const oldCookie = b.jar.get(SESSION_COOKIE)!;
    expect((await b.post('/app/login/key', { api_key: keyA })).status).toBe(303);
    expect(b.jar.get(SESSION_COOKIE)).not.toBe(oldCookie);
    expect(await sql`select * from app_sessions where token_hash = ${hashKey(oldCookie)} and revoked_at is not null`).toHaveLength(1);
    const stale = await app.request('/app', { headers: { Cookie: `${SESSION_COOKIE}=${oldCookie}` } });
    expect(stale.status).toBe(302);
  });
});

// ---------- claim page (after Stripe checkout) ----------

let evSeq = 0;
const SESSION_ID = 'cs_test_hostapp1234567';
const provisionViaStripe = async (email: string | null = 'buyer@example.com', metadata: Record<string, string> = {}) => {
  const body = JSON.stringify({
    id: `evt_host_${evSeq++}`, type: 'checkout.session.completed', created: Math.floor(clock.getTime() / 1000),
    data: { object: {
      id: SESSION_ID, object: 'checkout.session', mode: 'subscription', payment_status: 'paid', currency: 'eur',
      amount_subtotal: 1500, amount_total: 1905, customer: 'cus_H1', subscription: 'sub_H1', metadata: { plan: 'pro', ...metadata },
      customer_details: { email, name: 'Buyer BV' },
    } },
  });
  const res = await app.request('/stripe/webhook', { method: 'POST', body, headers: { 'Stripe-Signature': signStripePayload(body, WHSEC, Math.floor(clock.getTime() / 1000)) } });
  expect(await res.json()).toMatchObject({ provisioned: true });
};
const claimKey = (html: string) => html.match(/<textarea id="claim-key"[^>]*>(wc_test_[^<]+)<\/textarea>/)![1]!; // multiline copy box
const welcomeKey = (html: string) => html.match(/<textarea id="welcome-key"[^>]*>(wc_test_[^<]+)<\/textarea>/)![1]!;
/** A fresh browser opens the claim link: it is logged in, sent to /app, and the dashboard shows the key once. */
const claimInBrowser = async (b = browser()) => {
  const res = await b.get(`/billing/claim?session_id=${SESSION_ID}`);
  expect(res.status).toBe(303);
  expect(res.headers.get('Location')).toBe('/app');
  const html = await (await b.get('/app')).text();
  return { b, html, key: welcomeKey(html) };
};

describe('claim page (HTML)', () => {
  it('logs a fresh browser in and shows the key once on the dashboard, folded in a copy box', async () => {
    await provisionViaStripe();
    const { b, html, key } = await claimInBrowser();
    expect((await sql`select key_hash from api_keys where tenant_id <> ${tenantA} and tenant_id <> ${tenantB}`).map((r) => r.key_hash)).toEqual([hashKey(key)]);
    expect(html).toContain('<details class="welcome-key">');
    expect(html).toContain('data-copy="welcome-key"');
    expect(html).toContain(HOST_COPY.en.welcome_cta);
    expect(b.jar.has(SESSION_COOKIE)).toBe(true);
    expect(await sql`select welcome_key_sealed from app_sessions where via = 'claim'`).toEqual([{ welcome_key_sealed: null }]); // taken on first read
    const again = await (await b.get('/app')).text();
    expect(again).not.toContain(key);
    expect(again).not.toContain('welcome-key');
  });

  it('never stores the key readable: the flash is sealed with the cookie token', async () => {
    await provisionViaStripe();
    const b = browser();
    await b.get(`/billing/claim?session_id=${SESSION_ID}`);
    const [row] = await sql<{ welcome_key_sealed: string }[]>`select welcome_key_sealed from app_sessions where via = 'claim'`;
    expect(row!.welcome_key_sealed).toBeTruthy();
    expect(row!.welcome_key_sealed).not.toMatch(/wc_(live|test)_/);
    // another browser with no cookie cannot get it
    expect((await browser().get('/app')).status).toBe(302);
  });

  it('has an MCP snippet with the remote URL and the key as Bearer token', async () => {
    await provisionViaStripe();
    const { html, key } = await claimInBrowser();
    const snippet = html.match(/<textarea id="welcome-mcp"[^>]*>([\s\S]*?)<\/textarea>/)![1]!.replaceAll('&quot;', '"');
    expect(JSON.parse(snippet)).toEqual({ mcpServers: { webinarclose: { type: 'http', url: MCP_URL, headers: { Authorization: `Bearer ${key}` } } } });
    expect(html).toContain('data-copy="welcome-mcp"');
  });

  it('greets the buyer by the name from the signup form', async () => {
    await provisionViaStripe('buyer@example.com', { contact_name: 'Jan de Vries', company: 'Jan BV', lang: 'nl' });
    const { html } = await claimInBrowser();
    expect(html).toContain('Welcome, Jan de Vries');
    expect(await sql`select name, contact_name from tenants where contact_name is not null`).toEqual([{ name: 'Jan BV', contact_name: 'Jan de Vries' }]);
  });

  it('the not-ready page refreshes itself with a try counter and shows no key', async () => {
    const res = await browser().get(`/billing/claim?session_id=${SESSION_ID}`);
    expect(res.status).toBe(404);
    const html = await res.text();
    expect(html).toContain(`<meta http-equiv="refresh" content="3;url=/billing/claim?session_id=${SESSION_ID}&amp;try=1">`);
    expect(html).not.toContain('wc_test_');
    const later = await (await browser().get(`/billing/claim?session_id=${SESSION_ID}&try=39`)).text();
    expect(later).toContain(`&amp;try=40">`);
  });

  it('stops retrying after about 2 minutes (try 40) and links to try again', async () => {
    const res = await browser().get(`/billing/claim?session_id=${SESSION_ID}&try=40`);
    expect(res.status).toBe(404);
    const html = await res.text();
    expect(html).not.toMatch(/<meta http-equiv="refresh"/);
    expect(html).toContain(HOST_COPY.en.claim_slow);
    expect(html).toContain(`href="/billing/claim?session_id=${SESSION_ID}"`);
    await provisionViaStripe();
    expect((await browser().get(`/billing/claim?session_id=${SESSION_ID}`)).status).toBe(303); // the link then works
  });

  it('a second visit does not show the key again (410)', async () => {
    await provisionViaStripe();
    const { key } = await claimInBrowser();
    const again = await browser().get(`/billing/claim?session_id=${SESSION_ID}`);
    expect(again.status).toBe(410);
    const html = await again.text();
    expect(html).not.toContain(key);
    expect(html).not.toMatch(/<meta http-equiv="refresh"/);
  });

  it('treats a browser that accepts both HTML and JSON as a browser (redirect, no JSON key)', async () => {
    await provisionViaStripe();
    const res = await browser().get(`/billing/claim?session_id=${SESSION_ID}`, { Accept: 'text/html,application/json;q=0.9' });
    expect(res.status).toBe(303);
    expect(await res.text()).not.toMatch(/wc_(live|test)_/);
  });

  it('answers JSON to curl and scripts (Accept */* or none), the old API contract', async () => {
    await provisionViaStripe();
    const res = await app.request(`/billing/claim?session_id=${SESSION_ID}`, { headers: { Accept: '*/*' } });
    expect(res.headers.get('Content-Type')).toMatch(/^application\/json/);
    expect(await res.json()).toMatchObject({ plan: 'pro', api_key: expect.stringMatching(/^wc_test_/) });
    const none = await app.request(`/billing/claim?session_id=cs_test_notprovisioned123`);
    expect(none.status).toBe(404);
    expect(await none.json()).toMatchObject({ error: { code: 'not_ready' } });
  });

  it('does not switch a browser that is logged in to another tenant (login CSRF), but still shows the key', async () => {
    await provisionViaStripe();
    const b = await loginWithKey(keyA);
    const before = b.jar.get(SESSION_COOKIE);
    const res = await b.get(`/billing/claim?session_id=${SESSION_ID}`);
    expect(res.status).toBe(200);
    expect(claimKey(await res.text())).toMatch(/^wc_test_/);
    expect(b.jar.get(SESSION_COOKIE)).toBe(before);
    expect(await sql`select * from app_sessions where via = 'claim'`).toHaveLength(0);
    expect(await (await b.get('/app/settings')).text()).toContain('Tenant A');
  });

  it('a malformed session_id gets a 400 page', async () => {
    const res = await browser().get('/billing/claim?session_id=nope');
    expect(res.status).toBe(400);
    expect(res.headers.get('Content-Type')).toMatch(/^text\/html/);
  });
});

describe('welcome mail', () => {
  it('is queued at provisioning and contains a login link but never the key', async () => {
    await provisionViaStripe();
    const { key } = await claimInBrowser();
    const mails = await drainMail();
    const welcome = mails.filter((m) => m.to === 'buyer@example.com');
    expect(welcome).toHaveLength(1);
    expect(welcome[0]!.text).toContain(`${BASE}/app/login`);
    expect(welcome[0]!.html).toContain(`href="${BASE}/app/login"`);
    expect(JSON.stringify(welcome[0])).not.toContain(key);
    expect(JSON.stringify(welcome[0])).not.toMatch(/wc_(live|test)_/);
  });

  it('is Dutch when the signup was Dutch', async () => {
    await provisionViaStripe('buyer@example.com', { contact_name: 'Jan', company: 'Jan BV', lang: 'nl' });
    expect(await sql`select lang from mail_outbox where kind = 'welcome'`).toEqual([{ lang: 'nl' }]);
  });

  it('is not queued when Stripe gave no email', async () => {
    await provisionViaStripe(null);
    expect(await sql`select * from mail_outbox where kind = 'welcome'`).toHaveLength(0);
  });
});

// ---------- signup (profile before Stripe) ----------

describe('/app/signup', () => {
  const PROFILE = { plan: 'pro', name: 'Jan de Vries', email: 'Jan@Example.com', company: 'Jan BV' };
  /** A visitor coming from the site: opens the signup page (gets its CSRF token there) and posts the form. */
  const signup = async (b: ReturnType<typeof browser>, form: Record<string, string>, query = '?plan=pro') => {
    const page = await b.get(`/app/signup${query}`);
    expect(page.status).toBe(200);
    return b.req('POST', '/app/signup', { form: { _csrf: metaCsrf(await page.text()), ...form } });
  };
  const checkoutCalls = () => stripeCalls.filter((c) => c.route === 'POST /v1/checkout/sessions');

  it('shows the profile form with the plan from the link preselected', async () => {
    const res = await browser().get('/app/signup?plan=business');
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(res.headers.get('Content-Security-Policy')).toContain("form-action 'self' https://checkout.stripe.com;"); // the post ends at Stripe
    const html = await res.text();
    expect(html).toContain('<form method="post" action="/app/signup"');
    expect(html).toMatch(/<option value="business" selected>/);
    for (const f of ['name', 'email', 'company']) expect(html).toContain(`name="${f}"`);
    expect(html).toContain(HOST_COPY.en.su_submit);
    expect(await (await browser().get('/app/signup?plan=bogus')).text()).toMatch(/<option value="starter" selected>/);
  });

  it('speaks Dutch with lang=nl from the site and remembers it', async () => {
    const b = browser();
    const html = await (await b.get('/app/signup?plan=starter&lang=nl')).text();
    expect(html).toContain(HOST_COPY.nl.su_title);
    expect(html).toContain('<html lang="nl"');
    expect(b.jar.get('wc_lang')).toBe('nl');
    expect(await (await b.get('/app/signup')).text()).toContain(HOST_COPY.nl.su_submit);
  });

  it('sends a valid profile to Stripe Checkout with the email prefilled and the profile in metadata', async () => {
    const res = await signup(browser(), PROFILE);
    expect(res.status).toBe(303);
    expect(res.headers.get('Location')).toBe('https://checkout.stripe.com/c/pay/cs_test_signup1');
    const [c] = checkoutCalls();
    expect(Object.fromEntries(c!.body)).toMatchObject({
      'line_items[0][price]': 'price_pro', 'metadata[plan]': 'pro', customer_email: 'jan@example.com',
      'metadata[contact_name]': 'Jan de Vries', 'metadata[company]': 'Jan BV', 'metadata[lang]': 'en',
    });
    expect(await sql`select count(*)::int as n from tenants`).toEqual([{ n: 2 }]); // nothing provisioned before payment
  });

  it('carries the Dutch choice to Stripe so the welcome mail is Dutch', async () => {
    const b = browser();
    expect((await signup(b, PROFILE, '?plan=pro&lang=nl')).status).toBe(303);
    expect(checkoutCalls()[0]!.body.get('metadata[lang]')).toBe('nl');
  });

  it('shows field errors and keeps what was typed, without calling Stripe', async () => {
    const res = await signup(browser(), { plan: 'pro', name: ' ', email: 'not-an-email', company: 'Jan BV' });
    expect(res.status).toBe(400);
    const html = await res.text();
    expect(html).toContain(HOST_COPY.en.su_err_name);
    expect(html).toContain(HOST_COPY.en.su_err_email);
    expect(html).not.toContain(HOST_COPY.en.su_err_company);
    expect(html).toContain('id="su-email" name="email"');
    expect(html).toContain('value="not-an-email"');
    expect(html).toContain('value="Jan BV"');
    expect(html).toContain('aria-invalid="true"');
    expect(checkoutCalls()).toHaveLength(0);
  });

  it('refuses control characters and unknown fields', async () => {
    expect((await signup(browser(), { ...PROFILE, company: 'Jan\u0000BV' })).status).toBe(400);
    expect((await signup(browser(), { ...PROFILE, coupon: 'FREE' })).status).toBe(400);
    expect(checkoutCalls()).toHaveLength(0);
  });

  it('refuses a post without the CSRF token (403)', async () => {
    const b = browser();
    await b.get('/app/signup');
    const res = await b.req('POST', '/app/signup', { form: PROFILE });
    expect(res.status).toBe(403);
    const cross = await b.req('POST', '/app/signup', { form: { _csrf: 'x', ...PROFILE }, origin: 'https://evil.example' });
    expect(cross.status).toBe(403);
    expect(checkoutCalls()).toHaveLength(0);
  });

  it('is rate limited per address like the checkout form', async () => {
    const b = browser();
    let last: Response | undefined;
    for (let i = 0; i < 11; i++) last = await signup(b, PROFILE);
    expect(last!.status).toBe(429);
    expect(last!.headers.get('Retry-After')).toBeTruthy();
    expect(checkoutCalls()).toHaveLength(10);
  });

  it('shows a calm error when Stripe is down and charges nothing', async () => {
    checkoutDown = true;
    const res = await signup(browser(), PROFILE);
    expect(res.status).toBe(500);
    expect(await res.text()).toContain('Nothing was charged');
  });
});

// ---------- /v1/keys ----------

type Key = { id: string; label: string | null; mode: string; prefix: string; hint: string; display: string; created_at: string; last_used_at: string | null; revoked_at: string | null; api_key?: string };

describe('/v1/keys', () => {
  it('lists keys with prefix, hint and dates, never the key itself', async () => {
    const res = await v1('GET', '/v1/keys', keyA);
    expect(res.status).toBe(200);
    const { data } = (await res.json()) as { data: Key[] };
    expect(data).toHaveLength(1);
    expect(data[0]).toMatchObject({ mode: 'test', prefix: 'wc_test_', hint: keyA.slice(-4), display: `wc_test_...${keyA.slice(-4)}`, revoked_at: null });
    expect(Object.keys(data[0]!).sort()).toEqual(['created_at', 'display', 'expires_at', 'hint', 'id', 'label', 'last_used_at', 'mode', 'prefix', 'revoked_at', 'scope']);
    expect(JSON.stringify(data)).not.toContain(keyA);
  });

  it('records last_used_at when a key is used', async () => {
    await v1('GET', '/v1/webinars', keyA);
    const { data } = (await (await v1('GET', '/v1/keys', keyA)).json()) as { data: Key[] };
    expect(data[0]!.last_used_at).not.toBeNull();
  });

  it('creates a key that is shown once and works', async () => {
    const live = await liveKey(tenantA);
    const res = await v1('POST', '/v1/keys', live, { label: 'Zapier', mode: 'live' });
    expect(res.status).toBe(201);
    const k = (await res.json()) as Key;
    expect(k).toMatchObject({ label: 'Zapier', mode: 'live', prefix: 'wc_live_' });
    expect(k.api_key).toMatch(/^wc_live_/);
    expect((await v1('GET', '/v1/webinars', k.api_key!)).status).toBe(200);
    expect(JSON.stringify(await (await v1('GET', '/v1/keys', keyA)).json())).not.toContain(k.api_key);
    expect(JSON.stringify(await sql`select * from api_keys`)).not.toContain(k.api_key);
  });

  it('creates a key of the caller\'s mode without a body field', async () => {
    const res = await v1('POST', '/v1/keys', await liveKey(tenantA), {});
    expect(res.status).toBe(201);
    expect(((await res.json()) as Key).mode).toBe('live');
    const fromTest = await v1('POST', '/v1/keys', keyA, {});
    expect(fromTest.status).toBe(201);
    const t = (await fromTest.json()) as Key;
    expect(t.mode).toBe('test');
    expect(t.api_key).toMatch(/^wc_test_/);
  });

  it('a test key cannot create a live key (403 live_key_required), so it cannot reach DELETE /v1/tenant', async () => {
    const res = await v1('POST', '/v1/keys', keyA, { mode: 'live' });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: { code: 'live_key_required', message: 'Only a live key can create a live key' } });
    expect(await sql`select * from api_keys where tenant_id = ${tenantA} and mode = 'live'`).toHaveLength(0);
    expect((await v1('DELETE', '/v1/tenant', keyA, { confirm: 'DELETE' })).status).toBe(403);
  });

  it('a test key cannot revoke a live key (403), but may revoke a test key; a live key may revoke both', async () => {
    const live = await liveKey(tenantA);
    const { data } = (await (await v1('GET', '/v1/keys', keyA)).json()) as { data: Key[] };
    const liveId = data.find((k) => k.mode === 'live')!.id;
    const res = await v1('DELETE', `/v1/keys/${liveId}`, keyA);
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: { code: 'live_key_required' } });
    expect((await v1('GET', '/v1/webinars', live)).status).toBe(200);
    const t = (await (await v1('POST', '/v1/keys', keyA, {})).json()) as Key;
    expect((await v1('DELETE', `/v1/keys/${t.id}`, keyA)).status).toBe(200);
    const t2 = (await (await v1('POST', '/v1/keys', keyA, {})).json()) as Key;
    expect((await v1('DELETE', `/v1/keys/${t2.id}`, live)).status).toBe(200);
    expect((await v1('DELETE', `/v1/keys/${liveId}`, live)).status).toBe(200);
  });

  it('a session started with a test key mints test keys and cannot mint or revoke live ones', async () => {
    await liveKey(tenantA);
    const b = await loginWithKey(keyA);
    const created = await b.api('POST', '/app/api/v1/keys', { label: 'From app' });
    expect(created.status).toBe(201);
    expect(((await created.json()) as Key).api_key).toMatch(/^wc_test_/);
    expect((await b.api('POST', '/app/api/v1/keys', { mode: 'live' })).status).toBe(403);
    const { data } = (await (await b.api('GET', '/app/api/v1/keys')).json()) as { data: Key[] };
    expect((await b.api('DELETE', `/app/api/v1/keys/${data.find((k) => k.mode === 'live')!.id}`)).status).toBe(403);
  });

  it('a session started with a live key or a magic link mints live keys', async () => {
    const byLink = await loginWithLink();
    const res = await byLink.api('POST', '/app/api/v1/keys', {});
    expect(res.status).toBe(201);
    expect(((await res.json()) as Key).api_key).toMatch(/^wc_live_/);
    // A live session still cannot end the account: DELETE /v1/tenant is not in the proxy allowlist.
    expect((await byLink.api('DELETE', '/app/api/v1/tenant', { confirm: 'DELETE' })).status).toBe(404);
    expect((await sql`select deletion_requested_at from tenants where id = ${tenantA}`)[0]!.deletion_requested_at).toBeNull();
    const byLive = await loginWithKey(await liveKey(tenantA));
    expect(((await (await byLive.api('POST', '/app/api/v1/keys', {})).json()) as Key).mode).toBe('live');
  });

  it('creates a key with an empty body (the body is optional), and still refuses invalid JSON', async () => {
    const res = await app.request('/v1/keys', { method: 'POST', headers: { Authorization: `Bearer ${await liveKey(tenantA)}` } });
    expect(res.status).toBe(201);
    expect(((await res.json()) as Key).mode).toBe('live');
    const bad = await app.request('/v1/keys', { method: 'POST', headers: { Authorization: `Bearer ${keyA}`, 'Content-Type': 'application/json' }, body: '{nope' });
    expect(bad.status).toBe(400);
    const labeled = await v1('POST', '/v1/keys', keyA, { label: 'CI', mode: 'test' });
    expect(await labeled.json()).toMatchObject({ label: 'CI', mode: 'test' });
  });

  it('rejects unknown fields on create (strict)', async () => {
    const res = await v1('POST', '/v1/keys', keyA, { label: 'x', role: 'admin' });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: { details: { unknown_fields: ['role'] } } });
  });

  it('revokes a key, after which it stops working on /v1', async () => {
    const k = (await (await v1('POST', '/v1/keys', keyA, {})).json()) as Key;
    const res = await v1('DELETE', `/v1/keys/${k.id}`, keyA);
    expect(res.status).toBe(200);
    expect(((await res.json()) as Key).revoked_at).not.toBeNull();
    expect((await v1('GET', '/v1/webinars', k.api_key!)).status).toBe(401);
    expect((await v1('GET', '/v1/webinars', keyA)).status).toBe(200);
  });

  it('tenant B cannot revoke or see a key of tenant A (404)', async () => {
    const { data } = (await (await v1('GET', '/v1/keys', keyA)).json()) as { data: Key[] };
    expect((await v1('DELETE', `/v1/keys/${data[0]!.id}`, keyB)).status).toBe(404);
    expect((await v1('GET', '/v1/webinars', keyA)).status).toBe(200);
    const listB = (await (await v1('GET', '/v1/keys', keyB)).json()) as { data: Key[] };
    expect(listB.data.map((k) => k.id)).not.toContain(data[0]!.id);
  });

  it('answers 404 for a key id that is not a UUID', async () => {
    expect((await v1('DELETE', '/v1/keys/not-a-uuid', keyA)).status).toBe(404);
  });

  it('works from the app through the proxy for the session tenant', async () => {
    const b = await loginWithKey(keyA);
    const created = await b.api('POST', '/app/api/v1/keys', { label: 'From app' });
    expect(created.status).toBe(201);
    const k = (await created.json()) as Key;
    expect((await b.api('DELETE', `/app/api/v1/keys/${k.id}`)).status).toBe(200);
    expect((await v1('GET', '/v1/webinars', k.api_key!)).status).toBe(401);
  });
});

// ---------- PATCH /v1/webinars/:id (wider body) ----------

describe('PATCH /v1/webinars/:id', () => {
  it('changes title, start, duration and max viewers', async () => {
    const w = await newWebinar(keyA);
    const res = await v1('PATCH', `/v1/webinars/${w.id}`, keyA, { title: 'New title', starts_at: '2026-12-11T09:00:00Z', duration_min: 45, max_viewers: 20 });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ title: 'New title', starts_at: '2026-12-11T09:00:00.000Z', duration_min: 45, max_viewers: 20 });
  });

  it('keeps fields that are left out', async () => {
    const w = await newWebinar(keyA, 'Keep me');
    const u = (await (await v1('PATCH', `/v1/webinars/${w.id}`, keyA, { duration_min: 90 })).json()) as { title: string; duration_min: number };
    expect([u.title, u.duration_min]).toEqual(['Keep me', 90]);
  });

  it('refuses an empty body', async () => {
    const w = await newWebinar(keyA);
    expect((await v1('PATCH', `/v1/webinars/${w.id}`, keyA, {})).status).toBe(400);
  });
});

// ---------- tenant isolation and auth of every /app page ----------

const PAGES = ['', '/page', '/registrants', '/registrants.csv', '/results', '/studio'];

describe('tenant isolation of /app', () => {
  it('the owner can open every webinar page (control)', async () => {
    const w = await newWebinar(keyA, 'Owned by A');
    const a = await loginWithKey(keyA);
    for (const p of PAGES) expect([p, (await a.get(`/app/webinars/${w.id}${p}`)).status]).toEqual([p, 200]);
    expect((await a.api('POST', `/app/webinars/${w.id}/preview`, { title: 'Draft' })).status).toBe(200);
    expect((await a.get(`/app/api/v1/webinars/${w.id}`)).status).toBe(200);
  });

  it('tenant B gets 404 on every webinar page of tenant A', async () => {
    const w = await newWebinar(keyA, 'Secret A webinar');
    const b = await loginWithKey(keyB);
    for (const p of PAGES) {
      const res = await b.get(`/app/webinars/${w.id}${p}`);
      expect([p, res.status]).toEqual([p, 404]);
      expect(await res.text()).not.toContain('Secret A webinar');
    }
  });

  it('the preview honours the badge: hidden for pro with hide_badge, shown for starter', async () => {
    const w = await newWebinar(keyA);
    const a = await loginWithKey(keyA);
    await sql`update tenants set plan = 'pro', hide_badge = true where id = ${tenantA}`;
    const hidden = await (await a.api('POST', `/app/webinars/${w.id}/preview`, { title: 'Draft' })).text();
    expect(hidden).not.toContain('utm_source=badge');
    await sql`update tenants set plan = 'starter' where id = ${tenantA}`;
    const shown = await (await a.api('POST', `/app/webinars/${w.id}/preview`, { title: 'Draft' })).text();
    expect(shown).toContain('utm_source=badge');
  });

  it('tenant B gets 404 on the preview of tenant A', async () => {
    const w = await newWebinar(keyA, 'Secret A webinar');
    const b = await loginWithKey(keyB);
    const res = await b.api('POST', `/app/webinars/${w.id}/preview`, { title: 'Draft' });
    expect(res.status).toBe(404);
    expect(await res.text()).not.toContain('Secret A webinar');
  });

  it('tenant B gets 404 through the API proxy and changes nothing of tenant A', async () => {
    const w = await newWebinar(keyA, 'Secret A webinar');
    const b = await loginWithKey(keyB);
    expect((await b.get(`/app/api/v1/webinars/${w.id}`)).status).toBe(404);
    expect((await b.api('PATCH', `/app/api/v1/webinars/${w.id}`, { title: 'Hijacked' })).status).toBe(404);
    expect((await b.api('PATCH', `/app/api/v1/webinars/${w.id}/page`, { title: 'Hijacked' })).status).toBe(404);
    expect((await b.api('POST', `/app/api/v1/webinars/${w.id}/end`)).status).toBe(404);
    expect((await sql`select title, status from webinars where id = ${w.id}`)[0]).toEqual({ title: 'Secret A webinar', status: 'scheduled' });
  });

  it('the dashboard lists only the own tenant webinars', async () => {
    await newWebinar(keyA, 'Secret A webinar');
    await newWebinar(keyB, 'Visible B webinar');
    const html = await (await (await loginWithKey(keyB)).get('/app')).text();
    expect(html).toContain('Visible B webinar');
    expect(html).not.toContain('Secret A webinar');
  });

  it('the account page shows only the own tenant keys', async () => {
    const html = await (await (await loginWithKey(keyB)).get('/app/account')).text();
    expect(html).toContain(keyB.slice(-4));
    expect(html).not.toContain(`...${keyA.slice(-4)}`);
  });

  it('a session of a canceled tenant no longer opens pages', async () => {
    const a = await loginWithKey(keyA);
    await sql`update tenants set billing_status = 'canceled' where id = ${tenantA}`;
    expect((await a.get('/app')).status).toBe(302);
  });
});

describe('unauthenticated /app', () => {
  it('redirects every page to /app/login', async () => {
    const w = await newWebinar(keyA);
    const anon = browser();
    for (const p of ['/app', '/app/account', ...PAGES.map((x) => `/app/webinars/${w.id}${x}`)]) {
      const res = await anon.get(p);
      expect([p, res.status, res.headers.get('Location')]).toEqual([p, 302, '/app/login']);
    }
  });

  it('answers 401 JSON on the API proxy and the preview', async () => {
    const w = await newWebinar(keyA);
    const anon = browser();
    expect((await anon.get('/app/api/v1/webinars')).status).toBe(401);
    expect((await anon.api('POST', `/app/webinars/${w.id}/preview`, { title: 'x' })).status).toBe(401);
  });

  it('a forged session cookie does not log in', async () => {
    const res = await app.request('/app', { headers: { Cookie: `${SESSION_COOKIE}=${'A'.repeat(43)}` } });
    expect(res.status).toBe(302);
  });
});

describe('API proxy allowlist', () => {
  it('refuses routes that are not on the list, even for the own webinar', async () => {
    const w = await newWebinar(keyA);
    const a = await loginWithKey(keyA);
    expect((await a.get(`/app/api/v1/webinars/${w.id}/registrations`)).status).toBe(404);
    expect((await a.api('POST', `/app/api/v1/webinars/${w.id}/registrations`, { email: 'x@y.example', name: 'X' })).status).toBe(404);
    expect((await a.api('POST', `/app/api/v1/webinars/${w.id}/join`, { role: 'host' })).status).toBe(404);
    expect((await a.api('POST', '/app/api/v1/billing/refund')).status).toBe(404);
    expect(await sql`select * from registrations`).toHaveLength(0);
  });

  it('refuses an encoded backslash traversal past the allowlist', async () => {
    const w = await newWebinar(keyA);
    const a = await loginWithKey(keyA);
    const sneaky = `/app/api/v1/webinars/%5C..%5C..%5C..%5Cv1%5Cwebinars%5C${w.id}%5Cregistrations`;
    expect((await a.get(sneaky)).status).toBe(404);
    expect((await a.api('PATCH', `/app/api/v1/webinars/%5C..%5C..%5Cv1%5Cembed`, { allowed_origins: ['https://evil.example'] })).status).toBe(404);
    expect((await a.get(`/app/api/v1/webinars/${w.id}%2F..`)).status).toBe(404);
    expect((await a.get(`/app/api/v1/webinars/${w.id}`)).status).toBe(200); // control
  });

  it('passes listed routes for the session tenant', async () => {
    const a = await loginWithKey(keyA);
    const res = await a.api('POST', '/app/api/v1/webinars', { title: 'Via app', starts_at: '2026-12-10T15:00:00Z', duration_min: 30, max_viewers: 10 });
    expect(res.status).toBe(201);
    expect(((await res.json()) as { tenant_id: string }).tenant_id).toBe(tenantA);
  });

  it('keeps strict validation through the proxy', async () => {
    const a = await loginWithKey(keyA);
    const res = await a.api('POST', '/app/api/v1/webinars', { title: 'Via app', starts_at: '2026-12-10T15:00:00Z', duration_min: 30, max_viewers: 10, tenant_id: tenantB });
    expect(res.status).toBe(400);
    expect(await sql`select * from webinars`).toHaveLength(0);
  });

  it('refuses max_viewers above the plan cap on create and edit (starter: 20)', async () => {
    await sql`update tenants set plan = 'starter' where id = ${tenantA}`;
    const w = await newWebinar(keyA);
    const a = await loginWithKey(keyA);
    const res = await a.api('POST', '/app/api/v1/webinars', { title: 'Big', starts_at: '2026-12-10T15:00:00Z', duration_min: 30, max_viewers: 21 });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: { code: 'invalid_request', message: HOST_COPY.en.over_plan.replace('{n}', '20'), details: { fieldErrors: { max_viewers: [expect.any(String)] } } } });
    const patch = await a.api('PATCH', `/app/api/v1/webinars/${w.id}`, { max_viewers: 21 });
    expect(patch.status).toBe(400);
    expect(await patch.json()).toMatchObject({ error: { code: 'invalid_request', message: HOST_COPY.en.over_plan.replace('{n}', '20'), details: { fieldErrors: { max_viewers: [expect.any(String)] } } } });
    expect((await a.api('PATCH', `/app/api/v1/webinars/${w.id}`, { max_viewers: 20 })).status).toBe(200);
  });

  it('lets an edit keep or lower max_viewers that is already above the cap, but not raise it', async () => {
    // Above the cap only after a downgrade: made on pro (100), then the tenant moved to starter (20).
    await sql`update tenants set plan = 'pro' where id = ${tenantA}`;
    const res = await v1('POST', '/v1/webinars', keyA, { title: 'Big via API', starts_at: '2026-12-10T15:00:00Z', duration_min: 60, max_viewers: 80 });
    const w = (await res.json()) as { id: string };
    await sql`update tenants set plan = 'starter' where id = ${tenantA}`;
    const a = await loginWithKey(keyA);
    expect((await a.api('PATCH', `/app/api/v1/webinars/${w.id}`, { title: 'Renamed' })).status).toBe(200);
    expect((await a.api('PATCH', `/app/api/v1/webinars/${w.id}`, { title: 'Again', max_viewers: 80 })).status).toBe(200);
    expect((await a.api('PATCH', `/app/api/v1/webinars/${w.id}`, { max_viewers: 50 })).status).toBe(200);
    expect((await a.api('PATCH', `/app/api/v1/webinars/${w.id}`, { max_viewers: 51 })).status).toBe(400);
    expect((await sql<{ title: string; max_viewers: number }[]>`select title, max_viewers from webinars where id = ${w.id}`)[0]).toEqual({ title: 'Again', max_viewers: 50 });
  });
});

describe('studio page', () => {
  it('shows ended only for an ended webinar', async () => {
    const w = await newWebinar(keyA);
    await sql`update webinars set status = 'ended' where id = ${w.id}`;
    const html = await (await (await loginWithKey(keyA)).get(`/app/webinars/${w.id}/studio`)).text();
    expect(html).toContain(HOST_COPY.en.studio_ended);
    expect(html).not.toContain('data-token=');
  });

  it('shows a connection error with a retry link, not ended, when the host join fails otherwise', async () => {
    const w = await newWebinar(keyA);
    await sql`update tenants set name = ' ' where id = ${tenantA}`; // a blank host name: the join answers 400
    const html = await (await (await loginWithKey(keyA)).get(`/app/webinars/${w.id}/studio`)).text();
    expect(html).not.toContain(HOST_COPY.en.studio_ended);
    expect(html).toContain(HOST_COPY.en.conn_error);
    expect(html).toContain(`href="/app/webinars/${w.id}/studio"`);
  });

  it('gets a host token for a scheduled webinar (control)', async () => {
    const w = await newWebinar(keyA);
    expect(await (await (await loginWithKey(keyA)).get(`/app/webinars/${w.id}/studio`)).text()).toMatch(/data-token="[^"]+"/);
  });

  it('before going live: Allow camera and microphone is the main action, the pill matches the stage', async () => {
    const w = await newWebinar(keyA);
    await sql`update webinars set status = 'live' where id = ${w.id}`; // room open, host not broadcasting yet
    const html = await (await (await loginWithKey(keyA)).get(`/app/webinars/${w.id}/studio`)).text();
    expect(html).toContain(`<button type="button" class="btn btn--call" data-act="allow">${HOST_COPY.en.allow_devices}</button>`);
    expect(html).toContain(`<button type="button" class="btn" data-act="live" disabled>${HOST_COPY.en.go_live}</button>`);
    expect(html).toContain(`<span class="status status--scheduled" data-studio-status>${HOST_COPY.en.status_off_air}</span>`);
    expect(html).not.toContain('status--live');
    expect(html).toContain(HOST_COPY.en.not_live);
  });
});

describe('webinar head and plan hint', () => {
  it('heads every webinar tab with the webinar title, not the registration page title', async () => {
    const w = await newWebinar(keyA, 'Internal title');
    expect((await v1('PATCH', `/v1/webinars/${w.id}/page`, keyA, { title: 'Page headline' })).status).toBe(200);
    const a = await loginWithKey(keyA);
    expect(await (await a.get(`/app/webinars/${w.id}`)).text()).toContain('<h1>Internal title</h1>');
    expect(await (await a.get('/app')).text()).toContain('<strong>Internal title</strong>');
  });

  it('formats the plan cap per language', async () => {
    const w = await newWebinar(keyA);
    const a = await loginWithKey(keyA);
    const en = await (await a.get(`/app/webinars/${w.id}`)).text();
    const n = Number(en.match(/Your plan allows up to ([\d,]+)\./)![1]!.replace(/,/g, ''));
    expect(en).toContain(`Your plan allows up to ${new Intl.NumberFormat('en').format(n)}.`);
    await a.post('/app/lang', { lang: 'nl', back: `/app/webinars/${w.id}` });
    expect(await (await a.get(`/app/webinars/${w.id}`)).text()).toContain(`maximaal ${new Intl.NumberFormat('nl').format(n)} toe.`);
  });
});

describe('developer test page', () => {
  it('is gone: hosts use the studio in /app', async () => {
    expect((await app.request('/join.html')).status).toBe(404);
  });
});

// ---------- CSV export ----------

describe('registrants CSV', () => {
  it('defuses spreadsheet formulas in cells', () => {
    expect(csvCell('=HYPERLINK("http://evil")')).toBe(`"'=HYPERLINK(""http://evil"")"`);
    expect(csvCell('+1')).toBe(`"'+1"`);
    expect(csvCell('-1')).toBe(`"'-1"`);
    expect(csvCell('@SUM(A1)')).toBe(`"'@SUM(A1)"`);
    expect(csvCell('\t=1')).toBe(`"'\t=1"`);
    expect(csvCell('Ann')).toBe('"Ann"');
  });

  it('exports a formula-named registrant as text', async () => {
    const w = await newWebinar(keyA);
    expect((await v1('POST', `/v1/webinars/${w.id}/registrations`, keyA, { email: 'eve@x.example', name: '=cmd|"/c calc"!A1' })).status).toBe(201);
    const res = await (await loginWithKey(keyA)).get(`/app/webinars/${w.id}/registrants.csv`);
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toMatch(/^text\/csv/);
    const csv = await res.text();
    expect(csv).toContain(`"'=cmd|""/c calc""!A1"`);
    expect(csv).not.toMatch(/(^|,)"=/m);
  });
});

// ---------- chat helper (public/assets/chat.js) ----------

describe('page editor time zone (public/assets/app.js)', () => {
  // A minimal DOM: only what app.js touches on the page editor. The preview call is captured from fetch.
  const run = async (tzValue: string, browserTz: string) => {
    const el = (props: Record<string, unknown> = {}) => ({ dataset: {}, value: '', type: 'text', classList: { add() {}, remove() {} },
      hasAttribute: () => false, addEventListener() {}, querySelector: () => null, querySelectorAll: () => [], ...props });
    const tz = el({ value: tzValue, dataset: { page: 'timezone' } });
    const title = el({ value: 'Demo', dataset: { page: 'title' } });
    const form = el({ querySelector: (q: string) => (q === '[data-page="timezone"]' ? tz : el()), querySelectorAll: (q: string) => (q === '[data-page]' ? [tz, title] : []) });
    const editor = el({ dataset: { id: 'w1' }, querySelector: (q: string) => (q === 'form' ? form : el()) });
    const posted: { url: string; body: Record<string, unknown> }[] = [];
    const RealDTF = Intl.DateTimeFormat;
    const ctx: Record<string, unknown> = {
      document: { querySelector: () => null, querySelectorAll: () => [], getElementById: (id: string) => (id === 'page-editor' ? editor : null), documentElement: { lang: 'en' } },
      window: {}, setTimeout, clearTimeout, JSON,
      Intl: { DateTimeFormat: () => ({ resolvedOptions: () => ({ ...new RealDTF().resolvedOptions(), timeZone: browserTz }) }) },
      fetch: async (url: string, init: { body: string }) => { posted.push({ url, body: JSON.parse(init.body) as Record<string, unknown> }); return new Response('<p>ok</p>'); },
    };
    runInNewContext(readFileSync('public/assets/app.js', 'utf8'), ctx);
    await new Promise((r) => setTimeout(r, 0));
    return { field: tz.value, preview: posted.find((x) => x.url.endsWith('/preview'))?.body };
  };

  it('an empty time zone is filled with the browser zone, and the preview uses it', async () => {
    const r = await run('', 'Europe/Amsterdam');
    expect(r.field).toBe('Europe/Amsterdam');
    expect(r.preview?.timezone).toBe('Europe/Amsterdam');
  });
  it('a saved time zone is kept', async () => {
    const r = await run('America/New_York', 'Europe/Amsterdam');
    expect(r.field).toBe('America/New_York');
    expect(r.preview?.timezone).toBe('America/New_York');
  });
});

describe('chat helper', () => {
  type Chat = {
    MAX: number; escapeHtml: (s: unknown) => string; clean: (s: unknown) => string; senderName: (p: unknown) => string; parse: (p: string | Uint8Array) => unknown;
    encode: (m: unknown) => Uint8Array; messageHtml: (m: Record<string, unknown>, o: Record<string, unknown>) => string;
  };
  const ctx: Record<string, unknown> = { TextEncoder, TextDecoder };
  runInNewContext(readFileSync('public/assets/chat.js', 'utf8'), ctx);
  const chat = ctx.WcChat as Chat;
  const plain = (v: unknown) => JSON.parse(JSON.stringify(v)) as unknown; // objects from the vm realm, compared by value

  it('escapes a script tag', () => {
    expect(chat.escapeHtml('<script>alert(1)</script>')).toBe('&lt;script&gt;alert(1)&lt;/script&gt;');
  });
  it('escapes quotes, backtick and ampersand', () => {
    expect(chat.escapeHtml(`"a" 'b' \`c\` &`)).toBe('&quot;a&quot; &#39;b&#39; &#96;c&#96; &amp;');
  });
  it('escapes an existing entity again instead of trusting it', () => {
    expect(chat.escapeHtml('&lt;')).toBe('&amp;lt;');
  });
  it('turns null and numbers into safe strings', () => {
    expect([chat.escapeHtml(null), chat.escapeHtml(undefined), chat.escapeHtml(5)]).toEqual(['', '', '5']);
  });

  it('parses a valid message', () => {
    expect(plain(chat.parse(JSON.stringify({ t: 'msg', id: 'abc123def456', text: 'Hello' })))).toEqual({ t: 'msg', id: 'abc123def456', text: 'Hello' });
  });
  it('parses a valid message from bytes', () => {
    expect(plain(chat.parse(new TextEncoder().encode(JSON.stringify({ t: 'msg', id: 'abc123def456', text: 'Hi' }))))).toEqual({ t: 'msg', id: 'abc123def456', text: 'Hi' });
  });
  it('parses a valid hide', () => {
    expect(plain(chat.parse(JSON.stringify({ t: 'hide', key: 'viewer:x|abc123def456' })))).toEqual({ t: 'hide', key: 'viewer:x|abc123def456' });
  });
  it('drops any name or extra field in the message body', () => {
    expect(plain(chat.parse(JSON.stringify({ t: 'msg', id: 'abc123def456', text: 'x', name: 'CEO', host: true })))).toEqual({ t: 'msg', id: 'abc123def456', text: 'x' });
  });
  it('rejects a message over 500 characters and accepts exactly 500', () => {
    expect(chat.parse(JSON.stringify({ t: 'msg', id: 'abc123def456', text: 'a'.repeat(501) }))).toBeNull();
    expect((chat.parse(JSON.stringify({ t: 'msg', id: 'abc123def456', text: 'a'.repeat(500) })) as { text: string }).text).toHaveLength(500);
  });
  it('rejects a bad id', () => {
    for (const id of ['short', 'has space 123', '../../etc/pw', 'a'.repeat(17), 42]) {
      expect(chat.parse(JSON.stringify({ t: 'msg', id, text: 'x' }))).toBeNull();
    }
  });
  it('rejects non-JSON and other shapes', () => {
    for (const p of ['not json', '"string"', 'null', '[]', JSON.stringify({ t: 'other' }), JSON.stringify({ t: 'msg', id: 'abc123def456', text: 5 }), JSON.stringify({ t: 'hide', key: 'k'.repeat(301) })]) {
      expect(chat.parse(p)).toBeNull();
    }
  });
  it('rejects a message that is empty after cleaning', () => {
    expect(chat.parse(JSON.stringify({ t: 'msg', id: 'abc123def456', text: ' \u0000\u0007 ' }))).toBeNull();
  });

  it('strips control and bidi characters and trims', () => {
    expect(chat.clean('  hi\u0000\u0007\u001B\u007F there‮⁦  ')).toBe('hi there');
  });
  it('keeps newlines and tabs inside the text', () => {
    expect(chat.clean('a\nb\tc')).toBe('a\nb\tc');
  });
  it('cuts text to 500 characters', () => {
    expect(chat.clean('b'.repeat(600))).toHaveLength(chat.MAX);
  });
  it('returns an empty string for non-strings', () => {
    expect([chat.clean(undefined), chat.clean(42)]).toEqual(['', '']);
  });

  it('cleans the sender name: no control or bidi characters, one line, max 80 characters', () => {
    expect(chat.senderName({ name: '  Ann\u202E\u0007 de\nVries  ' })).toBe('Ann de Vries');
    expect(chat.senderName({ name: 'x'.repeat(200) })).toHaveLength(80);
  });
  it('falls back to viewer for an empty or missing sender name', () => {
    for (const p of [{ name: '' }, { name: ' \u202E\u0000 ' }, {}, { name: 42 }, null]) expect(chat.senderName(p)).toBe('viewer');
  });

  it('renders name, text and hide key escaped', () => {
    const out = chat.messageHtml({ key: 'v"><img src=x>', name: '<b>Eve</b>', text: '<img src=x onerror=alert(1)>', host: false }, { isHost: true, hideLabel: 'Hide' });
    expect(out).not.toMatch(/<img|<b>/);
    expect(out).toContain('&lt;b&gt;Eve&lt;/b&gt;');
    expect(out).toContain('data-hide="v&quot;&gt;&lt;img src=x&gt;"');
  });
});

// ---------- billing on the account page ----------

describe('billing on the account page', () => {
  const stripeTenant = (status = 'active', pastDueSince: Date | null = null) => sql`
    update tenants set plan = 'pro', billing_status = ${status}, stripe_customer_id = 'cus_testA', paid_at = ${clock}, past_due_since = ${pastDueSince}
    where id = ${tenantA}`;
  const portalCalls = () => stripeCalls.filter((c) => c.route === 'POST /v1/billing_portal/sessions');

  it('shows the portal form for a Stripe tenant and not for a manual one', async () => {
    await stripeTenant();
    const html = await (await (await loginWithKey(keyA)).get('/app/settings/billing')).text();
    expect(html).toMatch(/<form method="post" action="\/app\/billing\/portal"[^>]*><input type="hidden" name="_csrf" value="[^"]+">/);
    expect(html).toContain(HOST_COPY.en.billing_manage);
    expect(html).toContain(HOST_COPY.en.bs_active);
    expect(html).not.toContain('id="billing-notice"');
    const manual = await (await (await loginWithKey(keyB)).get('/app/settings/billing')).text();
    expect(manual).not.toContain('/app/billing/portal');
    expect(manual).toContain(HOST_COPY.en.billing_manual_hint);
  });

  it('POST /app/billing/portal with CSRF sends a 303 to the Stripe portal, which returns to /app/account', async () => {
    await stripeTenant();
    const a = await loginWithKey(keyA);
    const res = await a.post('/app/billing/portal');
    expect(res.status).toBe(303);
    expect(res.headers.get('Location')).toBe(PORTAL_URL);
    expect(portalCalls()).toHaveLength(1);
    expect(portalCalls()[0]!.body.get('customer')).toBe('cus_testA');
    expect(portalCalls()[0]!.body.get('return_url')).toBe(`${BASE}/app/settings/billing`);
  });

  it('refuses the portal POST without the CSRF token (403) and calls no Stripe', async () => {
    await stripeTenant();
    const a = await loginWithKey(keyA);
    expect((await a.req('POST', '/app/billing/portal', { form: {} })).status).toBe(403);
    expect((await a.req('POST', '/app/billing/portal', { form: { _csrf: 'wrong' } })).status).toBe(403);
    expect(portalCalls()).toHaveLength(0);
  });

  it('sends a logged-out POST to the login page', async () => {
    const b = browser();
    const res = await b.post('/app/billing/portal');
    expect(res.status).toBe(302);
    expect(res.headers.get('Location')).toBe('/app/login');
  });

  it('a manual tenant gets a message page with a way back, and Stripe is not called', async () => {
    const a = await loginWithKey(keyB);
    const res = await a.post('/app/billing/portal');
    expect(res.status).toBe(409);
    const html = await res.text();
    expect(html).toContain(HOST_COPY.en.portal_manual_title);
    expect(html).toContain('href="/app/settings/billing"');
    expect(portalCalls()).toHaveLength(0);
  });

  it('shows a try-again page when Stripe fails (502), in the user language', async () => {
    await stripeTenant();
    portalDown = true;
    const a = await loginWithKey(keyA);
    await a.post('/app/lang', { lang: 'nl', back: '/app/account' });
    const res = await a.post('/app/billing/portal');
    expect(res.status).toBe(502);
    const html = await res.text();
    expect(html).toContain(HOST_COPY.nl.portal_down_title);
    expect(html).toContain(HOST_COPY.nl.back_account);
  });

  it('a past_due tenant beyond the grace can still log in by mail link, sees the payment notice and reaches the portal', async () => {
    await stripeTenant('past_due', new Date(clock.getTime() - 10 * 86_400_000));
    const b = browser();
    const token = await requestLink(b);
    expect((await b.post(`/app/auth/${token}`)).status).toBe(303);
    const html = await (await b.get('/app/settings/billing')).text();
    expect(html).toContain('id="billing-notice"');
    expect(html).toContain(HOST_COPY.en.billing_notice_paused);
    expect(html).toContain(HOST_COPY.en.bs_past_due);
    const res = await b.post('/app/billing/portal');
    expect(res.status).toBe(303);
    expect(res.headers.get('Location')).toBe(PORTAL_URL);
  });

  it('a past_due tenant inside the grace and a trialing tenant see their own notice', async () => {
    await stripeTenant('past_due', new Date(clock.getTime() - 86_400_000));
    const a = await loginWithKey(keyA);
    expect(await (await a.get('/app/account')).text()).toContain(HOST_COPY.en.billing_notice_past_due);
    await sql`update tenants set billing_status = 'trialing', past_due_since = null where id = ${tenantA}`;
    expect(await (await a.get('/app/account')).text()).toContain(HOST_COPY.en.billing_notice_trialing);
  });
});

// ---------- billing gate (402) and deletion freeze (410) on the app and on /v1 ----------

describe('gates for a gated or deletion-marked tenant', () => {
  const gate = () => sql`update tenants set plan = 'pro', billing_status = 'unpaid', past_due_since = ${new Date(clock.getTime() - 30 * 86_400_000)} where id = ${tenantA}`;
  const keyIdOf = async (key: string) => (await sql<{ id: string }[]>`select id from api_keys where key_hash = ${hashKey(key)}`)[0]!.id;

  it('an unpaid tenant gets 402 on POST /app/api/v1/webinars while GET still works', async () => {
    await newWebinar(keyA, 'Before');
    await gate();
    const a = await loginWithKey(keyA);
    const res = await a.api('POST', '/app/api/v1/webinars', { title: 'x', starts_at: '2026-12-10T15:00:00Z', duration_min: 60, max_viewers: 30 });
    expect(res.status).toBe(402);
    expect(await res.json()).toMatchObject({ error: { code: 'billing_inactive' } });
    const list = await a.api('GET', '/app/api/v1/webinars');
    expect(list.status).toBe(200);
    expect(((await list.json()) as { data: unknown[] }).data).toHaveLength(1);
  });

  it('an unpaid tenant can still revoke a key (DELETE /v1/keys/:id passes the billing gate), but not create one', async () => {
    const live = await liveKey(tenantA);
    const other = await liveKey(tenantA);
    await gate();
    expect((await v1('POST', '/v1/keys', live, {})).status).toBe(402);
    expect((await v1('DELETE', `/v1/keys/${await keyIdOf(other)}`, live)).status).toBe(200);
    expect((await v1('GET', '/v1/webinars', other)).status).toBe(401);
  });

  it('an unpaid tenant can end its live webinar, through /v1 and through the app', async () => {
    const w1 = await newWebinar(keyA, 'Live one');
    const w2 = await newWebinar(keyA, 'Live two');
    await sql`update webinars set status = 'live' where tenant_id = ${tenantA}`;
    await gate();
    const res = await v1('POST', `/v1/webinars/${w1.id}/end`, keyA);
    expect(res.status).toBe(200);
    const a = await loginWithKey(keyA);
    expect((await a.api('POST', `/app/api/v1/webinars/${w2.id}/end`)).status).toBe(200);
    expect((await sql`select status from webinars where tenant_id = ${tenantA}`).map((r) => r.status)).toEqual(['ended', 'ended']);
  });

  it('a tenant marked for deletion can still revoke a key (passes the 410 freeze), and nothing else writes', async () => {
    const live = await liveKey(tenantA);
    const leaked = await liveKey(tenantA);
    expect((await v1('DELETE', '/v1/tenant', live, { confirm: 'DELETE' })).status).toBe(202);
    expect((await v1('POST', '/v1/keys', live, {})).status).toBe(410);
    expect((await v1('DELETE', `/v1/keys/${await keyIdOf(leaked)}`, live)).status).toBe(200);
    expect((await v1('GET', '/v1/tenant/export', leaked)).status).toBe(401);
  });

  it('a tenant marked for deletion: its sessions are revoked and refused, and an in-process /v1 call answers 410', async () => {
    const live = await liveKey(tenantA);
    const a = await loginWithLink();
    expect((await a.api('GET', '/app/api/v1/webinars')).status).toBe(200);
    expect((await v1('DELETE', '/v1/tenant', live, { confirm: 'DELETE' })).status).toBe(202);
    expect(await sql`select * from app_sessions where tenant_id = ${tenantA} and revoked_at is null`).toHaveLength(0);
    expect((await a.api('GET', '/app/api/v1/webinars')).status).toBe(401);
    // Even a session row that is still open would hit the freeze on the in-process path.
    const res = await app.fetch(new Request('http://in-process/v1/webinars'), { [INTERNAL_TENANT]: tenantA, [INTERNAL_KEY_MODE]: 'live' } as never);
    expect(res.status).toBe(410);
    expect(await res.json()).toMatchObject({ error: { code: 'tenant_deleted' } });
  });
});

// ---------- no legal pages ----------

// Legal texts belong to whoever runs the install: the app ships none and links none (README, "Legal pages").
describe('legal pages', () => {
  it('are not served and not linked from the app', async () => {
    expect((await app.request('/legal/privacy', { headers: { Accept: 'text/html' } })).status).toBe(404);
    expect(await (await browser().get('/app/login')).text()).not.toContain('/legal/');
  });
});

// ---------- copy rules ----------

describe('host app and account mail copy', () => {
  const DASHES = /[\u2013\u2014]/; // en and em dash
  it('has no en or em dashes, in en and nl', () => {
    const all = [HOST_COPY.en, HOST_COPY.nl, ACCOUNT_MAIL_COPY.en, ACCOUNT_MAIL_COPY.nl].flatMap((c) => Object.values(c) as string[]);
    expect(all.filter((s) => DASHES.test(s))).toEqual([]);
  });
  it('has the same keys in en and nl', () => {
    expect(Object.keys(HOST_COPY.nl).sort()).toEqual(Object.keys(HOST_COPY.en).sort());
    expect(Object.keys(ACCOUNT_MAIL_COPY.nl).sort()).toEqual(Object.keys(ACCOUNT_MAIL_COPY.en).sort());
  });
});
