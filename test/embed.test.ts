import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { TokenVerifier } from 'livekit-server-sdk';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { connect, migrate } from '../src/db.js';
import { createTenant } from '../src/keys.js';
import { contrast, ics, pageSchema, textOn } from '../src/page.js';
import { LIVEKIT_SRC, LIVEKIT_SRI, ipKey, limiter } from '../src/embed.js';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

// Tests truncate tables: refuse anything but the local dev database.
const dbUrl = new URL(process.env.WC_DATABASE_URL ?? 'postgres://unset');
if (!['127.0.0.1', 'localhost'].includes(dbUrl.hostname)) throw new Error(`refusing to test against ${dbUrl.hostname}`);

const cfg = { ...loadConfig(), publicUrl: 'https://wc.example', trustProxy: true };
const sql = connect();
const NOW = new Date('2026-12-01T12:00:00Z');
const app = createApp(sql, cfg, { now: () => NOW });

const SITE = 'https://www.client.example';
let keyA: string, keyB: string, pubA: string, pubB: string;
let ipSeq = 0;

type Init = { key?: string; origin?: string; body?: unknown; ip?: string; headers?: Record<string, string> };
const call = (method: string, path: string, o: Init = {}) =>
  app.request(path, {
    method,
    headers: {
      ...(o.key ? { Authorization: `Bearer ${o.key}` } : {}),
      ...(o.origin ? { Origin: o.origin } : {}),
      'Content-Type': 'application/json',
      'X-Forwarded-For': o.ip ?? `10.0.0.${++ipSeq % 250}`,
      ...o.headers,
    },
    body: o.body === undefined ? undefined : JSON.stringify(o.body),
  });

const newWebinar = async (key: string, extra: Record<string, unknown> = {}) => {
  const res = await call('POST', '/v1/webinars', { key, body: { title: 'Close more deals', starts_at: '2026-12-01T15:00:00Z', duration_min: 60, max_viewers: 80, ...extra } });
  expect(res.status).toBe(201);
  return (await res.json()) as { id: string; slug: string };
};
const pubRegister = (id: string, body: Record<string, unknown>, o: Init = {}) =>
  call('POST', `/public/v1/webinars/${id}/registrations`, { key: pubA, origin: SITE, body, ...o });

beforeAll(async () => { await migrate(sql); });
beforeEach(async () => {
  await sql`truncate tenants cascade`;
  ({ apiKey: keyA } = await createTenant(sql, 'Tenant A', 'test'));
  ({ apiKey: keyB } = await createTenant(sql, 'Tenant B', 'test'));
  pubA = (await (await call('PUT', '/v1/embed', { key: keyA, body: { allowed_origins: [SITE] } })).json()).publishable_key;
  pubB = (await (await call('GET', '/v1/embed', { key: keyB })).json()).publishable_key;
});
afterAll(async () => { await sql.end(); });

describe('embed settings', () => {
  it('mints a publishable key per tenant and validates origins exactly', async () => {
    expect(pubA).toMatch(/^wc_pub_[0-9a-f]{32}$/);
    expect(pubA).not.toBe(pubB);
    for (const bad of ['https://www.client.example/', 'https://x.example/path', 'http://x.example', 'javascript:alert(1)', '*']) {
      expect((await call('PUT', '/v1/embed', { key: keyA, body: { allowed_origins: [bad] } })).status).toBe(400);
    }
    expect((await call('PUT', '/v1/embed', { key: keyA, body: { allowed_origins: ['http://localhost:5173'] } })).status).toBe(200);
  });
});

