import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp, type Config } from '../src/app.js';
import type { Sql } from '../src/db.js';
import { createTenant } from '../src/keys.js';
import { startDb } from './helpers/pglite.js';

// Presenter invite links: owner makes and revokes them (/v1 and /app), the link opens one webinar's studio
// with a host token and nothing else. LiveKit rooms are stubbed.

const BASE = 'https://wc.example';
const cfg: Config = { livekitUrl: 'ws://127.0.0.1:1', livekitApiKey: 'devkey', livekitApiSecret: 'x'.repeat(32), publicUrl: BASE, trustProxy: true };

const clock = new Date('2026-12-01T10:00:00Z');
let db: Awaited<ReturnType<typeof startDb>>;
let sql: Sql;
let app: ReturnType<typeof createApp>;
let keyA: string, keyB: string, webinar: string, other: string;
let kicked: string[] = [];

beforeAll(async () => { db = await startDb(); sql = db.sql; }, 60_000);
afterAll(async () => db.stop());
beforeEach(async () => {
  kicked = [];
  app = createApp(sql, cfg, { now: () => clock, rooms: { deleteRoom: async () => {}, removeParticipant: async (_r, identity) => { kicked.push(identity); } } });
  await sql`truncate tenants, events cascade`;
  ({ apiKey: keyA } = await createTenant(sql, 'Tenant A', 'test'));
  ({ apiKey: keyB } = await createTenant(sql, 'Tenant B', 'test'));
  webinar = await newWebinar('Close more deals');
  other = await newWebinar('Other one');
});

