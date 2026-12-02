import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp, type Config } from '../src/app.js';
import type { Sql } from '../src/db.js';
import { createTenant } from '../src/keys.js';
import { HOST_COPY } from '../src/host-copy.js';
import { MCP_URL } from '../src/host-views.js';
import { startDb } from './helpers/pglite.js';

// Host app v2: Emails tab (mail texts, preview, test to me), Overview setup checklist, registrant filter and detail,
// Connect your agent. Every new route: logged out, CSRF, and tenant isolation (host B never sees or edits host A's data).

const BASE = 'https://wc.example';
const cfg: Config = { livekitUrl: 'ws://127.0.0.1:1', livekitApiKey: 'devkey', livekitApiSecret: 'x'.repeat(32), publicUrl: BASE, trustProxy: true };
const clock = new Date('2026-12-01T10:00:00Z');
let db: Awaited<ReturnType<typeof startDb>>;
let sql: Sql;
let app: ReturnType<typeof createApp>;
let keyA: string, keyB: string, tenantA: string;

beforeAll(async () => {
  db = await startDb();
  sql = db.sql;
}, 60_000);
afterAll(async () => db.stop());
beforeEach(async () => {
  app = createApp(sql, cfg, { now: () => clock, rooms: { deleteRoom: async () => {} } });
  await sql`truncate tenants, events cascade`;
  ({ apiKey: keyA, tenantId: tenantA } = await createTenant(sql, 'Tenant A', 'test'));
  ({ apiKey: keyB } = await createTenant(sql, 'Tenant B', 'test'));
  await sql`update tenants set billing_email = 'host@a.example' where id = ${tenantA}`;
});

