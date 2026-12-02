import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp, type Config } from '../src/app.js';
import type { Sql } from '../src/db.js';
import { createTenant } from '../src/keys.js';
import { HOST_COPY } from '../src/host-copy.js';
import { MCP_URL } from '../src/host-views.js';
import { startDb } from './helpers/pglite.js';

// Host app round 2: webinar list (tabs, search, counts, duplicate), Settings (General, Email, Billing, Privacy), mail
// timing on the Emails tab. Every new route: logged out, CSRF, and tenant isolation (host B never sees or edits host A data).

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
    /** Form post with exactly these fields (no CSRF token added). */
    raw: (method: string, path: string, f: Record<string, string>) => req(method, path, { form: f }),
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

const form = async (b: ReturnType<typeof browser>, path: string, f: Record<string, string>) => {
  const page = await (await b.get('/app')).text();
  const csrf = page.match(/<meta name="csrf-token" content="([^"]+)">/)![1]!;
  return (b as any).raw('POST', path, { _csrf: csrf, ...f }) as Promise<Response>;
};

describe('webinar list', () => {
  it('Upcoming and Past tabs, live pinned, title search, counts, attendance and recording on past rows', async () => {
    const up = await newWebinar(keyA, 'Pricing clinic');
    const past = await newWebinar(keyA, 'Onboarding deep dive');
    const live = await newWebinar(keyA, 'Live Q&A');
    await sql`update webinars set status = 'ended', starts_at = '2026-11-20T15:00:00Z' where id = ${past.id}`;
    await sql`update webinars set status = 'live' where id = ${live.id}`;
    const r1 = await register(keyA, past.id, 'a@x.example');
    await register(keyA, past.id, 'b@x.example');
    await register(keyA, up.id, 'c@x.example');
    await sql`insert into funnel_events (tenant_id, webinar_id, registration_id, type) values (${tenantA}, ${past.id}, ${r1}, 'joined'), (${tenantA}, ${past.id}, ${r1}, 'joined')`;
    const a = await as(keyA);
    let html = await (await a.get('/app')).text();
    expect(html.indexOf('Live Q&amp;A')).toBeLessThan(html.indexOf('wl-q')); // pinned above search and tabs
    expect(html).toContain('Pricing clinic');
    expect(html).not.toContain('Onboarding deep dive');
    expect(html).toContain('1 registered');
    expect(html).toContain(`href="/app/webinars/${up.id}/duplicate"`);
    html = await (await a.get('/app?tab=past')).text();
    expect(html).toContain('Onboarding deep dive');
    expect(html).toContain('2 registered');
    expect(html).toContain('50% attended');
    expect(html).toContain(HOST_COPY.en.wl_rec_no);
    expect(html).not.toContain('Pricing clinic');
    html = await (await a.get('/app?tab=upcoming&q=PRICING')).text();
    expect(html).toContain('Pricing clinic');
    html = await (await a.get('/app?tab=upcoming&q=nothing-like-this')).text();
    expect(html).toContain(HOST_COPY.en.wl_none);
    html = await (await a.get('/app?q=%3Cscript%3E')).text();
    expect(html).not.toContain('<script>"');
    expect(html).toContain('value="&lt;script&gt;"');
    // tenant B sees none of it
    const b = await as(keyB);
    html = await (await b.get('/app?tab=past')).text();
    expect(html).not.toContain('Onboarding deep dive');
  });

  it('duplicate page and proxy route: login, CSRF, isolation', async () => {
    const w = await newWebinar(keyA, 'Copy me');
    expect((await browser().get(`/app/webinars/${w.id}/duplicate`)).status).toBe(302);
    const a = await as(keyA);
    expect(await (await a.get(`/app/webinars/${w.id}/duplicate`)).text()).toContain(`data-api="POST /app/api/v1/webinars/${w.id}/duplicate"`);
    expect((await a.bare('POST', `/app/api/v1/webinars/${w.id}/duplicate`, { starts_at: '2027-01-10T15:00:00Z' })).status).toBe(403);
    const ok = await a.api('POST', `/app/api/v1/webinars/${w.id}/duplicate`, { starts_at: '2027-01-10T15:00:00Z', title: 'Copy me again' });
    expect(ok.status).toBe(201);
    expect(((await ok.json()) as any).title).toBe('Copy me again');
    const b = await as(keyB);
    expect((await b.get(`/app/webinars/${w.id}/duplicate`)).status).toBe(404);
    expect((await b.api('POST', `/app/api/v1/webinars/${w.id}/duplicate`, { starts_at: '2027-01-10T15:00:00Z' })).status).toBe(404);
  });
});

