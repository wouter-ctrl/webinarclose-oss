import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { startMcpApp } from './helpers/mcp.js';

let env: Awaited<ReturnType<typeof startMcpApp>>;
let key: string, tenantId: string, otherKey: string;

const call = async (method: string, path: string, body?: unknown, k = key) => {
  const res = await env.app.request(path, {
    method, headers: { Authorization: `Bearer ${k}`, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any; try { json = JSON.parse(text); } catch { json = undefined; }
  return { status: res.status, json, text, headers: res.headers };
};
const webinar = async (over: Record<string, unknown> = {}, k = key) =>
  (await call('POST', '/v1/webinars', { title: 'W', starts_at: '2030-12-01T15:00:00Z', duration_min: 60, max_viewers: 10, ...over }, k)).json.id as string;
const register = (w: string, email: string, extra: Record<string, unknown> = {}) =>
  call('POST', `/v1/webinars/${w}/registrations`, { email, name: email.split('@')[0], ...extra });

beforeAll(async () => { env = await startMcpApp(); });
afterAll(async () => env.stop());
beforeEach(async () => {
  await env.reset();
  ({ apiKey: key, tenantId } = await env.tenant('A'));
  ({ apiKey: otherKey } = await env.tenant('B'));
});

describe('GET /v1/webinars filters and cursor', () => {
  it('keeps the old answer without parameters and pages stably with a cursor', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.push(await webinar({ title: `W${i}`, starts_at: `2030-12-0${i + 1}T15:00:00Z` }));
    // Same start for two webinars: the id breaks the tie, nothing repeats or goes missing.
    ids.push(await webinar({ title: 'tie', starts_at: '2030-12-03T15:00:00Z' }));
    const all = await call('GET', '/v1/webinars');
    expect(all.status).toBe(200);
    expect(all.json.data).toHaveLength(6);
    expect(all.json.next_cursor).toBeNull();
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const q: string = `?limit=2${cursor ? `&cursor=${cursor}` : ''}`;
      const page = await call('GET', `/v1/webinars${q}`);
      expect(page.json.data.length).toBeLessThanOrEqual(2);
      seen.push(...page.json.data.map((w: { id: string }) => w.id));
      cursor = page.json.next_cursor;
    } while (cursor);
    expect(seen).toEqual(all.json.data.map((w: { id: string }) => w.id));
    expect(new Set(seen).size).toBe(6);
  });

  it('filters by status and from/to; refuses unknown parameters and bad cursors', async () => {
    const a = await webinar({ starts_at: '2030-01-01T10:00:00Z' });
    await webinar({ starts_at: '2030-06-01T10:00:00Z' });
    await env.sql`update webinars set status = 'ended' where id = ${a}`;
    expect((await call('GET', '/v1/webinars?status=ended')).json.data.map((w: { id: string }) => w.id)).toEqual([a]);
    expect((await call('GET', '/v1/webinars?from=2030-03-01T00:00:00Z')).json.data).toHaveLength(1);
    expect((await call('GET', '/v1/webinars?to=2030-03-01T00:00:00Z')).json.data.map((w: { id: string }) => w.id)).toEqual([a]);
    expect((await call('GET', '/v1/webinars?sort=title')).status).toBe(400);
    expect((await call('GET', '/v1/webinars?cursor=nonsense')).json.error.code).toBe('invalid_request');
    expect((await call('GET', '/v1/webinars?limit=101')).status).toBe(400);
    expect((await call('GET', '/v1/webinars', undefined, otherKey)).json.data).toEqual([]); // tenant isolation
  });
});

describe('GET /v1/webinars/:id/registrations filters and cursor', () => {
  it('filters by q, attended, source, utm_source; pages with a stable cursor', async () => {
    const w = await webinar();
    await register(w, 'ann@example.com', { utm: { source: 'linkedin' } });
    await register(w, 'bob@example.com');
    await register(w, 'cy@acme.test', { utm: { source: 'newsletter' } });
    await env.sql`update registrations set source = 'public' where email = 'bob@example.com'`;
    const [ann] = await env.sql<{ id: string }[]>`select id from registrations where email = 'ann@example.com'`;
    await env.sql`insert into attendance (tenant_id, webinar_id, registration_id, joined_at, left_at) values (${tenantId}, ${w}, ${ann!.id}, now(), now())`;
    const emails = async (q: string) => (await call('GET', `/v1/webinars/${w}/registrations${q}`)).json.data.map((r: { email: string }) => r.email);
    expect(await emails('')).toEqual(['ann@example.com', 'bob@example.com', 'cy@acme.test']);
    expect(await emails('?q=ACME')).toEqual(['cy@acme.test']);
    expect(await emails('?q=bo')).toEqual(['bob@example.com']);
    expect(await emails('?attended=true')).toEqual(['ann@example.com']);
    expect(await emails('?attended=false')).toEqual(['bob@example.com', 'cy@acme.test']);
    expect(await emails('?source=public')).toEqual(['bob@example.com']);
    expect(await emails('?utm_source=newsletter')).toEqual(['cy@acme.test']);
    // Same created_at for all (one transaction would do the same): the id orders them, the cursor keeps microseconds.
    await env.sql`update registrations set created_at = '2030-01-01T00:00:00.123456Z' where webinar_id = ${w}`;
    const order = await emails('');
    const p1 = await call('GET', `/v1/webinars/${w}/registrations?limit=2`);
    expect(p1.json.data).toHaveLength(2);
    const p2 = await call('GET', `/v1/webinars/${w}/registrations?limit=2&cursor=${p1.json.next_cursor}`);
    expect(p2.json.next_cursor).toBeNull();
    expect([...p1.json.data, ...p2.json.data].map((r: { email: string }) => r.email)).toEqual(order);
    expect((await call('GET', `/v1/webinars/${w}/registrations?attended=yes`)).status).toBe(400);
    expect((await call('GET', `/v1/webinars/${w}/registrations?limit=5001`)).status).toBe(400);
    expect((await call('GET', `/v1/webinars/${w}/registrations`, undefined, otherKey)).status).toBe(404);
  });
});

describe('POST /v1/webinars/:id/registrations/import', () => {
  it('creates, skips or updates, reports invalid rows; mails only for created rows and respects notify', async () => {
    const w = await webinar({ page: { fields: [{ key: 'company' }] } });
    await register(w, 'known@example.com');
    const before = (await env.sql`select count(*)::int as n from mail_outbox`)[0]!.n as number;
    const res = await call('POST', `/v1/webinars/${w}/registrations/import`, { rows: [
      { email: 'Ann@Example.com', name: 'Ann', answers: { company: 'Acme' } },
      { email: 'known@example.com', name: 'Renamed' },
      { email: 'not-an-email', name: 'X' },
      { email: 'quiet@example.com', name: 'Quiet', notify: false },
      { email: 'extra@example.com', name: 'E', shoe_size: 44 },
      { email: 'bad@example.com', name: 'B', answers: { nope: 'x' } },
    ] });
    expect(res.status).toBe(200);
    expect(res.json.counts).toEqual({ created: 2, updated: 0, skipped: 1, invalid: 3, capped: 0 });
    expect(res.json.results.map((r: { status: string }) => r.status)).toEqual(['created', 'skipped', 'invalid', 'created', 'invalid', 'invalid']);
    expect(res.json.results[0]).toMatchObject({ index: 0, email: 'ann@example.com', registration_id: expect.any(String) });
    expect(res.json.results[4].error.message).toContain('shoe_size');
    expect(res.json.results[0]).not.toHaveProperty('join_token');
    const [known] = await env.sql`select name from registrations where email = 'known@example.com'`;
    expect(known!.name).toBe('known'); // skip leaves it alone
    // Ann: confirmation + 3 reminders (start is in the future); quiet: notify false, no mail.
    const mails = await env.sql<{ email: string; kind: string }[]>`
      select r.email, m.kind from mail_outbox m join registrations r on r.id = m.registration_id where r.email in ('ann@example.com', 'quiet@example.com')`;
    expect(mails.every((m) => m.email === 'ann@example.com')).toBe(true);
    expect(mails.map((m) => m.kind)).toContain('confirmation');
    expect((await env.sql`select count(*)::int as n from mail_outbox`)[0]!.n).toBe(before + mails.length);
    const funnel = await env.sql`select data from funnel_events where type = 'registered' and data->>'surface' = 'import'`;
    expect(funnel).toHaveLength(2);

    const upd = await call('POST', `/v1/webinars/${w}/registrations/import`, { on_duplicate: 'update', rows: [{ email: 'known@example.com', name: 'Renamed' }] });
    expect(upd.json.results[0].status).toBe('updated');
    expect((await env.sql`select name from registrations where email = 'known@example.com'`)[0]!.name).toBe('Renamed');
  });

  it('caps new rows at the daily API registration cap; known emails still pass', async () => {
    const w = await webinar();
    await register(w, 'known@example.com');
    // starter cap is 2,000 per 24 h: pretend 1,999 were made already.
    await env.sql`update tenants set plan = 'starter' where id = ${tenantId}`;
    await env.sql`insert into registrations (tenant_id, webinar_id, email, name)
      select ${tenantId}, ${w}, 'bulk' || g || '@example.com', 'Bulk' from generate_series(1, 1998) g`;
    const res = await call('POST', `/v1/webinars/${w}/registrations/import`, { rows: [
      { email: 'one@example.com', name: 'One' }, { email: 'two@example.com', name: 'Two' }, { email: 'known@example.com', name: 'K' },
    ] });
    expect(res.json.results.map((r: { status: string }) => r.status)).toEqual(['created', 'capped', 'skipped']);
    expect(res.json.results[1].error.code).toBe('tenant_daily_cap');
    expect(res.json.daily_cap).toEqual({ cap: 2000, used: 2000 });
  });

  it('refuses a strict-invalid body, more than 500 rows and other tenants', async () => {
    const w = await webinar();
    expect((await call('POST', `/v1/webinars/${w}/registrations/import`, { rows: [], foo: 1 })).status).toBe(400);
    expect((await call('POST', `/v1/webinars/${w}/registrations/import`, { rows: Array.from({ length: 501 }, (_, i) => ({ email: `p${i}@example.com`, name: 'P' })) })).status).toBe(400);
    expect((await call('POST', `/v1/webinars/${w}/registrations/import`, { rows: [{ email: 'a@example.com', name: 'A' }] }, otherKey)).status).toBe(404);
    // 500 rows with answers can pass 64 KB: the import route takes up to 1 MB.
    const big = Array.from({ length: 500 }, (_, i) => ({ email: `p${i}@example.com`, name: 'P'.repeat(150) }));
    const res = await call('POST', `/v1/webinars/${w}/registrations/import`, { rows: big });
    expect(res.status).toBe(200);
    expect(res.json.counts.created).toBe(500);
  });
});

describe('GET /v1/webinars/:id/registrations/export', () => {
  it('json by default without tokens; csv with host columns and formulas defused', async () => {
    const w = await webinar({ page: { fields: [{ key: 'company' }] } });
    await register(w, 'ann@example.com', { answers: { company: '=HYPERLINK("http://evil")' }, utm: { source: 'li' } });
    const json = await call('GET', `/v1/webinars/${w}/registrations/export`);
    expect(json.status).toBe(200);
    expect(json.headers.get('cache-control')).toBe('no-store');
    expect(json.json).toMatchObject({ webinar_id: w, count: 1, truncated: false });
    expect(json.json.data[0]).toMatchObject({ email: 'ann@example.com', attended: false, minutes_watched: 0, utm: { source: 'li' } });
    expect(json.text).not.toMatch(/join_token|unsub_token/);
    const csv = await call('GET', `/v1/webinars/${w}/registrations/export?format=csv`);
    expect(csv.headers.get('content-type')).toContain('text/csv');
    const lines = csv.text.replace(/^﻿/, '').trim().split('\r\n');
    expect(lines[0]).toBe('"name","email","company","utm_source","utm_medium","utm_campaign","registered_at","minutes_watched"');
    expect(lines[1]).toContain(`"'=HYPERLINK(""http://evil"")"`);
    expect((await call('GET', `/v1/webinars/${w}/registrations/export?format=xml`)).status).toBe(400);
    expect((await call('GET', `/v1/webinars/${w}/registrations/export`, undefined, otherKey)).status).toBe(404);
  });
});

describe('MCP tools: registrants and results', () => {
  let c: Client;
  beforeEach(async () => { c = await env.connect(key); });

  it('list_registrants pages without tokens; import, export, get_funnel, erase_contact', async () => {
    const w = (await env.tool(c, 'create_webinar', { title: 'T', starts_at: '2030-12-01T15:00:00Z', duration_min: 30, max_viewers: 10 })).data.id;
    const imp = await env.tool(c, 'import_registrants', { webinar_id: w, rows: [
      { email: 'ann@example.com', name: 'Ann', utm: { source: 'li' } }, { email: 'bob@example.com', name: 'Bob' }, { email: 'cy@example.com', name: 'Cy' },
    ] });
    expect(imp).toMatchObject({ result: 'ok', data: { counts: { created: 3 } } });
    const p1 = await env.tool(c, 'list_registrants', { webinar_id: w, limit: 2 });
    expect(p1.data.registrants).toHaveLength(2);
    expect(JSON.stringify(p1.data)).not.toMatch(/join_token|unsub_token/);
    const p2 = await env.tool(c, 'list_registrants', { webinar_id: w, limit: 2, cursor: p1.data.next_cursor });
    expect(p2.data).toMatchObject({ registrants: [{ email: 'cy@example.com' }], next_cursor: null });
    expect((await env.tool(c, 'list_registrants', { webinar_id: w, utm_source: 'li' })).data.registrants.map((r: { email: string }) => r.email)).toEqual(['ann@example.com']);
    expect((await env.tool(c, 'list_registrants', { webinar_id: w, attended: false })).data.registrants).toHaveLength(3);
    expect((await env.tool(c, 'export_registrants', { webinar_id: w })).data).toMatchObject({ count: 3, truncated: false });
    const funnel = await env.tool(c, 'get_funnel', { webinar_id: w });
    expect(funnel.data.steps.find((s: { step: string }) => s.step === 'registered').count).toBe(3);
    expect(await env.tool(c, 'erase_contact', { email: 'ann@example.com', confirm: false })).toMatchObject({ result: 'error', error_code: 'not_confirmed' });
    expect((await env.tool(c, 'erase_contact', { email: 'ann@example.com', confirm: true })).data).toMatchObject({ registrations: 1 });
    expect((await env.tool(c, 'list_registrants', { webinar_id: w })).data.registrants).toHaveLength(2);
  });

  it('register_attendee takes notify and answers; outputs stay as before', async () => {
    const w = (await env.tool(c, 'create_webinar', { title: 'T', starts_at: '2030-12-01T15:00:00Z', duration_min: 30, max_viewers: 10 })).data.id;
    await env.tool(c, 'update_page', { webinar_id: w, fields: [{ key: 'company' }] });
    const r = await env.tool(c, 'register_attendee', { webinar_id: w, email: 'ann@example.com', name: 'Ann', notify: false, answers: { company: 'Acme' } });
    expect(Object.keys(r.data).sort()).toEqual(['email', 'join_token', 'registration_id']);
    const [row] = await env.sql`select notify, answers from registrations where id = ${r.data.registration_id}`;
    expect(row).toMatchObject({ notify: false, answers: { company: 'Acme' } });
    expect(await env.sql`select 1 from mail_outbox where registration_id = ${r.data.registration_id}`).toHaveLength(0);
  });

  it('other tenants get not_found', async () => {
    const w = (await env.tool(await env.connect(otherKey), 'create_webinar', { title: 'B', starts_at: '2030-12-01T15:00:00Z', duration_min: 30, max_viewers: 10 })).data.id;
    for (const [name, args] of [['list_registrants', { webinar_id: w }], ['export_registrants', { webinar_id: w }], ['get_funnel', { webinar_id: w }],
      ['import_registrants', { webinar_id: w, rows: [{ email: 'a@example.com', name: 'A' }] }]] as const) {
      expect(await env.tool(c, name, args), name).toMatchObject({ result: 'error', error_code: 'not_found' });
    }
  });
});