describe('publishable key', () => {
  it('cannot use private /v1 routes', async () => {
    expect((await call('GET', '/v1/webinars', { key: pubA })).status).toBe(401);
    expect((await call('GET', '/v1/embed', { key: pubA })).status).toBe(401);
  });
  it("cannot read or register for another tenant's webinar", async () => {
    const wB = await newWebinar(keyB);
    expect((await call('GET', `/public/v1/webinars/${wB.id}`, { key: pubA })).status).toBe(404);
    expect((await call('POST', `/public/v1/webinars/${wB.id}/registrations`, { key: pubA, body: { name: 'Eve', email: 'eve@x.example' } })).status).toBe(404);
    expect((await call('GET', `/public/v1/webinars/${wB.id}`, { key: pubB })).status).toBe(200);
    expect((await call('GET', `/public/v1/webinars/${wB.id}`)).status).toBe(401);
  });
  it('returns public fields only, never attendees or private fields', async () => {
    const w = await newWebinar(keyA);
    await pubRegister(w.id, { name: 'Ann', email: 'ann@x.example' });
    const res = await call('GET', `/public/v1/webinars/${w.id}`, { key: pubA, origin: SITE });
    const body = await res.json();
    expect(Object.keys(body).sort()).toEqual(['brand_color', 'duration_min', 'fields', 'id', 'on_brand_color', 'page', 'page_url', 'registration_open', 'starts_at', 'status', 'title']);
    expect(JSON.stringify(body)).not.toMatch(/ann@|tenant|max_viewers|join_token|publishable/);
  });
});

describe('CORS', () => {
  it('allows an allowed origin, preflight included', async () => {
    const w = await newWebinar(keyA);
    const pre = await app.request(`/public/v1/webinars/${w.id}/registrations`, {
      method: 'OPTIONS', headers: { Origin: SITE, 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'authorization, content-type' },
    });
    expect(pre.status).toBe(204);
    expect(pre.headers.get('Access-Control-Allow-Origin')).toBe(SITE);
    expect(pre.headers.get('Access-Control-Allow-Headers')).toMatch(/Authorization/);
    const get = await call('GET', `/public/v1/webinars/${w.id}`, { key: pubA, origin: SITE });
    expect(get.status).toBe(200);
    expect(get.headers.get('Access-Control-Allow-Origin')).toBe(SITE);
    expect(get.headers.get('Vary')).toMatch(/Origin/);
  });
  it('denies any other origin, also near misses', async () => {
    const w = await newWebinar(keyA);
    for (const o of ['https://evil.example', 'https://client.example', 'http://www.client.example', 'https://www.client.example.evil.example']) {
      const pre = await app.request(`/public/v1/webinars/${w.id}`, { method: 'OPTIONS', headers: { Origin: o } });
      expect(pre.status).toBe(403);
      expect(pre.headers.get('Access-Control-Allow-Origin')).toBeNull();
      const post = await pubRegister(w.id, { name: 'Eve', email: 'eve@x.example' }, { origin: o });
      expect(post.status).toBe(403);
    }
    expect((await sql`select 1 from registrations`).length).toBe(0);
  });
});