describe('settings', () => {
  it('sub-nav on every section; logged out goes to login', async () => {
    for (const p of ['/app/settings', '/app/settings/email', '/app/settings/billing', '/app/settings/privacy', '/app/settings/privacy/export']) {
      expect((await browser().get(p)).status, p).toBe(302);
    }
    const a = await as(keyA);
    for (const p of ['/app/settings', '/app/settings/email', '/app/account', '/app/settings/billing', '/app/settings/privacy']) {
      const html = await (await a.get(p)).text();
      expect(html, p).toContain(`aria-label="${HOST_COPY.en.set_nav}"`);
      expect(html, p).toContain('aria-current="page"');
    }
    expect(await (await a.get('/app')).text()).toContain('href="/app/settings"');
  });

  it('General saves name and page defaults; new webinars use them; errors shown; CSRF; isolation', async () => {
    const a = await as(keyA);
    let res = await form(a, '/app/settings', { name: 'Acme Academy', brand_color: '#123456', language: 'nl', timezone: 'Europe/Amsterdam', logo_url: '' });
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe('/app/settings?saved=1');
    const [t] = await sql<{ name: string; page_defaults: any }[]>`select name, page_defaults from tenants where id = ${tenantA}`;
    expect(t).toEqual({ name: 'Acme Academy', page_defaults: { brand_color: '#123456', language: 'nl', timezone: 'Europe/Amsterdam' } });
    const w = await newWebinar(keyA);
    expect((await v1('GET', `/v1/webinars/${w.id}`, keyA)).json.page).toMatchObject({ brand_color: '#123456', language: 'nl' });
    res = await form(a, '/app/settings', { name: 'Acme', brand_color: 'red', timezone: 'Mars/Base' });
    expect(res.status).toBe(400);
    const html = await res.text();
    expect(html).toContain('class="errors"');
    expect(html).toContain('value="red"');
    // CSRF: no token
    const noCsrf = await (a as any).raw('POST', '/app/settings', { name: 'Hacked' });
    expect(noCsrf.status).toBe(403);
    // B's form changes only B
    const b = await as(keyB);
    await form(b, '/app/settings', { name: 'B renamed' });
    expect((await sql<{ name: string }[]>`select name from tenants where id = ${tenantA}`)[0]!.name).toBe('Acme Academy');
  });

  it('Email saves sender settings and default schedule; refuses header injection; test mail button for the latest webinar', async () => {
    const a = await as(keyA);
    let html = await (await a.get('/app/settings/email')).text();
    expect(html).toContain(HOST_COPY.en.es_test_none);
    const w = await newWebinar(keyA, 'Latest one');
    let res = await form(a, '/app/settings/email', {
      mail_from_name: 'Acme Sales', mail_reply_to: 'sales@acme.example', mail_footer: 'Acme BV, Amsterdam',
      'reminder_24h.enabled': '1', 'reminder_24h.amount': '2', 'reminder_24h.unit': 'days',
      'reminder_1h.enabled': '1', 'reminder_1h.amount': '30', 'reminder_1h.unit': 'minutes',
    });
    expect(res.status).toBe(303);
    const [t] = await sql<any[]>`select mail_from_name, mail_reply_to, mail_footer, mail_schedule from tenants where id = ${tenantA}`;
    expect(t).toEqual({ mail_from_name: 'Acme Sales', mail_reply_to: 'sales@acme.example', mail_footer: 'Acme BV, Amsterdam',
      mail_schedule: { reminder_24h: { offset_minutes: -2880 }, reminder_1h: { offset_minutes: -30 }, live: { enabled: false } } });
    html = await (await a.get('/app/settings/email')).text();
    expect(html).toContain('value="Acme Sales"');
    expect(html).toContain(`data-api="POST /app/api/v1/webinars/${w.id}/emails/test"`);
    for (const bad of <Record<string, string>[]>[{ mail_from_name: 'Acme\r\nBcc: victim@example.com' }, { mail_reply_to: 'x@y.example\r\nBcc: victim@example.com' }, { mail_reply_to: 'nope' },
      { 'reminder_1h.enabled': '1', 'reminder_1h.amount': '2', 'reminder_1h.unit': 'minutes' }, { 'reminder_24h.enabled': '1', 'reminder_24h.amount': '8', 'reminder_24h.unit': 'days' }]) {
      res = await form(a, '/app/settings/email', { 'reminder_24h.amount': '1', 'reminder_24h.unit': 'days', 'reminder_1h.amount': '1', 'reminder_1h.unit': 'hours', ...bad });
      expect(res.status, JSON.stringify(bad)).toBe(400);
      expect(await res.text()).toContain('class="errors"');
    }
    expect((await sql<any[]>`select mail_from_name, mail_reply_to from tenants where id = ${tenantA}`)[0]).toEqual({ mail_from_name: 'Acme Sales', mail_reply_to: 'sales@acme.example' });
    expect((await (a as any).raw('POST', '/app/settings/email', { mail_from_name: 'X' })).status).toBe(403);
    const b = await as(keyB);
    expect(await (await b.get('/app/settings/email')).text()).not.toContain('Acme Sales');
  });

  it('Billing shows the plan and the portal; Privacy exports only own data and deletes behind a typed DELETE', async () => {
    const a = await as(keyA);
    expect(await (await a.get('/app/settings/billing')).text()).toContain(HOST_COPY.en.billing_title);
    const w = await newWebinar(keyA, 'Private webinar A');
    const ex = await a.get('/app/settings/privacy/export');
    expect(ex.status).toBe(200);
    expect(ex.headers.get('content-disposition')).toContain('attachment');
    const body = await ex.text();
    expect(body).toContain(w.id);
    const bw = await newWebinar(keyB, 'Private webinar B');
    expect(body).not.toContain(bw.id);
    // test keys cannot delete (live key or magic link only): no form
    expect(await (await a.get('/app/settings/privacy')).text()).toContain(HOST_COPY.en.pv_delete_key);
    const { apiKey: liveKey, tenantId: liveT } = await createTenant(sql, 'Live tenant', 'live');
    const l = await as(liveKey);
    let res = await form(l, '/app/settings/privacy/delete', { confirm: 'delete' });
    expect(res.status).toBe(400);
    expect((await sql<{ d: Date | null }[]>`select deletion_requested_at as d from tenants where id = ${liveT}`)[0]!.d).toBeNull();
    expect((await (l as any).raw('POST', '/app/settings/privacy/delete', { confirm: 'DELETE' })).status).toBe(403); // no CSRF
    // a login older than 15 minutes must log in again first
    await sql`update app_sessions set created_at = ${new Date(clock.getTime() - 16 * 60_000)} where tenant_id = ${liveT}`;
    res = await form(l, '/app/settings/privacy/delete', { confirm: 'DELETE' });
    expect(res.status).toBe(403);
    expect(await res.text()).toContain(HOST_COPY.en.pv_delete_reauth);
    expect((await sql<{ d: Date | null }[]>`select deletion_requested_at as d from tenants where id = ${liveT}`)[0]!.d).toBeNull();
    await sql`update app_sessions set created_at = ${clock} where tenant_id = ${liveT}`;
    res = await form(l, '/app/settings/privacy/delete', { confirm: 'DELETE' });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain(HOST_COPY.en.pv_deleted_title);
    expect((await sql<{ d: Date | null }[]>`select deletion_requested_at as d from tenants where id = ${liveT}`)[0]!.d).not.toBeNull();
    expect((await sql<{ d: Date | null }[]>`select deletion_requested_at as d from tenants where id = ${tenantA}`)[0]!.d).toBeNull();
    expect((await l.get('/app')).status).toBe(302); // logged out
  });
});