const v1 = (method: string, path: string, key = keyA, body?: unknown) =>
  app.request(path, { method, headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
async function newWebinar(title: string) {
  const res = await v1('POST', '/v1/webinars', keyA, { title, starts_at: '2026-12-10T15:00:00Z', duration_min: 60, max_viewers: 20 });
  expect(res.status).toBe(201);
  return (await res.json() as { id: string }).id;
}
const invite = async (name = 'Sam', id = webinar) => {
  const res = await v1('POST', `/v1/webinars/${id}/presenters`, keyA, { name });
  return { status: res.status, body: await res.json() as { id: string; url: string; error?: { code: string } } };
};
const open = (url: string) => app.request(url.replace(BASE, ''), { headers: { Accept: 'text/html' } });
const claims = (jwt: string) => JSON.parse(Buffer.from(jwt.split('.')[1]!, 'base64url').toString()) as { sub: string; name: string; video: { room: string; canPublishData: boolean } };

describe('presenter invite links', () => {
  it('2 links at most; only the hash is stored; revoking frees a slot and kicks', async () => {
    const one = await invite('Sam'), two = await invite('Kim');
    expect([one.status, two.status]).toEqual([201, 201]);
    const third = await invite('Lee');
    expect([third.status, third.body.error?.code]).toEqual([409, 'presenter_limit']);
    const token = one.body.url.split('/studio/')[1]!;
    expect(JSON.stringify(await sql`select * from presenter_links`)).not.toContain(token);
    const list = await (await v1('GET', `/v1/webinars/${webinar}/presenters`)).text();
    expect(list).toContain('Kim');
    expect(list).not.toContain('/studio/');
    expect((await v1('DELETE', `/v1/webinars/${webinar}/presenters/${one.body.id}`)).status).toBe(200);
    expect(kicked).toEqual([`host:${one.body.id}`]);
    expect((await invite('Lee')).status).toBe(201);
  });

  it('another tenant cannot list, make or revoke', async () => {
    const { body } = await invite();
    expect((await v1('GET', `/v1/webinars/${webinar}/presenters`, keyB)).status).toBe(404);
    expect((await v1('POST', `/v1/webinars/${webinar}/presenters`, keyB, { name: 'x' })).status).toBe(404);
    expect((await v1('DELETE', `/v1/webinars/${webinar}/presenters/${body.id}`, keyB)).status).toBe(404);
    expect((await v1('DELETE', `/v1/webinars/${other}/presenters/${body.id}`)).status).toBe(404);
    expect((await open(body.url)).status).toBe(200);
  });

  it('the link gives a host token for its own webinar only, and no account', async () => {
    const { body } = await invite('Sam');
    const res = await open(body.url);
    expect(res.status).toBe(200);
    expect(res.headers.getSetCookie()).toEqual([]);
    expect(res.headers.get('Referrer-Policy')).toBe('no-referrer');
    const page = await res.text();
    expect(page).toContain('You are presenting as Sam.');
    expect(page).not.toContain('data-act="end"');
    expect(page).not.toContain('href="/app');
    const jwt = page.match(/eyJ[\w-]+\.[\w-]+\.[\w-]+/)![0];
    const c = claims(jwt);
    expect([c.sub, c.name, c.video.canPublishData]).toEqual([`host:${body.id}`, 'Sam', false]);
    expect(c.video.room).toContain(webinar);
    expect(c.video.room).not.toContain(other);
    // Without a session the app and the API stay closed, also with the link token as a key.
    const token = body.url.split('/studio/')[1]!;
    expect((await app.request(`/app/webinars/${webinar}`, { headers: { Accept: 'text/html' } })).status).toBe(302);
    expect((await app.request(`/app/webinars/${webinar}/presenters`, { method: 'POST' })).status).toBeGreaterThanOrEqual(300);
    expect((await v1('GET', '/v1/webinars', token)).status).toBe(401);
  });

  it('revoked, unknown and ended links are refused', async () => {
    const a = await invite('Sam'), b = await invite('Kim');
    await v1('DELETE', `/v1/webinars/${webinar}/presenters/${a.body.id}`);
    const gone = await open(a.body.url);
    expect(gone.status).toBe(404);
    expect(await gone.text()).not.toContain('eyJ');
    expect((await open('/studio/nope')).status).toBe(404);
    await sql`update webinars set status = 'ended' where id = ${webinar}`;
    expect((await open(b.body.url)).status).toBe(404);
    const late = await invite('Lee');
    expect([late.status, late.body.error?.code]).toEqual([409, 'webinar_ended']);
  });

  it('owner makes and revokes a link on the webinar page (CSRF required)', async () => {
    // Log in with an API key, the way the app offers it.
    const jar = new Map<string, string>();
    const req = async (method: string, path: string, form?: Record<string, string>) => {
      const res = await app.request(path, {
        method,
        headers: { Accept: 'text/html', Origin: 'http://localhost', 'X-Forwarded-For': '10.9.9.9', ...(form ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}), ...(jar.size ? { Cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; ') } : {}) },
        body: form ? new URLSearchParams(form).toString() : undefined,
      });
      for (const c of res.headers.getSetCookie()) { const [k, ...v] = c.split(';')[0]!.split('='); jar.set(k!, v.join('=')); }
      return res;
    };
    const csrfOf = (page: string) => page.match(/<meta name="csrf-token" content="([^"]+)">/)![1]!;
    const login = await (await req('GET', '/app/login')).text();
    expect((await req('POST', '/app/login/key', { _csrf: csrfOf(login), api_key: keyA })).status).toBeLessThan(400);
    const overview = await (await req('GET', `/app/webinars/${webinar}`)).text();
    expect(overview).toContain(`action="/app/webinars/${webinar}/presenters"`);
    expect((await req('POST', `/app/webinars/${webinar}/presenters`, { name: 'Sam' })).status).toBe(403);
    const made = await (await req('POST', `/app/webinars/${webinar}/presenters`, { _csrf: csrfOf(overview), name: 'Sam' })).text();
    expect(made).toMatch(/https:\/\/wc\.example\/studio\/[\w-]+/);
    const [link] = await sql<{ id: string }[]>`select id from presenter_links`;
    const revoke = await req('POST', `/app/webinars/${webinar}/presenters/${link!.id}/revoke`, { _csrf: csrfOf(made) });
    expect(revoke.status).toBe(303);
    expect((await sql`select 1 from presenter_links where revoked_at is null`).length).toBe(0);
  });
});