describe('public registration', () => {
  it('returns id, personal join URL, embed URL and calendar links', async () => {
    const w = await newWebinar(keyA);
    const res = await pubRegister(w.id, { name: 'Ann', email: 'Ann@X.example', consent: true });
    expect(res.status).toBe(201);
    const r = await res.json();
    expect(r.join_url).toBe(`https://wc.example/w/${w.slug}/join?r=${r.token}`);
    expect(r.embed_url).toBe(`https://wc.example/embed/${w.id}?r=${r.token}`);
    expect(r.ics_url).toBe(`https://wc.example/public/v1/registrations/${r.registration_id}.ics`);
    expect(r.google_calendar_url).toMatch(/^https:\/\/calendar\.google\.com\/calendar\/render\?action=TEMPLATE/);
    const [row] = await sql`select email, consent_at from registrations`;
    expect(row!.email).toBe('ann@x.example');
    expect(row!.consent_at).not.toBeNull();
  });
  it('is idempotent and never overwrites the stored name', async () => {
    const w = await newWebinar(keyA);
    const a = await (await pubRegister(w.id, { name: 'Ann', email: 'ann@x.example' })).json();
    const again = await pubRegister(w.id, { name: 'Mallory', email: 'ann@x.example' });
    // Knowing an email is not enough to get that person's link: same answer as the honeypot, link goes by mail.
    expect(again.status).toBe(202);
    const body = await again.text();
    expect(body).toBe('{"accepted":true}');
    expect(body).not.toContain(a.token);
    const rows = await sql`select name from registrations`;
    expect(rows.map((x) => x.name)).toEqual(['Ann']);
  });
  it('rejects a bad email and a closed webinar', async () => {
    const w = await newWebinar(keyA);
    expect((await pubRegister(w.id, { name: 'Ann', email: 'not-an-email' })).status).toBe(400);
    expect((await pubRegister(w.id, { name: '', email: 'ann@x.example' })).status).toBe(400);
    await sql`update webinars set status = 'ended' where id = ${w.id}`;
    expect((await pubRegister(w.id, { name: 'Ann', email: 'ann@x.example' })).status).toBe(409);
  });
  it('rejects unknown fields by name, accepts the empty honeypot embed.js sends', async () => {
    const w = await newWebinar(keyA);
    const res = await pubRegister(w.id, { name: 'Ann', email: 'ann@x.example', phone: '123' });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { details: { unknown_fields: string[] } } }).error.details.unknown_fields).toEqual(['phone']);
    expect((await pubRegister(w.id, { name: 'Ann', email: 'ann@x.example', website: '', consent: false })).status).toBe(201);
  });
  it('honeypot: answers 202 and stores nothing', async () => {
    const w = await newWebinar(keyA);
    const res = await pubRegister(w.id, { name: 'Bot', email: 'bot@x.example', website: 'http://spam.example' });
    expect(res.status).toBe(202);
    expect((await sql`select 1 from registrations`).length).toBe(0);
  });
  it('rate limits per IP and webinar', async () => {
    const w = await newWebinar(keyA);
    const other = await newWebinar(keyA);
    for (let i = 0; i < 5; i++) expect((await pubRegister(w.id, { name: 'A', email: `a${i}@x.example` }, { ip: '192.0.2.7' })).status).toBe(201);
    const blocked = await pubRegister(w.id, { name: 'A', email: 'a9@x.example' }, { ip: '192.0.2.7' });
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get('Retry-After')).toBe('600');
    expect((await pubRegister(w.id, { name: 'A', email: 'b@x.example' }, { ip: '192.0.2.8' })).status).toBe(201);
    expect((await pubRegister(other.id, { name: 'A', email: 'c@x.example' }, { ip: '192.0.2.7' })).status).toBe(201);
    // Only the last X-Forwarded-For hop (our proxy) counts: a spoofed first hop does not reset the limit.
    expect((await pubRegister(w.id, { name: 'A', email: 'd@x.example' }, { ip: '6.6.6.6, 192.0.2.7' })).status).toBe(429);
  });
});

describe('ICS', () => {
  it('is a valid folded CRLF iCalendar with the personal join link', async () => {
    const w = await newWebinar(keyA, { title: 'Close, more; deals' });
    const r = await (await pubRegister(w.id, { name: 'Ann', email: 'ann@x.example' })).json();
    const res = await app.request(`/public/v1/registrations/${r.registration_id}.ics`);
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toMatch(/^text\/calendar/);
    const body = await res.text();
    expect(body.startsWith('BEGIN:VCALENDAR\r\nVERSION:2.0\r\n')).toBe(true);
    expect(body.endsWith('END:VCALENDAR\r\n')).toBe(true);
    expect(body.replace(/\r\n/g, '')).not.toMatch(/[\r\n]/); // no bare LF or CR
    for (const l of body.split('\r\n')) expect(Buffer.byteLength(l)).toBeLessThanOrEqual(75);
    expect(body).toContain('DTSTART:20261201T150000Z\r\n');
    expect(body).toContain('DTEND:20261201T160000Z\r\n');
    expect(body).toContain('SUMMARY:Close\\, more\\; deals\r\n');
    expect(body.replace(/\r\n /g, '')).toContain(`URL:${r.join_url}`);
    expect((await app.request('/public/v1/registrations/00000000-0000-4000-8000-000000000000.ics')).status).toBe(404);
  });
  it('folds long UTF-8 lines on character boundaries', () => {
    const w = { id: 'x', tenant_id: 'x', slug: 's', title: 'é'.repeat(100), starts_at: new Date(), duration_min: 5, status: 'scheduled', max_viewers: 1, page: {} } as const;
    const out = ics(w as never, 'u', 'https://wc.example/w/s/join?r=t');
    for (const l of out.split('\r\n')) expect(Buffer.byteLength(l)).toBeLessThanOrEqual(75);
    expect(out.replace(/\r\n /g, '')).toContain(`SUMMARY:${'é'.repeat(100)}`);
  });
});