describe('Emails tab timing', () => {
  it('timing fields while scheduled; locked while live; read-only after the end', async () => {
    const w = await newWebinar(keyA);
    const a = await as(keyA);
    let html = await (await a.get(`/app/webinars/${w.id}/emails`)).text();
    expect(html).toContain('data-timing="amount"');
    expect(html).toContain(HOST_COPY.en.tm_always);
    const r = await a.api('PATCH', `/app/api/v1/webinars/${w.id}/emails`, { reminder_1h: { offset_minutes: -15 }, live: { enabled: false } });
    expect(r.status).toBe(200);
    html = await (await a.get(`/app/webinars/${w.id}/emails`)).text();
    expect(html).toContain('value="15"');
    expect(html).toContain(HOST_COPY.en.tm_off);
    await sql`update webinars set status = 'live' where id = ${w.id}`;
    html = await (await a.get(`/app/webinars/${w.id}/emails`)).text();
    expect(html).toContain(HOST_COPY.en.tm_locked);
    await sql`update webinars set status = 'ended' where id = ${w.id}`;
    html = await (await a.get(`/app/webinars/${w.id}/emails`)).text();
    expect(html).toContain(HOST_COPY.en.em_ended_note);
    expect(html).not.toContain(`<button class="btn" type="submit">${HOST_COPY.en.em_save}</button>`);
    expect(html).not.toContain('data-timing="amount"');
  });
});