let ipSeq = 0;
function browser() {
  const ip = `10.30.${Math.floor(++ipSeq / 250) % 250}.${ipSeq % 250}`;
  const jar = new Map<string, string>();
  const req = async (method: string, path: string, o: { form?: Record<string, string>; json?: unknown; headers?: Record<string, string> } = {}) => {
    const headers: Record<string, string> = { 'X-Forwarded-For': ip, ...(jar.size ? { Cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; ') } : {}) };
    if (method !== 'GET') headers.Origin = 'http://localhost';
    let body: string | undefined;
    if (o.form) { headers['Content-Type'] = 'application/x-www-form-urlencoded'; body = new URLSearchParams(o.form).toString(); }
    if (o.json !== undefined) { headers['Content-Type'] = 'application/json'; body = JSON.stringify(o.json); }
    const res = await app.request(path, { method, headers: { ...headers, ...o.headers }, body });
    for (const c of res.headers.getSetCookie()) { const [pair] = c.split(';'); const [k, ...v] = pair!.split('='); jar.set(k!.trim(), v.join('=')); }
    return res;
  };
  const csrf = async () => {
    let res = await req('GET', '/app');
    if (res.status === 302) res = await req('GET', '/app/login');
    return (await res.text()).match(/<meta name="csrf-token" content="([^"]+)">/)![1]!;
  };
  return {
    get: (path: string) => req('GET', path),
    /** JSON call with the CSRF header, the way public/assets/app.js does it. */
    api: async (method: string, path: string, json?: unknown) => req(method, path, { json, headers: { 'X-CSRF-Token': await csrf() } }),
    /** JSON call without a CSRF token. */
    bare: (method: string, path: string, json?: unknown) => req(method, path, { json }),
    login: async (key: string) => {
      const res = await req('POST', '/app/login/key', { form: { _csrf: await csrf(), api_key: key } });
      expect(res.status).toBe(303);
    },
  };
}
const as = async (key: string) => { const b = browser(); await b.login(key); return b; };

const v1 = async (method: string, path: string, key: string, body?: unknown) => {
  const res = await app.request(path, { method, headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, json: await res.json().catch(() => null) as any };
};
const newWebinar = async (key: string, title = 'Close more deals') => {
  const r = await v1('POST', '/v1/webinars', key, { title, starts_at: '2026-12-10T15:00:00Z', duration_min: 60, max_viewers: 20 });
  expect(r.status).toBe(201);
  return r.json as { id: string; slug: string };
};
const register = async (key: string, id: string, email: string, name = 'Anna Visser') => {
  const r = await v1('POST', `/v1/webinars/${id}/registrations`, key, { email, name });
  expect(r.status).toBe(201);
  return r.json.id as string;
};

describe('Emails tab', () => {
  it('lists the four mails in send order with their defaults; logged out goes to the login', async () => {
    const w = await newWebinar(keyA);
    expect((await browser().get(`/app/webinars/${w.id}/emails`)).status).toBe(302);
    const a = await as(keyA);
    const res = await a.get(`/app/webinars/${w.id}/emails`);
    expect(res.status).toBe(200);
    const page = await res.text();
    const order = ['confirmation', 'reminder_24h', 'reminder_1h', 'live'].map((k) => page.indexOf(`data-kind="${k}"`));
    expect(order.every((i, n) => i > 0 && (n === 0 || i > order[n - 1]!))).toBe(true);
    expect(page).toContain(`placeholder="You&#39;re registered: {title}"`);
    expect(page).toContain(HOST_COPY.en.em_test);
    expect(page).toContain('aria-current="page">Emails<');
  });

  it('saves a text through the proxy, resets it with null, and the page editor no longer has mail fields', async () => {
    const w = await newWebinar(keyA);
    const a = await as(keyA);
    const r = await a.api('PATCH', `/app/api/v1/webinars/${w.id}/emails`, { reminder_1h: { subject: 'One hour, {first_name|friend}', intro: null } });
    expect(r.status).toBe(200);
    expect((await v1('GET', `/v1/webinars/${w.id}`, keyA)).json.page.mail).toEqual({ reminder_1h: { subject: 'One hour, {first_name|friend}' } });
    expect(await (await a.get(`/app/webinars/${w.id}/emails`)).text()).toContain('value="One hour, {first_name|friend}"');
    expect((await a.api('PATCH', `/app/api/v1/webinars/${w.id}/emails`, { reminder_1h: null })).status).toBe(200);
    expect((await v1('GET', `/v1/webinars/${w.id}`, keyA)).json.page.mail).toBeUndefined();
    expect(await (await a.get(`/app/webinars/${w.id}/page`)).text()).not.toContain('data-mail=');
  });

  it('refuses a save without the CSRF token', async () => {
    const w = await newWebinar(keyA);
    const a = await as(keyA);
    expect((await a.bare('PATCH', `/app/api/v1/webinars/${w.id}/emails`, { live: { subject: 'x' } })).status).toBe(403);
    expect((await a.bare('POST', `/app/api/v1/webinars/${w.id}/emails/test`, { kind: 'live' })).status).toBe(403);
    expect((await a.bare('POST', `/app/webinars/${w.id}/emails/preview`, { kind: 'live' })).status).toBe(403);
    expect((await v1('GET', `/v1/webinars/${w.id}`, keyA)).json.page.mail).toBeUndefined();
  });

  it('queues a test only to the account owner, at most 10 an hour', async () => {
    const w = await newWebinar(keyA);
    const a = await as(keyA);
    const r = await a.api('POST', `/app/api/v1/webinars/${w.id}/emails/test`, { kind: 'confirmation' });
    expect(r.status).toBe(202);
    expect((await r.json()).to).toBe('host@a.example');
    const rows = await sql`select to_email, meta from mail_outbox where kind = 'test'`;
    expect(rows).toEqual([{ to_email: 'host@a.example', meta: { webinar_id: w.id, kind: 'confirmation' } }]);
    for (let i = 0; i < 9; i++) await a.api('POST', `/app/api/v1/webinars/${w.id}/emails/test`, { kind: 'live' });
    expect((await a.api('POST', `/app/api/v1/webinars/${w.id}/emails/test`, { kind: 'live' })).status).toBe(429);
  });

  it('previews the real mail with the draft text and example values, without saving', async () => {
    const w = await newWebinar(keyA);
    const a = await as(keyA);
    const r = await a.api('POST', `/app/webinars/${w.id}/emails/preview`, { kind: 'reminder_24h', subject: 'Tomorrow, {first_name}!', intro: 'See you at {webinar_title}.' });
    expect(r.status).toBe(200);
    const j = await r.json();
    expect(j.subject).toBe('Tomorrow, Alex!');
    expect(j.html).toContain('See you at Close more deals.');
    expect((await v1('GET', `/v1/webinars/${w.id}`, keyA)).json.page.mail).toBeUndefined();
    // Same validation as PATCH /emails: an unknown merge field is refused.
    expect((await a.api('POST', `/app/webinars/${w.id}/emails/preview`, { kind: 'live', subject: 'Hi {nope}' })).status).toBe(400);
    expect((await a.api('POST', `/app/webinars/${w.id}/emails/preview`, { kind: 'live', extra: 1 })).status).toBe(400);
    expect((await browser().bare('POST', `/app/webinars/${w.id}/emails/preview`, { kind: 'live' })).status).toBe(403);
  });

  it('host B can never see, preview, edit or test host A\'s mails', async () => {
    const w = await newWebinar(keyA);
    const b = await as(keyB);
    expect((await b.get(`/app/webinars/${w.id}/emails`)).status).toBe(404);
    expect((await b.api('POST', `/app/webinars/${w.id}/emails/preview`, { kind: 'live' })).status).toBe(404);
    expect((await b.api('PATCH', `/app/api/v1/webinars/${w.id}/emails`, { live: { subject: 'Hacked' } })).status).toBe(404);
    expect((await b.api('POST', `/app/api/v1/webinars/${w.id}/emails/test`, { kind: 'live' })).status).toBe(404);
    expect((await v1('GET', `/v1/webinars/${w.id}`, keyA)).json.page.mail).toBeUndefined();
    expect(await sql`select 1 from mail_outbox where kind = 'test'`).toHaveLength(0);
  });
});

describe('Overview setup checklist', () => {
  it('ticks page, test mail and first registration from the tenant\'s own data', async () => {
    const w = await newWebinar(keyA);
    const a = await as(keyA);
    const done = async () => (await (await a.get(`/app/webinars/${w.id}`)).text()).match(/(\d) of 4 done/)![1];
    expect(await done()).toBe('0');
    await v1('PATCH', `/v1/webinars/${w.id}/page`, keyA, { description: 'What you learn.' });
    await a.api('POST', `/app/api/v1/webinars/${w.id}/emails/test`, { kind: 'confirmation' });
    await register(keyA, w.id, 'anna@x.example');
    expect(await done()).toBe('3');
    // Another tenant's test mail and registrations never count here.
    const wb = await newWebinar(keyB);
    await sql`update mail_outbox set meta = ${sql.json({ webinar_id: wb.id, kind: 'live' })}`;
    expect(await done()).toBe('2');
  });
});

describe('Registrants: filter and detail', () => {
  it('filters attended, no-show and not yet; links to a detail page with watch time and mails', async () => {
    const w = await newWebinar(keyA);
    const came = await register(keyA, w.id, 'came@x.example', 'Came Along');
    await register(keyA, w.id, 'missed@x.example', 'Missed It');
    const a = await as(keyA);
    let page = await (await a.get(`/app/webinars/${w.id}/registrants`)).text();
    // Before the end everyone is "not yet": no filter bar and no status column.
    expect(page).not.toContain('class="tierbar"');
    expect(page).not.toContain(`>${HOST_COPY.en.col_status}<`);
    await sql`insert into attendance (tenant_id, webinar_id, registration_id, joined_at, left_at)
              values (${tenantA}, ${w.id}, ${came}, '2026-12-10T15:00:00Z', '2026-12-10T15:30:00Z')`;
    await sql`update webinars set status = 'ended', ended_at = '2026-12-10T16:00:00Z' where id = ${w.id}`;
    page = await (await a.get(`/app/webinars/${w.id}/registrants`)).text();
    expect(page).toContain(`${HOST_COPY.en.f_noshow} <span class="count">1</span>`);
    page = await (await a.get(`/app/webinars/${w.id}/registrants?show=noshow`)).text();
    expect(page).toContain('Missed It');
    expect(page).not.toContain('Came Along');
    page = await (await a.get(`/app/webinars/${w.id}/registrants?show=attended`)).text();
    expect(page).toContain(`href="/app/webinars/${w.id}/registrants/${came}"`);
    expect(page).not.toContain('Missed It');
    const detail = await a.get(`/app/webinars/${w.id}/registrants/${came}`);
    expect(detail.status).toBe(200);
    const d = await detail.text();
    expect(d).toContain('30 of 60 min (50%)');
    expect(d).toContain(HOST_COPY.en.mk_confirmation);
  });

  it('host B gets 404 for host A\'s registrant, and a registrant only shows under its own webinar', async () => {
    const w = await newWebinar(keyA);
    const other = await newWebinar(keyA, 'Other');
    const rid = await register(keyA, w.id, 'anna@x.example');
    const b = await as(keyB);
    const wb = await newWebinar(keyB);
    expect((await b.get(`/app/webinars/${w.id}/registrants/${rid}`)).status).toBe(404);
    expect((await b.get(`/app/webinars/${wb.id}/registrants/${rid}`)).status).toBe(404);
    const a = await as(keyA);
    expect((await a.get(`/app/webinars/${other.id}/registrants/${rid}`)).status).toBe(404);
    expect((await a.get(`/app/webinars/${w.id}/registrants/not-a-uuid`)).status).toBe(404);
    expect((await browser().get(`/app/webinars/${w.id}/registrants/${rid}`)).status).toBe(302);
  });
});

describe('Connect your agent', () => {
  it('shows the Claude, ChatGPT and API key steps with the MCP URL, and the keys an agent used', async () => {
    expect((await browser().get('/app/account/connect')).status).toBe(302);
    const a = await as(keyA);
    let page = await (await a.get('/app/account/connect')).text();
    expect(page).toContain(`value="${MCP_URL}"`);
    expect(page).toContain(HOST_COPY.en.ag_chatgpt_2);
    expect(await (await a.get('/app/account')).text()).toContain('href="/app/account/connect"');
    expect(page).toContain(HOST_COPY.en.ag_none);
    // An agent calls the API with the key: it shows up as the check that something is connected.
    expect((await v1('GET', '/v1/webinars', keyA)).status).toBe(200);
    page = await (await a.get('/app/account/connect')).text();
    expect(page).not.toContain(HOST_COPY.en.ag_none);
    // Tenant B sees none of A's keys.
    const b = await as(keyB);
    const pb = await (await b.get('/app/account/connect')).text();
    const hintA = (await sql<{ key_hint: string }[]>`select key_hint from api_keys where tenant_id = ${tenantA}`)[0]!.key_hint;
    expect(pb).not.toContain(hintA);
  });
});
