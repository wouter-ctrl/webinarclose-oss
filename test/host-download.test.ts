import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp, type Config } from '../src/app.js';
import type { Sql } from '../src/db.js';
import { createTenant } from '../src/keys.js';
import { storageClient } from '../src/storage.js';
import { startDb } from './helpers/pglite.js';
import { fakeS3, fakeS3Config } from './helpers/fake-s3.js';

// Host app: GET /app/webinars/:id/recordings/:rid/download and the Recording block on the webinar and results pages.
const s3cfg = fakeS3Config();
const s3 = fakeS3(s3cfg);
const storage = storageClient(s3cfg, s3.fetch);
const cfg: Config = { livekitUrl: 'ws://127.0.0.1:1', livekitApiKey: 'devkey', livekitApiSecret: 'x'.repeat(32), publicUrl: 'https://wc.example', trustProxy: true, storage: s3cfg };
const NOW = new Date('2026-12-01T12:00:00Z');
const MP4 = Buffer.from('fake-mp4');
let db: Awaited<ReturnType<typeof startDb>>;
let sql: Sql;
let app: ReturnType<typeof createApp>;
let keyA: string, keyB: string;

let ipSeq = 0;
/** A browser with a cookie jar, logged in with an API key. */
async function loggedIn(key: string, lang?: 'nl') {
  const ip = `10.30.${Math.floor(++ipSeq / 250) % 250}.${ipSeq % 250}`;
  const jar = new Map<string, string>(lang ? [['wc_lang', lang]] : []);
  const req = async (method: string, path: string, body?: string) => {
    const res = await app.request(path, {
      method, body,
      headers: {
        'X-Forwarded-For': ip, Cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; '), Accept: 'text/html',
        ...(body ? { 'Content-Type': 'application/x-www-form-urlencoded', Origin: 'http://localhost' } : {}),
      },
    });
    for (const c of res.headers.getSetCookie()) { const [name, ...v] = c.split(';')[0]!.split('='); jar.set(name!.trim(), v.join('=')); }
    return res;
  };
  const csrf = (await (await req('GET', '/app/login')).text()).match(/<meta name="csrf-token" content="([^"]+)">/)![1]!;
  expect((await req('POST', '/app/login/key', new URLSearchParams({ _csrf: csrf, api_key: key }).toString())).status).toBe(303);
  return { get: (path: string) => req('GET', path) };
}
const webinar = async (key = keyA) => {
  const r = await app.request('/v1/webinars', {
    method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: 'Close more deals', starts_at: '2026-11-20T15:00:00Z', duration_min: 60, max_viewers: 20 }),
  });
  return (await r.json()) as { id: string; slug: string; tenant_id: string };
};
let seq = 0;
const rec = async (w: { id: string; tenant_id: string }, o: { status?: string; expires_at?: Date | null; bytes?: number } = {}) => {
  const status = o.status ?? 'ready';
  const key = `t/${w.tenant_id}/w/${w.id}/r/${++seq}/master.mp4`;
  if (status === 'ready') await storage.put(key, MP4, 'video/mp4');
  const [r] = await sql<{ id: string }[]>`insert into recordings (tenant_id, webinar_id, source, status, master_key, master_bytes, ready_at, expires_at)
    values (${w.tenant_id}, ${w.id}, 'upload', ${status}, ${status === 'ready' ? key : null}, ${status === 'ready' ? o.bytes ?? MP4.length : null},
      ${status === 'ready' ? NOW : null}, ${o.expires_at ?? null}) returning id`;
  return r!.id;
};
const dl = (w: { id: string }, rid: string) => `/app/webinars/${w.id}/recordings/${rid}/download`;
const block = (page: string) => page.match(/<section class="card rec[^"]*" data-recording="(\w+)">([\s\S]*?)<\/section>/);

beforeAll(async () => {
  db = await startDb();
  sql = db.sql;
  app = createApp(sql, cfg, { now: () => NOW, storage, rooms: { deleteRoom: async () => {} } });
  await storage.ensureBucket();
}, 60_000);
beforeEach(async () => {
  await sql`truncate tenants cascade`;
  s3.objects.clear();
  ({ apiKey: keyA } = await createTenant(sql, 'Tenant A', 'test'));
  ({ apiKey: keyB } = await createTenant(sql, 'Tenant B', 'test'));
});
afterAll(async () => db.stop());