describe('page JSON', () => {
  it('rejects bad hex, unsafe URLs and unknown fields', async () => {
    const w = await newWebinar(keyA);
    for (const body of [{ brand_color: 'red' }, { brand_color: '#12345' }, { brand_color: '#12345g' }, { logo_url: 'javascript:alert(1)' },
      { cover_url: '//evil.example/x.png' }, { logo_url: 'http://insecure.example/x.png' }, { language: 'de' }, { timezone: 'Mars/Base' }, { evil: 1 },
      { hosts: [{ name: 'A', onclick: 'x' }] }, { slug: 'Bad Slug' }]) {
      expect((await call('PATCH', `/v1/webinars/${w.id}/page`, { key: keyA, body })).status, JSON.stringify(body)).toBe(400);
    }
  });
  it('merges fields, removes null ones, and is tenant scoped', async () => {
    const w = await newWebinar(keyA);
    await call('PATCH', `/v1/webinars/${w.id}/page`, { key: keyA, body: { subtitle: 'Sub', brand_color: '#ffd35c' } });
    const res = await call('PATCH', `/v1/webinars/${w.id}/page`, { key: keyA, body: { subtitle: null, learn: ['One'], slug: 'close-more' } });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.page).toEqual({ brand_color: '#ffd35c', learn: ['One'] });
    expect(body.page_url).toBe('https://wc.example/w/close-more');
    expect((await call('PATCH', `/v1/webinars/${w.id}/page`, { key: keyB, body: { subtitle: 'x' } })).status).toBe(404);
    const other = await newWebinar(keyB);
    expect((await call('PATCH', `/v1/webinars/${other.id}/page`, { key: keyB, body: { slug: 'close-more' } })).status).toBe(409);
  });
  it('picks a readable button text colour', () => {
    expect(textOn('#ffd35c')).toBe('#000000');
    expect(textOn('#22101f')).toBe('#ffffff');
    for (const c of ['#777777', '#1a73e8', '#00ff00', '#ff0000', '#808080'])
      expect(contrast(c, textOn(c))).toBeGreaterThanOrEqual(4.5);
    expect(pageSchema.safeParse({ brand_color: '#ABCDEF' }).success).toBe(true);
  });
  it('escapes script tags and quotes in the hosted page', async () => {
    const w = await newWebinar(keyA, { title: '<script>alert(1)</script>' });
    const evil = '<script>alert("x")</script><img src=x onerror=alert(1)>';
    const p = await call('PATCH', `/v1/webinars/${w.id}/page`, { key: keyA, body: {
      subtitle: evil, description: `${evil}\n\nSecond "para"`, faq: [{ q: evil, a: evil }], hosts: [{ name: evil }], consent_text: evil,
    } });
    expect(p.status).toBe(200);
    const html = await (await app.request(`/w/${w.slug}`)).text();
    expect(html).not.toContain('<script>alert');
    expect(html).not.toContain('<img src=x');
    expect(html).toContain('&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;');
    expect(html).toContain('<p>Second &quot;para&quot;</p>');
  });
});