describe('GET /app/webinars/:id/recordings/:rid/download', () => {
  it('302 to a fresh presigned attachment URL on the storage origin, no-store, no-referrer', async () => {
    const w = await webinar();
    const rid = await rec(w);
    const b = await loggedIn(keyA);
    const r = await b.get(dl(w, rid));
    expect(r.status).toBe(302);
    expect(r.headers.get('Cache-Control')).toBe('no-store');
    expect(r.headers.get('Referrer-Policy')).toBe('no-referrer');
    const url = new URL(r.headers.get('Location')!);
    expect(url.origin).toBe(new URL(s3cfg.endpoint).origin);
    expect(url.searchParams.get('response-content-disposition')).toBe(`attachment; filename="${w.slug}-2026-11-20.mp4"`);
    expect(url.searchParams.get('X-Amz-Expires')).toBe('300');
    const file = await s3.fetch(url.href);
    expect(file.status).toBe(200);
    expect(Buffer.from(await file.arrayBuffer())).toEqual(MP4);
  });

  it('another tenant gets the 404 page, like an unknown or malformed id', async () => {
    const w = await webinar();
    const rid = await rec(w);
    const b = await loggedIn(keyB);
    for (const p of [dl(w, rid), dl(w, '6f1c2a9e-3b4d-4e5f-8a7b-9c0d1e2f3a4b'), dl(w, 'nope'), `/app/webinars/nope/recordings/${rid}/download`]) {
      const r = await b.get(p);
      expect(r.status, p).toBe(404);
      expect(r.headers.get('Location'), p).toBeNull();
      expect(await r.text(), p).toContain('Not found');
    }
  });

  it('no session: redirect to the login page', async () => {
    const w = await webinar();
    const r = await app.request(dl(w, await rec(w)));
    expect(r.status).toBe(302);
    expect(r.headers.get('Location')).toBe('/app/login');
  });

  it('expired: 410 page; processing: 409 page (en and nl)', async () => {
    const w = await webinar();
    const b = await loggedIn(keyA);
    const gone = await b.get(dl(w, await rec(w, { expires_at: NOW })));
    expect(gone.status).toBe(410);
    expect(gone.headers.get('Location')).toBeNull();
    expect(await gone.text()).toContain('Recording no longer available');
    const wait = await b.get(dl(w, await rec(w, { status: 'processing' })));
    expect(wait.status).toBe(409);
    expect(await wait.text()).toContain('Recording not ready yet');
    const nl = await loggedIn(keyA, 'nl');
    expect(await (await nl.get(dl(w, (await sql`select id from recordings where expires_at is not null`)[0]!.id))).text()).toContain('Opname niet meer beschikbaar');
  });
});