describe('hosted page and funnel', () => {
  it('serves the page with OG tags, one form, and a CSP', async () => {
    const w = await newWebinar(keyA);
    await call('PATCH', `/v1/webinars/${w.id}/page`, { key: keyA, body: { subtitle: 'Learn it', cover_url: '/demo/cover.jpg', language: 'nl' } });
    const res = await app.request(`/w/${w.slug}`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('<html lang="nl">');
    expect(html).toContain('<meta property="og:image" content="https://wc.example/demo/cover.jpg">');
    expect(html).toContain(`<link rel="canonical" href="https://wc.example/w/${w.slug}">`);
    expect(html.match(/<form /g)?.length).toBe(1);
    expect(res.headers.get('Content-Security-Policy')).toContain(`frame-ancestors ${SITE}`);
    expect((await app.request('/w/does-not-exist')).status).toBe(404);
  });
  it('form POST registers and redirects to the confirmation, with errors re-rendered', async () => {
    const w = await newWebinar(keyA);
    const form = (b: Record<string, string>) => app.request(`/w/${w.slug}`, {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Forwarded-For': `10.1.0.${++ipSeq % 250}` }, body: new URLSearchParams(b).toString(),
    });
    const bad = await form({ name: 'Ann', email: 'nope' });
    expect(bad.status).toBe(400);
    expect(await bad.text()).toContain('aria-invalid="true"');
    const ok = await form({ name: 'Ann', email: 'ann@x.example' });
    expect(ok.status).toBe(303);
    const [reg] = await sql`select join_token from registrations`;
    expect(ok.headers.get('Location')).toBe(`/w/${w.slug}/join?r=${reg!.join_token}&new=1`);
    const conf = await app.request(ok.headers.get('Location')!);
    const html = await conf.text();
    expect(html).toContain("You&#39;re registered");
    expect(html).toContain(`/public/v1/registrations/`);
    expect(conf.headers.get('Referrer-Policy')).toBe('no-referrer');
    expect(conf.headers.get('Cache-Control')).toBe('no-store');
    const bot = await form({ name: 'Bot', email: 'bot@x.example', website: 'x' });
    expect(bot.status).toBe(303);
    expect((await sql`select 1 from registrations`).length).toBe(1);
  });
  it('uses redirect_url with the token when set', async () => {
    const w = await newWebinar(keyA);
    await call('PATCH', `/v1/webinars/${w.id}/page`, { key: keyA, body: { redirect_url: 'https://www.client.example/thanks?a=1' } });
    const res = await app.request(`/w/${w.slug}`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Forwarded-For': '10.2.0.1' }, body: 'name=Ann&email=ann%40x.example' });
    const [reg] = await sql`select join_token from registrations`;
    expect(res.headers.get('Location')).toBe(`https://www.client.example/thanks?a=1&wc_token=${reg!.join_token}`);
  });
});

describe('join routing', () => {
  const setup = async (startsAt: string) => {
    const w = await newWebinar(keyA, { starts_at: startsAt });
    const r = await (await pubRegister(w.id, { name: 'Ann', email: 'ann@x.example' })).json();
    return { w, r, get: async (path = `/w/${w.slug}/join?r=${r.token}`) => { const res = await app.request(path); return { res, html: await res.text() }; } };
  };
  it('before start: waiting room with the real time, calendar, no countdown; refreshes slowly, fast when close', async () => {
    const { get } = await setup('2026-12-03T15:00:00Z');
    const { res, html } = await get();
    expect(res.status).toBe(200);
    expect(html).toContain('datetime="2026-12-03T15:00:00.000Z"');
    expect(html).toContain('.ics');
    expect(html).toContain('<meta http-equiv="refresh" content="120">');
    expect(html).not.toMatch(/countdown|hurry|only \d+ seats/i);
    const soon = await setup('2026-12-01T12:10:00Z');
    expect((await soon.get()).html).toContain('<meta http-equiv="refresh" content="15">');
  });
  it('live: viewer player with a subscribe-only token', async () => {
    const { w, get } = await setup('2026-12-01T12:00:00Z');
    await sql`update webinars set status = 'live' where id = ${w.id}`;
    const { html } = await get();
    expect(html).toContain('id="player"');
    expect(html).toContain('integrity="sha384-');
    const token = html.match(/data-token="([^"]+)"/)![1]!;
    const claims = await new TokenVerifier(cfg.livekitApiKey, cfg.livekitApiSecret).verify(token);
    expect(claims.video).toMatchObject({ canPublish: false, canSubscribe: true });
  });
  it('ended: thank-you with a way forward', async () => {
    const { w, get } = await setup('2026-12-01T10:00:00Z');
    await sql`update webinars set status = 'ended' where id = ${w.id}`;
    const { html } = await get();
    expect(html).toContain('This webinar has ended');
    expect(html).toContain(`href="/w/${w.slug}"`);
  });
  it('unknown or foreign token: not found with a link to register', async () => {
    const { w, get } = await setup('2026-12-03T15:00:00Z');
    const other = await setup('2026-12-03T15:00:00Z');
    const { res, html } = await get(`/w/${w.slug}/join?r=${other.r.token}`);
    expect(res.status).toBe(404);
    expect(html).toContain(`href="/w/${w.slug}"`);
  });
});

describe('embed player', () => {
  it("sets frame-ancestors to the tenant's origins and blocks camera and mic", async () => {
    const w = await newWebinar(keyA);
    await call('PUT', '/v1/embed', { key: keyA, body: { allowed_origins: [SITE, 'https://shop.client.example'] } });
    const r = await (await pubRegister(w.id, { name: 'Ann', email: 'ann@x.example' })).json();
    const res = await app.request(new URL(r.embed_url).pathname + new URL(r.embed_url).search);
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Security-Policy')).toContain(`frame-ancestors ${SITE} https://shop.client.example`);
    expect(res.headers.get('Permissions-Policy')).toContain('camera=()');
    const wB = await newWebinar(keyB);
    const resB = await app.request(`/embed/${wB.id}`);
    expect(resB.headers.get('Content-Security-Policy')).toContain("frame-ancestors 'none'");
    expect(await resB.text()).toContain('target="_top"');
  });
});

describe('review fixes', () => {
  const form = (slug: string, b: Record<string, string>, ip = `10.3.0.${++ipSeq % 250}`, a = app) => a.request(`/w/${slug}`, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Forwarded-For': ip }, body: new URLSearchParams(b).toString(),
  });

  it('keys IPv6 by /64 and IPv4-mapped as IPv4', () => {
    expect(ipKey('2001:db8:1:2:aaaa::1')).toBe('2001:db8:1:2::/64');
    expect(ipKey('2001:0db8:0001:0002:ffff:1:2:3')).toBe('2001:db8:1:2::/64');
    expect(ipKey('2001:db8::1')).toBe('2001:db8:0:0::/64');
    expect(ipKey('::ffff:192.0.2.7')).toBe('192.0.2.7');
    expect(ipKey('192.0.2.7')).toBe('192.0.2.7');
  });

  it('rotating addresses inside one IPv6 /64 does not escape the rate limit', async () => {
    const w = await newWebinar(keyA);
    for (let i = 1; i <= 5; i++) expect((await pubRegister(w.id, { name: 'A', email: `v6${i}@x.example` }, { ip: `2001:db8:7:7::${i}` })).status).toBe(201);
    expect((await pubRegister(w.id, { name: 'A', email: 'v6x@x.example' }, { ip: '2001:db8:7:7:ffff::9' })).status).toBe(429);
    expect((await pubRegister(w.id, { name: 'A', email: 'v6y@x.example' }, { ip: '2001:db8:7:8::1' })).status).toBe(201);
  });

  it('a full limiter drops its oldest keys, not everyone', () => {
    const l = limiter(1, 60_000, 3);
    for (const k of ['a', 'b', 'c', 'd']) l.hit(k);
    expect(l.size()).toBe(3);
    expect(l.over('a')).toBe(false); // evicted
    expect(l.over('d') && l.over('c') && l.over('b')).toBe(true);
  });

  it('caps public registrations per webinar per day (API imports do not count)', async () => {
    const capped = createApp(sql, { ...cfg, publicDailyCap: 2 }, { now: () => NOW });
    const w = await newWebinar(keyA);
    await call('POST', `/v1/webinars/${w.id}/registrations`, { key: keyA, body: { email: 'api@x.example', name: 'Api' } });
    const reg = (email: string) => capped.request(`/public/v1/webinars/${w.id}/registrations`, {
      method: 'POST', headers: { Authorization: `Bearer ${pubA}`, Origin: SITE, 'Content-Type': 'application/json', 'X-Forwarded-For': `10.4.0.${++ipSeq % 250}` },
      body: JSON.stringify({ name: 'A', email }),
    });
    expect((await reg('c1@x.example')).status).toBe(201);
    expect((await reg('c2@x.example')).status).toBe(201);
    const over = await reg('c3@x.example');
    expect(over.status).toBe(429);
    expect((await over.json()).error.code).toBe('daily_cap');
    expect((await form(w.slug, { name: 'A', email: 'c4@x.example' }, undefined, capped)).status).toBe(429);
  });

  it('a known email on a webinar without mails gets an honest answer, never the link', async () => {
    const w = await newWebinar(keyA, { emails_enabled: false });
    const first = await (await pubRegister(w.id, { name: 'Ann', email: 'ann@x.example' })).json();
    const again = await pubRegister(w.id, { name: 'Ann', email: 'ann@x.example' });
    expect(again.status).toBe(202);
    const body = await again.text();
    expect(JSON.parse(body)).toMatchObject({ accepted: true, email_sent: false });
    expect(body).not.toContain(first.token);
    // The honeypot answers the same on this webinar.
    expect(await (await pubRegister(w.id, { name: 'B', email: 'bot@x.example', website: 'x' })).text()).toBe(body);
    const html = await (await form(w.slug, { name: 'Ann', email: 'ann@x.example' })).text();
    expect(html).toContain('Use the link from your confirmation or contact the host');
    expect(html).not.toContain('Check your inbox');
    expect(html).not.toContain(first.token);
  });

  it("link_delivery email_only: nobody gets the link in the response, not even a new email", async () => {
    expect((await call('POST', '/v1/webinars', { key: keyA, body: { title: 'x', starts_at: '2026-12-01T15:00:00Z', duration_min: 60, max_viewers: 10, link_delivery: 'email_only', emails_enabled: false } })).status).toBe(400);
    const w = await newWebinar(keyA, { link_delivery: 'email_only' });
    const res = await pubRegister(w.id, { name: 'Ann', email: 'new@x.example' });
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ accepted: true });
    const page = await form(w.slug, { name: 'Bo', email: 'bo@x.example' });
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('Check your inbox');
    expect((await sql`select count(*)::int as n from registrations where webinar_id = ${w.id}`)[0]!.n).toBe(2);
    // Back to instant; turning mails off while email_only is refused.
    const other = await newWebinar(keyA);
    expect((await call('PATCH', `/v1/webinars/${w.id}`, { key: keyA, body: { emails_enabled: false } })).status).toBe(400);
    expect((await call('PATCH', `/v1/webinars/${other.id}`, { key: keyA, body: { link_delivery: 'email_only' } })).status).toBe(200);
    expect((await call('PATCH', `/v1/webinars/${other.id}`, { key: keyA, body: {} })).status).toBe(400);
  });

  it('serves livekit-client itself: no CDN in the CSP or the page, SRI matches the file, cached for good', async () => {
    const w = await newWebinar(keyA);
    const csp = (await app.request(`/w/${w.slug}`)).headers.get('Content-Security-Policy')!;
    expect(csp).toContain("script-src 'self';");
    expect(csp).not.toMatch(/jsdelivr|https:\/\/cdn/);
    const file = readFileSync(`public${LIVEKIT_SRC}`);
    expect(`sha384-${createHash('sha384').update(file).digest('base64')}`).toBe(LIVEKIT_SRI);
    const res = await app.request(LIVEKIT_SRC);
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('public, max-age=31536000, immutable');
    expect(Buffer.from(await res.arrayBuffer()).equals(file)).toBe(true);
    // The live page loads it from /assets with the same integrity attribute.
    await sql`update webinars set status = 'live' where id = ${w.id}`;
    const reg = (await (await call('POST', `/v1/webinars/${w.id}/registrations`, { key: keyA, body: { email: 'lk@x.example', name: 'Lk' } })).json()) as { join_token: string };
    const html = await (await app.request(`/w/${w.slug}/join?r=${reg.join_token}`)).text();
    expect(html).toContain(`<script src="${LIVEKIT_SRC}" integrity="${LIVEKIT_SRI}" defer></script>`);
  });

  it('refuses bodies over 64 KB on public, hosted and API routes; webhooks are not limited', async () => {
    const w = await newWebinar(keyA);
    const big = 'x'.repeat(70 * 1024);
    expect((await pubRegister(w.id, { name: big, email: 'big@x.example' })).status).toBe(413);
    expect((await form(w.slug, { name: big, email: 'big@x.example' })).status).toBe(413);
    expect((await call('POST', '/v1/webinars', { key: keyA, body: { title: big } })).status).toBe(413);
    expect((await app.request('/livekit/webhook', { method: 'POST', body: big, headers: { Authorization: 'x' } })).status).toBe(401);
  });
});