describe('Recording block on the webinar and results pages', () => {
  const both = async (b: Awaited<ReturnType<typeof loggedIn>>, w: { id: string }) =>
    Promise.all([`/app/webinars/${w.id}`, `/app/webinars/${w.id}/results`].map(async (p) => {
      const r = await b.get(p);
      expect(r.status, p).toBe(200);
      return block(await r.text());
    }));

  it('none, processing, ready (button, size, kept while subscribed or until a date), expired', async () => {
    const w = await webinar();
    const b = await loggedIn(keyA);
    for (const m of await both(b, w)) {
      expect(m![1]).toBe('none');
      expect(m![2]).toContain('There is no recording of this webinar.');
      expect(m![2]).not.toContain('Download MP4');
    }
    const processing = await rec(w, { status: 'processing' });
    for (const m of await both(b, w)) {
      expect(m![1]).toBe('processing');
      expect(m![2]).toContain('<p class="rec__state" role="status"><span>The recording is being prepared.');
      expect(m![2]).not.toContain('/download');
    }
    // Results refreshes itself (meta refresh, no script); the overview has an edit form, so it asks for a reload instead.
    const overview = await (await b.get(`/app/webinars/${w.id}`)).text();
    expect(overview).not.toContain('http-equiv="refresh"');
    expect(block(overview)![2]).toContain('Reload this page in a few minutes to download it.');
    const results = await (await b.get(`/app/webinars/${w.id}/results`)).text();
    expect(results).toContain('<meta http-equiv="refresh" content="60">');
    expect(block(results)![2]).toContain('This page refreshes every minute until it is ready.');
    await sql`delete from recordings where id = ${processing}`;
    const rid = await rec(w, { bytes: 1_234_567_890 });
    // One butter button per screen: on the webinar page Go to studio has it until the webinar ended; on results the download does.
    const [onPage, onResults] = await both(b, w);
    expect(onPage![2]).toContain(`<a class="btn" href="${dl(w, rid)}" download>Download MP4</a>`);
    expect(onResults![2]).toContain(`<a class="btn btn--call" href="${dl(w, rid)}" download>Download MP4</a>`);
    for (const m of [onPage, onResults]) {
      expect(m![1]).toBe('ready');
      expect(m![2]).toContain('MP4 file, 1.2 GB');
      expect(m![2]).toContain('Kept while your subscription is active.');
    }
    await sql`update recordings set expires_at = '2026-12-31T00:00:00Z' where id = ${rid}`;
    for (const m of await both(b, w)) expect(m![2]).toContain('Kept until <time class="nowrap" datetime="2026-12-31T00:00:00.000Z">31 December 2026</time>.');
    // Same day as the warning mail: the webinar page's time zone, not UTC (midnight UTC is still 30 December in Los Angeles).
    await sql`update webinars set page = page || '{"timezone":"America/Los_Angeles"}' where id = ${w.id}`;
    for (const m of await both(b, w)) expect(m![2]).toContain('Kept until <time class="nowrap" datetime="2026-12-31T00:00:00.000Z">30 December 2026</time>.');
    await sql`update webinars set page = page - 'timezone' where id = ${w.id}`;
    await sql`update recordings set expires_at = ${NOW} where id = ${rid}`;
    for (const m of await both(b, w)) {
      expect(m![1]).toBe('expired');
      expect(m![2]).toContain('Deleted on <time class="nowrap" datetime="2026-12-01T12:00:00.000Z">1 December 2026</time>, after your plan&#39;s retention period.');
      expect(m![2]).not.toContain('/download');
    }
    // While the purge deletes its files (status purging): still expired, never "none".
    await sql`update recordings set status = 'purging' where id = ${rid}`;
    for (const m of await both(b, w)) {
      expect(m![1]).toBe('expired');
      expect(m![2]).toContain('Deleted on <time class="nowrap" datetime="2026-12-01T12:00:00.000Z">1 December 2026</time>');
    }
    // After the purge: no row left, the webinar's tombstone keeps the block on expired, with the tombstone's date.
    await sql`delete from recordings where id = ${rid}`;
    await sql`update webinars set replay_expired_at = '2026-11-30T12:00:00Z' where id = ${w.id}`;
    for (const m of await both(b, w)) {
      expect(m![1]).toBe('expired');
      expect(m![2]).toContain('Deleted on <time class="nowrap" datetime="2026-11-30T12:00:00.000Z">30 November 2026</time>');
    }
  });

  it('nl copy under wc_lang=nl', async () => {
    const w = await webinar();
    await rec(w, { bytes: 52_400_000, expires_at: new Date('2026-12-31T00:00:00Z') });
    const b = await loggedIn(keyA, 'nl');
    for (const m of await both(b, w)) {
      expect(m![2]).toContain('<h2>Opname</h2>');
      expect(m![2]).toContain('MP4 downloaden');
      expect(m![2]).toContain('MP4-bestand, 52,4 MB');
      expect(m![2]).toContain('Bewaard tot <time class="nowrap" datetime="2026-12-31T00:00:00.000Z">31 december 2026</time>.');
    }
    await sql`update recordings set expires_at = null`;
    for (const m of await both(b, w)) expect(m![2]).toContain('Bewaard zolang je abonnement actief is.');
    await sql`update recordings set status = 'processing'`;
    const [onPage, onResults] = await both(b, w);
    expect(onPage![2]).toContain('De opname wordt klaargezet. Laad deze pagina over een paar minuten opnieuw om hem te downloaden.');
    expect(onResults![2]).toContain('De opname wordt klaargezet. Deze pagina ververst elke minuut tot hij klaar is.');
    await sql`update recordings set status = 'ready', expires_at = ${NOW}`;
    for (const m of await both(b, w)) {
      expect(m![2]).toContain('Verwijderd op <time class="nowrap" datetime="2026-12-01T12:00:00.000Z">1 december 2026</time>, na de bewaartermijn van je abonnement.');
    }
  });

  it('ended webinar: the recording comes first (before Details in the DOM) and carries the butter button', async () => {
    const w = await webinar();
    const rid = await rec(w);
    const b = await loggedIn(keyA);
    const before = await (await b.get(`/app/webinars/${w.id}`)).text();
    expect(before.indexOf('data-recording="ready"')).toBeGreaterThan(before.indexOf('<h2>Details</h2>'));
    expect(before).toContain(`<a class="btn btn--call btn--block" href="/app/webinars/${w.id}/studio">`);
    await sql`update webinars set status = 'ended' where id = ${w.id}`;
    const page = await (await b.get(`/app/webinars/${w.id}`)).text();
    expect(page).toContain('<div class="grid2 grid2--lead">');
    expect(page.indexOf('data-recording="ready"')).toBeLessThan(page.indexOf('<h2>Details</h2>'));
    expect(page.indexOf('<h2>Details</h2>')).toBeLessThan(page.indexOf('<h2>Share</h2>'));
    expect(page).not.toContain('btn--block');
    expect(page.match(/btn--call/g)).toHaveLength(1);
    expect(block(page)![2]).toContain(`<a class="btn btn--call" href="${dl(w, rid)}" download>Download MP4</a>`);
  });

  it('shows nothing of another tenant', async () => {
    const w = await webinar(keyB);
    await rec(w);
    const b = await loggedIn(keyA);
    expect((await b.get(`/app/webinars/${w.id}`)).status).toBe(404);
  });
});
