import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AccessToken } from 'livekit-server-sdk';
import { createApp, roomName, type Config } from '../src/app.js';
import type { Sql } from '../src/db.js';
import { createTenant } from '../src/keys.js';
import { presign, storageClient, storageFromEnv } from '../src/storage.js';
import { ffmpegArgs, ladderFor, transcodeNext } from '../src/transcode.js';
import { onRecordingReady, startRecording } from '../src/replays.js';
import { resendSender, tick } from '../src/mail.js';
import { purge } from '../src/retention.js';
import { startDb } from './helpers/pglite.js';
import { fakeS3, fakeS3Config } from './helpers/fake-s3.js';

// PGlite (fresh, migrated) and an in-memory S3 that checks SigV4 presigned URLs: no Docker, no network.
const s3cfg = fakeS3Config();
const s3 = fakeS3(s3cfg);
const fetch = s3.fetch; // presigned URLs a browser would load go to the fake bucket
const storage = storageClient(s3cfg, s3.fetch);
const BASE = 'https://wc.example';
const cfg: Config = { livekitUrl: 'ws://127.0.0.1:1', livekitApiKey: 'devkey', livekitApiSecret: 'x'.repeat(32), publicUrl: BASE, trustProxy: true, storage: s3cfg };
let db: Awaited<ReturnType<typeof startDb>>;
let sql: Sql;
let NOW = new Date('2026-12-01T12:00:00Z');
const egress = { startRoomCompositeEgress: vi.fn(async () => ({ egressId: `EG_${Math.random().toString(36).slice(2)}` })), stopEgress: vi.fn(async () => ({})) };
let app: ReturnType<typeof createApp>;
let keyA: string, keyB: string, tenantA: string, ip = 0;

const call = (method: string, path: string, body?: unknown, key = keyA, headers: Record<string, string> = {}) => app.request(path, {
  method, body: body === undefined ? undefined : JSON.stringify(body),
  headers: { ...(key ? { Authorization: `Bearer ${key}` } : {}), 'Content-Type': 'application/json', 'X-Forwarded-For': `10.7.${Math.floor(++ip / 250)}.${ip % 250}`, ...headers },
});
const json = async (r: Response) => (await r.json()) as any;
const webinar = async (extra: Record<string, unknown> = {}, key = keyA) => {
  const r = await call('POST', '/v1/webinars', { title: 'Close more deals', starts_at: '2026-12-01T10:00:00Z', duration_min: 60, max_viewers: 80, ...extra }, key);
  expect(r.status).toBe(201);
  return (await r.json()) as { id: string; slug: string; tenant_id: string; status: string; kind: string };
};
const register = async (w: { id: string }, email: string, key = keyA) => json(await call('POST', `/v1/webinars/${w.id}/registrations`, { email, name: email.split('@')[0] }, key));
const signed = async (event: Record<string, unknown>, secret = cfg.livekitApiSecret) => {
  const body = JSON.stringify(event);
  const at = new AccessToken(cfg.livekitApiKey, secret);
  at.sha256 = createHash('sha256').update(body).digest('base64');
  return app.request('/livekit/webhook', { method: 'POST', headers: { Authorization: await at.toJwt(), 'Content-Type': 'application/webhook+json' }, body });
};
let seq = 0;
const ev = (event: string, w: { id: string; tenant_id: string }, extra: Record<string, unknown> = {}) => ({
  id: `EV_replay_${Date.now()}_${seq++}`, event, createdAt: String(Math.floor(NOW.getTime() / 1000)), room: { sid: 'RM', name: roomName(w.tenant_id, w.id) }, ...extra,
});
/** A ready recording without transcoding (media objects are fakes): enough for access and mail tests. */
const readyRec = async (w: { id: string; tenant_id: string }) => {
  const [r] = await sql`insert into recordings (tenant_id, webinar_id, source, status, duration_s, master_key, hls_prefix, poster_key, ready_at)
    values (${w.tenant_id}, ${w.id}, 'upload', 'ready', 600, ${`t/${w.tenant_id}/w/${w.id}/r/x/master.mp4`}, ${`t/${w.tenant_id}/w/${w.id}/r/x/hls/`}, ${`t/${w.tenant_id}/w/${w.id}/r/x/poster.jpg`}, now()) returning id`;
  return r!.id as string;
};
const end = (w: { id: string }) => sql`update webinars set status = 'ended', ended_at = now() where id = ${w.id}`;

beforeAll(async () => {
  db = await startDb();
  sql = db.sql;
  app = createApp(sql, cfg, { now: () => NOW, egress: egress as never, storage });
  await storage.ensureBucket();
});
beforeEach(async () => {
  NOW = new Date('2026-12-01T12:00:00Z');
  egress.startRoomCompositeEgress.mockClear(); egress.stopEgress.mockClear();
  await sql`truncate tenants cascade`;
  s3.objects.clear();
  ({ apiKey: keyA, tenantId: tenantA } = await createTenant(sql, 'Acme', 'live'));
  ({ apiKey: keyB } = await createTenant(sql, 'Tenant B', 'test'));
});
afterAll(async () => { await db.stop(); });

describe('storage signer', () => {
  it('matches the AWS SigV4 presign example', () => {
    // docs.aws.amazon.com/AmazonS3/latest/API/sigv4-query-string-auth.html (GET /test.txt, 86400 s)
    const url = presign({ endpoint: 'https://s3.amazonaws.com', bucket: 'examplebucket', accessKey: 'AKIAIOSFODNN7EXAMPLE', secret: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY', region: 'us-east-1' },
      'GET', 'test.txt', { expiresIn: 86400, now: new Date('2013-05-24T00:00:00Z') });
    // Path style differs from the virtual-host example, so the signature differs; the shape must not.
    expect(url).toMatch(/^https:\/\/s3\.amazonaws\.com\/examplebucket\/test\.txt\?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20130524%2Fus-east-1%2Fs3%2Faws4_request&X-Amz-Date=20130524T000000Z&X-Amz-Expires=86400&X-Amz-SignedHeaders=host&X-Amz-Signature=[0-9a-f]{64}$/);
  });
  it('works against the (fake) bucket: put, head, list, presigned GET/PUT with signed type and length, expiry, no anonymous access', async () => {
    const k = `itest/${Date.now()}/a b+c.txt`;
    await storage.put(k, 'hello', 'text/plain');
    expect(await storage.head(k)).toEqual({ size: 5, contentType: 'text/plain' });
    expect(await storage.list(`itest/`)).toContain(k);
    expect(await (await fetch(storage.presign('GET', k))).text()).toBe('hello');
    const put = storage.presign('PUT', `${k}.mp4`, { headers: { 'Content-Type': 'video/mp4', 'Content-Length': '3' } });
    expect((await fetch(put, { method: 'PUT', headers: { 'Content-Type': 'video/mp4' }, body: 'abcd' })).status).toBe(403); // other size
    expect((await fetch(put, { method: 'PUT', headers: { 'Content-Type': 'text/html' }, body: 'abc' })).status).toBe(403); // other type
    expect((await fetch(put, { method: 'PUT', headers: { 'Content-Type': 'video/mp4' }, body: 'abc' })).status).toBe(200);
    expect((await fetch(storage.presign('GET', k, { expiresIn: 1, now: new Date(Date.now() - 60_000) }))).status).toBe(403);
    expect((await fetch(`${s3cfg.endpoint}/${s3cfg.bucket}/${encodeURI(k)}`)).status).toBe(403);
    expect((await fetch(`${s3cfg.endpoint}/${s3cfg.bucket}?list-type=2`)).status).toBe(403);
    expect(await storage.deletePrefix('itest/')).toBeGreaterThanOrEqual(2);
    expect(await storage.head(k)).toBeUndefined();
  });
});

describe('upload an old webinar', () => {
  it('validates type and size, signs the PUT, checks the object on complete, isolates tenants', async () => {
    const w = await webinar({ on_demand: true });
    expect(w).toMatchObject({ status: 'ended', kind: 'on_demand' });
    expect((await call('POST', `/v1/webinars/${w.id}/recordings/upload`, { content_type: 'video/x-msvideo', size_bytes: 10 })).status).toBe(400);
    expect((await call('POST', `/v1/webinars/${w.id}/recordings/upload`, { content_type: 'video/mp4', size_bytes: 4 * 1024 ** 3 + 1 })).status).toBe(400);
    expect((await call('POST', `/v1/webinars/${w.id}/recordings/upload`, { content_type: 'video/mp4', size_bytes: 10 }, keyB)).status).toBe(404);
    const up = await json(await call('POST', `/v1/webinars/${w.id}/recordings/upload`, { content_type: 'video/mp4', size_bytes: 10, filename: 'old.mp4' }));
    expect(up.upload).toMatchObject({ method: 'PUT', headers: { 'Content-Type': 'video/mp4', 'Content-Length': '10' } });
    const done = `/v1/webinars/${w.id}/recordings/${up.recording_id}/complete`;
    expect((await call('POST', done)).status).toBe(409); // nothing uploaded yet
    expect((await call('POST', done, undefined, keyB)).status).toBe(404);
    expect((await fetch(up.upload.url, { method: 'PUT', headers: { 'Content-Type': 'video/mp4' }, body: '0123456789' })).status).toBe(200);
    const ok = await call('POST', done);
    expect(ok.status).toBe(202);
    expect((await json(ok)).status).toBe('processing');
    expect((await json(await call('POST', done))).status).toBe('processing'); // idempotent
    const list = await json(await call('GET', `/v1/webinars/${w.id}/recordings`));
    expect(list.data).toHaveLength(1);
    expect(list.replay_url).toBe(`${BASE}/w/${w.slug}/replay`);
  });
  it('refuses an object that does not match what was declared, and deletes it', async () => {
    const w = await webinar({ on_demand: true });
    const up = await json(await call('POST', `/v1/webinars/${w.id}/recordings/upload`, { content_type: 'video/webm', size_bytes: 4 }));
    const [r] = await sql`select original_key from recordings where id = ${up.recording_id}`;
    await storage.put(r!.original_key, 'abcdefgh', 'video/webm'); // bypassing the signed URL
    const res = await call('POST', `/v1/webinars/${w.id}/recordings/${up.recording_id}/complete`);
    expect(res.status).toBe(400);
    expect(await storage.head(r!.original_key)).toBeUndefined();
    expect((await sql`select status from recordings where id = ${up.recording_id}`)[0]!.status).toBe('failed');
  });
  it('answers 503 without storage', async () => {
    const bare = createApp(sql, { ...cfg, storage: undefined }, { now: () => NOW });
    const w = await webinar({ on_demand: true });
    const r = await bare.request(`/v1/webinars/${w.id}/recordings/upload`, { method: 'POST', headers: { Authorization: `Bearer ${keyA}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ content_type: 'video/mp4', size_bytes: 1 }) });
    expect(r.status).toBe(503);
  });
});

describe('replay access', () => {
  it('gated: page redirects to registration, media needs the token, other webinar tokens and tenants do not work', async () => {
    const w = await webinar({ page: { replay: { enabled: true } } });
    const other = await webinar({}, keyB);
    const reg = await register(w, 'ann@x.example');
    const foreign = await register(other, 'bob@x.example', keyB);
    await end(w);
    const rid = await readyRec(w);
    const page = await app.request(`/w/${w.slug}/replay`);
    expect(page.status).toBe(303);
    expect(page.headers.get('location')).toBe(`/w/${w.slug}`);
    expect((await app.request(`/replay/${rid}/video.mp4`)).status).toBe(403);
    expect((await app.request(`/w/${w.slug}/replay?r=${foreign.join_token}`)).status).toBe(404);
    expect((await app.request(`/replay/${rid}/video.mp4?r=${foreign.join_token}`)).status).toBe(404);
    const mine = await app.request(`/w/${w.slug}/replay?r=${reg.join_token}`);
    expect(mine.status).toBe(200);
    const html = await mine.text();
    expect(html).toContain(`data-hls="/replay/${rid}/hls/master.m3u8?r=${reg.join_token}"`);
    expect(html).toContain('playsinline');
    expect(mine.headers.get('cache-control')).toBe('no-store');
    expect(mine.headers.get('referrer-policy')).toBe('no-referrer');
    const csp = mine.headers.get('content-security-policy')!;
    expect(csp).toContain('https://cdnjs.cloudflare.com/ajax/libs/hls.js/1.6.15/hls.min.js');
    expect(csp).toContain(`media-src 'self' blob: ${new URL(s3cfg.endpoint).origin}`);
    const mp4 = await app.request(`/replay/${rid}/video.mp4?r=${reg.join_token}`);
    expect(mp4.status).toBe(302);
    expect(mp4.headers.get('location')).toMatch(new RegExp(`^${s3cfg.endpoint}/${s3cfg.bucket}/t/.+/master\\.mp4\\?X-Amz-Algorithm=`));
    // Registration page of the ended webinar is now a replay sign-up.
    const reg2 = await app.request(`/w/${w.slug}`);
    expect(await reg2.text()).toContain('Watch the replay');
  });
  it('ungated: anyone can watch; disabled: 404; deadline passed: 410 page and media', async () => {
    const w = await webinar({ page: { replay: { enabled: true, gated: false, deadline_at: '2026-12-05T00:00:00Z' } } });
    await end(w);
    const rid = await readyRec(w);
    const open = await app.request(`/w/${w.slug}/replay`);
    expect(open.status).toBe(200);
    expect(await open.text()).toContain('Available until <time class="day" datetime="2026-12-05">5 December 2026</time>');
    expect((await app.request(`/replay/${rid}/poster.jpg`)).status).toBe(302);
    NOW = new Date('2026-12-06T00:00:00Z');
    const gone = await app.request(`/w/${w.slug}/replay`);
    expect(gone.status).toBe(410);
    expect(await gone.text()).toContain('no longer available');
    expect((await app.request(`/replay/${rid}/poster.jpg`)).status).toBe(410);
    const off = await webinar();
    await end(off);
    expect((await app.request(`/w/${off.slug}/replay`)).status).toBe(404);
  });
  it('shows "almost ready" while the recording is processing', async () => {
    const w = await webinar({ page: { replay: { enabled: true, gated: false } } });
    await end(w);
    const r = await app.request(`/w/${w.slug}/replay`);
    expect(r.status).toBe(200);
    expect(await r.text()).toContain('The replay is almost ready');
  });
  it('on-demand: registration page signs up for the replay and lands on it', async () => {
    const w = await webinar({ on_demand: true, page: { language: 'nl' } });
    await readyRec(w);
    const page = await (await app.request(`/w/${w.slug}`)).text();
    expect(page).toContain('Bekijk de opname');
    expect(page).toContain('On demand');
    const res = await app.request(`/w/${w.slug}`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Forwarded-For': '10.6.0.1' }, body: 'name=Ann&email=ann%40x.example' });
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toMatch(new RegExp(`^/w/${w.slug}/replay\\?r=[0-9a-f-]{36}$`));
    expect((await sql`select kind from mail_outbox`).map((r) => r.kind)).toEqual(['replay_access']);
  });
});

describe('replay mails', () => {
  const resend = () => {
    const sent: any[] = [];
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init!.body));
      const list = String(url).endsWith('/emails/batch') ? body : [body];
      const data = list.map((b: any) => { sent.push(b); return { id: `re_${sent.length}` }; });
      return new Response(JSON.stringify(String(url).endsWith('/emails/batch') ? { data } : data[0]), { status: 200 });
    });
    return { sent, send: resendSender({ apiKey: 're_test', from: 'x <x@x.example>', ratePerSec: 1000 }, fetchMock as never) };
  };
  it('segments attended and no-shows, respects unsubscribe and notify, and sends once', async () => {
    const w = await webinar({ page: { replay: { enabled: true, deadline_at: '2026-12-15T00:00:00Z' } } });
    const came = await register(w, 'came@x.example');
    const missed = await register(w, 'missed@x.example');
    const unsub = await register(w, 'unsub@x.example');
    await call('POST', `/v1/webinars/${w.id}/registrations`, { email: 'quiet@x.example', name: 'Quiet', notify: false });
    await sql`insert into funnel_events (tenant_id, webinar_id, registration_id, type) values (${w.tenant_id}, ${w.id}, ${came.id}, 'joined')`;
    await sql`update registrations set unsubscribed_at = now() where id = ${unsub.id}`;
    await sql`delete from mail_outbox`;
    // Not ended yet: nothing.
    const rid = await readyRec(w);
    expect(await onRecordingReady(sql, rid, NOW)).toEqual({ queued: 0, reason: 'not_ended' });
    await end(w);
    expect(await onRecordingReady(sql, rid, NOW)).toEqual({ queued: 2 });
    expect(await onRecordingReady(sql, rid, NOW)).toEqual({ queued: 0 }); // idempotent
    const again = await json(await call('POST', `/v1/webinars/${w.id}/replay/send`, { segment: 'noshow' }));
    expect(again).toEqual({ queued: 0, segment: 'noshow' });
    const rows = await sql`select r.email, o.kind from mail_outbox o join registrations r on r.id = o.registration_id order by r.email`;
    expect(rows.map((r) => `${r.email}:${r.kind}`)).toEqual(['came@x.example:replay_attended', 'missed@x.example:replay_noshow']);
    const m = resend();
    expect((await tick(sql, { send: m.send, from: 'x <x@x.example>', publicUrl: BASE, now: () => NOW })).sent).toBe(2);
    const toCame = m.sent.find((x) => x.to[0] === 'came@x.example');
    const toMissed = m.sent.find((x) => x.to[0] === 'missed@x.example');
    expect(toCame.subject).toBe('The recording: Close more deals');
    expect(toMissed.subject).toBe('Missed it? Watch the replay: Close more deals');
    expect(toCame.text).toContain(`${BASE}/w/${w.slug}/replay?r=${came.join_token}`);
    expect(toMissed.text).toContain('The replay is available until 15 December 2026.');
    expect(toMissed.headers['List-Unsubscribe']).toMatch(/^<https:\/\/wc\.example\/u\/[0-9a-f-]{36}>$/);
    for (const x of m.sent) expect(`${x.subject}${x.text}${x.html}`).not.toMatch(/\u2014|\u2013/); // no em or en dashes
    // Someone registering for the replay afterwards gets the access mail, not a no-show mail.
    const late = await json(await call('POST', `/public/v1/webinars/${w.id}/registrations`, { name: 'Late', email: 'late@x.example' }, (await sql`select publishable_key from tenants where id = ${w.tenant_id}`)[0]!.publishable_key));
    expect(late.replay_url).toBe(`${BASE}/w/${w.slug}/replay?r=${late.token}`);
    expect((await json(await call('POST', `/v1/webinars/${w.id}/replay/send`, { segment: 'all' }))).queued).toBe(0);
    expect((await sql`select kind from mail_outbox o join registrations r on r.id = o.registration_id where r.email = 'late@x.example'`).map((r) => r.kind)).toEqual(['replay_access']);
    // After the deadline nothing goes out any more.
    NOW = new Date('2026-12-16T00:00:00Z');
    expect((await call('POST', `/v1/webinars/${w.id}/replay/send`, { segment: 'all' })).status).toBe(409);
  });
  it('mails are off for the webinar: nothing queued; Dutch copy without dashes', async () => {
    const off = await webinar({ emails_enabled: false, page: { replay: { enabled: true } } });
    await register(off, 'a@x.example');
    await end(off);
    expect(await onRecordingReady(sql, await readyRec(off), NOW)).toEqual({ queued: 0, reason: 'emails_disabled' });
    const nl = await webinar({ page: { language: 'nl', replay: { enabled: true } } });
    await register(nl, 'b@x.example');
    await sql`delete from mail_outbox`;
    await end(nl);
    await onRecordingReady(sql, await readyRec(nl), NOW);
    const m = resend();
    await tick(sql, { send: m.send, from: 'x <x@x.example>', publicUrl: BASE, now: () => NOW });
    expect(m.sent[0].subject).toBe('Gemist? Kijk de opname terug: Close more deals');
    expect(m.sent[0].text).toContain('Bekijk de opname');
  });
  it('test_to needs mail configured', async () => {
    const w = await webinar({ page: { replay: { enabled: true } } });
    await end(w);
    await readyRec(w);
    expect((await call('POST', `/v1/webinars/${w.id}/replay/send`, { test_to: 'me@x.example' })).status).toBe(503);
    const sent: any[] = [];
    const withMail = createApp(sql, { ...cfg, mail: { apiKey: 'x', from: 'x <x@x.example>' } }, { now: () => NOW, storage, send: (async (m: any) => { sent.push(m); return { id: 'm1' }; }) as never });
    const r = await withMail.request(`/v1/webinars/${w.id}/replay/send`, { method: 'POST', headers: { Authorization: `Bearer ${keyA}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ segment: 'attended', test_to: 'me@x.example' }) });
    expect(await r.json()).toEqual({ test_sent: true, kind: 'replay_attended', provider_id: 'm1' });
    expect(sent[0].subject).toBe('[Test] The recording: Close more deals');
    expect(await sql`select * from mail_outbox`).toHaveLength(0);
  });
});

describe('egress webhooks', () => {
  it('starts recording when a host publishes (once), at 1080p30 H.264 High capped at 3 Mbit/s; egress_ended queues the transcode', async () => {
    const w = await webinar();
    expect((await signed(ev('track_published', w, { participant: { sid: 'PA_v', identity: 'viewer:x' } }))).status).toBe(200);
    expect(egress.startRoomCompositeEgress).not.toHaveBeenCalled();
    await signed(ev('track_published', w, { participant: { sid: 'PA_h', identity: 'host:1' } }));
    await signed(ev('track_published', w, { participant: { sid: 'PA_h', identity: 'host:1' } })); // second track
    expect(egress.startRoomCompositeEgress).toHaveBeenCalledTimes(1);
    const [room, out, opts] = egress.startRoomCompositeEgress.mock.calls[0] as unknown as [string, any, any];
    expect(room).toBe(roomName(w.tenant_id, w.id));
    expect(out.filepath).toMatch(new RegExp(`^t/${w.tenant_id}/w/${w.id}/r/[0-9a-f-]{36}/original\\.mp4$`));
    expect(out.output.value).toMatchObject({ bucket: s3cfg.bucket, endpoint: s3cfg.endpoint, forcePathStyle: true });
    expect(opts.layout).toBe('speaker');
    expect(opts.encodingOptions).toMatchObject({ width: 1920, height: 1080, framerate: 30, videoCodec: 3, videoBitrate: 3000, audioCodec: 2, audioBitrate: 128, audioFrequency: 48000, keyFrameInterval: 2 });
    const [rec] = await sql`select id, egress_id, status from recordings where webinar_id = ${w.id}`;
    expect(rec!.status).toBe('recording');
    const info = { egressId: rec!.egress_id, roomName: roomName(w.tenant_id, w.id), status: 'EGRESS_COMPLETE', fileResults: [{ filename: 'original.mp4', size: '1048576', duration: '61500000000' }] };
    expect((await signed({ ...ev('egress_ended', w), room: undefined, egressInfo: info }, 'wrong-secret-wrong-secret-wrong-secret')).status).toBe(401);
    const e = { ...ev('egress_ended', w), room: undefined, egressInfo: info };
    expect(await json(await signed(e))).toEqual({ ok: true, duplicate: false });
    expect(await json(await signed(e))).toEqual({ ok: true, duplicate: true });
    const [after] = await sql`select status, size_bytes, duration_s, next_attempt_at from recordings where id = ${rec!.id}`;
    expect(after).toMatchObject({ status: 'processing', size_bytes: '1048576', duration_s: '61.500' });
    // Ending the webinar stops running recordings first (none left now).
    await call('POST', `/v1/webinars/${w.id}/end`);
  });
  it('a failed egress marks the recording failed; record:false never records', async () => {
    const w = await webinar();
    await signed(ev('track_published', w, { participant: { sid: 'PA_h', identity: 'host:1' } }));
    const [rec] = await sql`select egress_id from recordings where webinar_id = ${w.id}`;
    await signed({ ...ev('egress_ended', w), room: undefined, egressInfo: { egressId: rec!.egress_id, roomName: roomName(w.tenant_id, w.id), status: 'EGRESS_FAILED', error: 'chrome crashed' } });
    expect((await sql`select status, error from recordings where webinar_id = ${w.id}`)[0]).toEqual({ status: 'failed', error: 'chrome crashed' });
    const quiet = await webinar({ record: false });
    await signed(ev('track_published', quiet, { participant: { sid: 'PA_h2', identity: 'host:2' } }));
    expect(egress.startRoomCompositeEgress).toHaveBeenCalledTimes(1);
  });
  it('POST /end stops a running recording', async () => {
    const w = await webinar();
    await signed(ev('track_published', w, { participant: { sid: 'PA_h', identity: 'host:1' } }));
    const rooms = { deleteRoom: vi.fn(async () => {}) };
    const a2 = createApp(sql, cfg, { now: () => NOW, egress: egress as never, storage, rooms });
    await a2.request(`/v1/webinars/${w.id}/end`, { method: 'POST', headers: { Authorization: `Bearer ${keyA}` } });
    expect(egress.stopEgress).toHaveBeenCalledTimes(1);
  });
});

describe('transcode', () => {
  it('never upscales and keeps keyframes aligned', () => {
    expect(ladderFor({ height: 2160 }).map((r) => r.name)).toEqual(['1080p', '720p', '480p']);
    expect(ladderFor({ height: 720 }).map((r) => r.name)).toEqual(['720p', '480p']);
    expect(ladderFor({ height: 360 }).map((r) => r.name)).toEqual(['360p']);
    const a = ffmpegArgs('in.mov', 'out', { duration: 60, width: 3840, height: 2160, fps: 60, hasAudio: true, hasVideo: true }).join(' ');
    expect(a).toContain('fps=30,split=4');
    expect(a).toContain('[m]scale=-2:1080');
    expect(a).toContain('-crf 23 -g 60 -keyint_min 60 -sc_threshold 0');
    expect(a).toContain('-maxrate 3000k -bufsize 6000k');
    expect(a).toContain('-movflags +faststart');
    expect(a).toContain('-maxrate:v:0 2500k -bufsize:v:0 5000k -maxrate:v:1 1400k -bufsize:v:1 2800k -maxrate:v:2 700k');
    expect(a).toContain('-hls_time 6');
    expect(a).toContain('v:0,a:0,name:1080p v:1,a:1,name:720p v:2,a:2,name:480p');
    const silent = ffmpegArgs('in.webm', 'out', { duration: 60, width: 640, height: 480, fps: 25, hasAudio: false, hasVideo: true }).join(' ');
    expect(silent).not.toContain('0:a:0');
    expect(silent).toContain('v:0,name:480p');
    // Hardened input: demuxer from our own extension, file protocol only.
    expect(a).toContain('-protocol_whitelist file -f mov -i in.mov');
    expect(silent).toContain('-protocol_whitelist file -f matroska -i in.webm');
  });
  it('uploaded file -> master + HLS + poster in the bucket, original deleted, replay mails queued, playlists and segments served with the token', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wc-test-'));
    const src = join(dir, 'old.webm');
    execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=854x480:rate=25', '-f', 'lavfi', '-i', 'sine=frequency=330:sample_rate=48000',
      '-t', '4', '-c:v', 'libvpx', '-b:v', '500k', '-c:a', 'libopus', src]);
    const w = await webinar({ on_demand: true, title: 'Old webinar' });
    const reg = await register(w, 'early@x.example'); // registered before the recording was ready
    const up = await json(await call('POST', `/v1/webinars/${w.id}/recordings/upload`, { content_type: 'video/webm', size_bytes: statSync(src).size }));
    expect((await fetch(up.upload.url, { method: 'PUT', headers: { 'Content-Type': 'video/webm' }, body: readFileSync(src) })).status).toBe(200);
    expect((await call('POST', `/v1/webinars/${w.id}/recordings/${up.recording_id}/complete`)).status).toBe(202);
    const id = await transcodeNext(sql, { storage, now: () => NOW, preset: 'veryfast', ladderPreset: 'veryfast', onReady: (rid) => onRecordingReady(sql, rid, NOW).then(() => {}) });
    expect(id).toBe(up.recording_id);
    const [rec] = await sql`select * from recordings where id = ${id!}`;
    expect(rec).toMatchObject({ status: 'ready', width: 854, height: 480, error: null });
    expect(Number(rec!.duration_s)).toBeCloseTo(4, 0);
    expect(rec!.renditions.map((r: any) => r.name)).toEqual(['480p']);
    expect(await storage.head(rec!.original_key)).toBeUndefined(); // WC_KEEP_ORIGINALS=false
    expect(rec!.original_deleted_at).not.toBeNull();
    expect((await storage.head(rec!.master_key))?.contentType).toBe('video/mp4');
    expect((await sql`select duration_min from webinars where id = ${w.id}`)[0]!.duration_min).toBe(1);
    expect((await sql`select kind from mail_outbox where registration_id = ${reg.id}`).map((r) => r.kind)).toEqual(['replay_access']);
    const q = `?r=${reg.join_token}`;
    const master = await (await app.request(`/replay/${id}/hls/master.m3u8${q}`)).text();
    expect(master).toContain(`480p/index.m3u8${q}`);
    const variant = await (await app.request(`/replay/${id}/hls/480p/index.m3u8${q}`)).text();
    expect(variant).toMatch(/#EXT-X-MAP:URI="init(_0)?\.mp4\?r=[0-9a-f-]{36}"/);
    expect(variant).toContain(`seg_0000.m4s${q}`);
    expect((await app.request(`/replay/${id}/hls/480p/index.m3u8`)).status).toBe(403); // gated: token required
    expect((await app.request(`/replay/${id}/hls/480p/..%2F..%2Fmaster.mp4${q}`)).status).toBe(404);
    const seg = await app.request(`/replay/${id}/hls/480p/seg_0000.m4s${q}`);
    expect(seg.status).toBe(302);
    const bytes = await fetch(seg.headers.get('location')!);
    expect(bytes.status).toBe(200);
    expect(bytes.headers.get('content-type')).toBe('video/iso.segment');
    // Beacons: play + progress (once per bucket) land in the funnel.
    const beacon = (b: unknown) => app.request(`/replay/${id}/beacon`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '10.5.0.1' }, body: JSON.stringify(b) });
    expect((await beacon({ r: reg.join_token, event: 'play' })).status).toBe(204);
    await beacon({ r: reg.join_token, event: 'progress', pct: 50 });
    await beacon({ r: reg.join_token, event: 'progress', pct: 50 });
    expect((await beacon({ r: reg.join_token, event: 'progress', pct: 33 })).status).toBe(400);
    expect((await beacon({ event: 'play' })).status).toBe(404); // gated: anonymous beacons are not counted
    const f = await json(await call('GET', `/v1/webinars/${w.id}/funnel`));
    expect(f.replay_steps.slice(0, 3)).toEqual([
      { step: 'replay_view', count: 1, conversion_from_previous: 1 },
      { step: 'replay_watched_25', count: 0, conversion_from_previous: 0 },
      { step: 'replay_watched_50', count: 1, conversion_from_previous: null },
    ]);
    const tl = await json(await call('GET', `/v1/registrations/${reg.id}/timeline`));
    expect(tl.events.map((e: any) => e.type)).toEqual(['registered', 'replay_view', 'replay_watched']);
    // Delete removes the objects too.
    expect((await call('DELETE', `/v1/webinars/${w.id}/recordings/${id}`)).status).toBe(204);
    expect(await storage.list(`t/${w.tenant_id}/w/${w.id}/`)).toEqual([]);
  }, 240_000);
});

describe('launch base gates: billing, tenant deletion, GDPR', () => {
  /** A ready recording with real objects in the bucket, under the recording's own prefix. */
  const recWithFiles = async (w: { id: string; tenant_id: string }) => {
    const id = await readyRec(w);
    const prefix = `t/${w.tenant_id}/w/${w.id}/r/${id}/`;
    await sql`update recordings set master_key = ${`${prefix}master.mp4`}, hls_prefix = ${`${prefix}hls/`}, poster_key = ${`${prefix}poster.jpg`} where id = ${id}`;
    for (const k of ['master.mp4', 'poster.jpg', 'hls/master.m3u8', 'hls/480p/seg_0000.m4s']) await storage.put(`${prefix}${k}`, 'x', 'application/octet-stream');
    return { id, prefix };
  };

  it('billing gate: writes on recordings answer 402, reads work, deleting a recording passes (GDPR); public media 410', async () => {
    const w = await webinar({ page: { replay: { enabled: true, gated: false } } });
    await end(w);
    const { id } = await recWithFiles(w);
    await sql`update tenants set billing_status = 'canceled' where id = ${w.tenant_id}`;
    expect((await call('POST', `/v1/webinars/${w.id}/recordings/upload`, { content_type: 'video/mp4', size_bytes: 10 })).status).toBe(402);
    expect((await call('POST', `/v1/webinars/${w.id}/replay/send`, {})).status).toBe(402);
    expect((await call('GET', `/v1/webinars/${w.id}/recordings`)).status).toBe(200);
    expect((await call('POST', `/v1/webinars/${w.id}/recording/stop`)).status).toBe(200); // only lowers cost, like /end
    expect((await app.request(`/replay/${id}/video.mp4`)).status).toBe(410);
    expect((await app.request(`/w/${w.slug}/replay`)).status).toBe(410);
    expect((await call('DELETE', `/v1/webinars/${w.id}/recordings/${id}`)).status).toBe(204);
    expect(await storage.list(`t/${w.tenant_id}/`)).toEqual([]);
  });

  it('no recording starts for a tenant past the billing gate', async () => {
    const w = await webinar();
    await sql`update tenants set billing_status = 'canceled' where id = ${w.tenant_id}`;
    await signed(ev('track_published', w, { participant: { sid: 'PA_h', identity: 'host:1' } }));
    expect(egress.startRoomCompositeEgress).not.toHaveBeenCalled();
  });

  it('strict bodies: unknown fields are a 400', async () => {
    const w = await webinar({ on_demand: true });
    const r = await call('POST', `/v1/webinars/${w.id}/recordings/upload`, { content_type: 'video/mp4', size_bytes: 10, extra: 1 });
    expect(r.status).toBe(400);
    expect((await json(r)).error.details.unknown_fields).toEqual(['extra']);
    expect((await call('POST', '/v1/webinars', { title: 'x', on_demand: true, max_viewers: 10, kind: 'live' })).status).toBe(400);
    expect((await call('POST', '/v1/webinars', { title: 'x', max_viewers: 10 })).status).toBe(400); // live needs starts_at and duration_min
    expect((await call('PATCH', `/v1/webinars/${w.id}`, { record: false })).status).toBe(200);
  });

  it('plan cap applies to on-demand webinars too', async () => {
    await sql`update tenants set plan = 'starter', billing_status = 'active' where id = ${tenantA}`;
    const r = await call('POST', '/v1/webinars', { title: 'x', on_demand: true, max_viewers: 31 });
    expect(r.status).toBe(400);
    expect((await json(r)).error.code).toBe('max_viewers_too_high');
  });

  it('tenant export lists recordings; deleting a webinar deletes its recording rows and files, other tenants untouched', async () => {
    const w = await webinar({ on_demand: true });
    const other = await webinar({ on_demand: true }, keyB);
    const mine = await recWithFiles(w);
    const theirs = await recWithFiles(other);
    const exp = await json(await call('GET', '/v1/tenant/export'));
    expect(exp.recordings.map((r: any) => r.id)).toEqual([mine.id]);
    expect(exp.complete).toBe(true);
    expect((await call('DELETE', `/v1/webinars/${other.id}`)).status).toBe(404); // not A's
    expect((await call('DELETE', `/v1/webinars/${w.id}`)).status).toBe(200);
    expect(await sql`select id from recordings where webinar_id = ${w.id}`).toHaveLength(0);
    expect(await storage.list(`t/${w.tenant_id}/`)).toEqual([]);
    expect(await storage.list(theirs.prefix)).toHaveLength(4);
  });

  it('account delete: frozen (410) at once; 30 days later the retention purge erases recording rows and files', async () => {
    const w = await webinar({ on_demand: true });
    const other = await webinar({ on_demand: true }, keyB);
    const mine = await recWithFiles(w);
    await storage.put(`t/${w.tenant_id}/orphan.bin`, 'x', 'application/octet-stream'); // anything else under the tenant prefix goes too
    const theirs = await recWithFiles(other);
    expect((await call('DELETE', '/v1/tenant', { confirm: 'DELETE' })).status).toBe(202);
    expect((await call('GET', `/v1/webinars/${w.id}/recordings`)).status).toBe(410);
    expect((await json(await call('GET', `/v1/webinars/${w.id}/recordings`))).error.code).toBe('tenant_deleted');
    expect((await app.request(`/replay/${mine.id}/video.mp4`)).status).toBe(404); // public media gone with the account
    // Not yet: inside the 30 days nothing is erased.
    expect((await purge(sql, NOW, 5000, storage)).tenants_erased).toBe(0);
    expect(await storage.list(mine.prefix)).toHaveLength(4);
    // Storage down: the tenant stays (rows and files), the next pass retries.
    const later = new Date(NOW.getTime() + 31 * 86_400_000);
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const broken = { deletePrefix: vi.fn(async () => { throw new Error('bucket down'); }) };
    expect((await purge(sql, later, 5000, broken)).tenants_erased).toBe(0);
    expect(err).toHaveBeenCalledWith('retention: tenant erase failed', expect.any(Error));
    err.mockRestore();
    expect(await sql`select id from recordings where id = ${mine.id}`).toHaveLength(1);
    expect((await purge(sql, later, 5000, storage)).tenants_erased).toBe(1);
    expect(await sql`select id from recordings where tenant_id = ${w.tenant_id}`).toHaveLength(0);
    expect(await storage.list(`t/${w.tenant_id}/`)).toEqual([]);
    expect(await storage.list(theirs.prefix)).toHaveLength(4);
    expect(await sql`select id from recordings where id = ${theirs.id}`).toHaveLength(1);
  });

  it('recording routes are tenant-scoped: another tenant gets 404 on every one', async () => {
    const w = await webinar({ on_demand: true });
    const { id } = await recWithFiles(w);
    for (const [m, p, b] of [
      ['GET', `/v1/webinars/${w.id}/recordings`], ['POST', `/v1/webinars/${w.id}/recording/start`], ['POST', `/v1/webinars/${w.id}/recording/stop`],
      ['POST', `/v1/webinars/${w.id}/recordings/${id}/complete`], ['DELETE', `/v1/webinars/${w.id}/recordings/${id}`], ['POST', `/v1/webinars/${w.id}/replay/send`, {}],
    ] as [string, string, unknown?][]) expect((await call(m, p, b, keyB)).status, `${m} ${p}`).toBe(404);
    expect(await storage.list(`t/${w.tenant_id}/`)).toHaveLength(4);
  });

  it('dry runs of the recording writes keep every row, file and mail and call no egress', async () => {
    const w = await webinar({ on_demand: true });
    const { id } = await recWithFiles(w);
    await sql`update webinars set page = page || ${sql.json({ replay: { enabled: true } } as never)} where id = ${w.id}`;
    const live = await webinar();
    const live2 = await webinar();
    await sql`update webinars set status = 'live' where id in ${sql([live.id, live2.id])}`;
    await sql`insert into recordings (tenant_id, webinar_id, source, status, egress_id) values (${live2.tenant_id}, ${live2.id}, 'egress', 'recording', 'EG_running')`;
    const rows = async () => JSON.stringify(await sql`select * from recordings order by id`);
    const before = await rows(), files = await storage.list(`t/${w.tenant_id}/`), outbox = (await sql`select id from mail_outbox`).length;
    for (const [m, p, b] of [
      ['DELETE', `/v1/webinars/${w.id}/recordings/${id}`], ['DELETE', `/v1/webinars/${w.id}`],
      ['POST', `/v1/webinars/${live.id}/recording/start`], ['POST', `/v1/webinars/${live2.id}/recording/stop`],
      ['POST', `/v1/webinars/${w.id}/recordings/upload`, { content_type: 'video/mp4', size_bytes: 1000 }],
      ['POST', `/v1/webinars/${w.id}/replay/send`, {}],
    ] as [string, string, unknown?][]) {
      const r = await call(m, `${p}?dry_run=true`, b);
      expect(r.status, `${m} ${p}: ${await r.clone().text()}`).toBe(200);
      const out = await json(r);
      expect(out.dry_run, `${m} ${p}`).toBe(true);
      if (p.endsWith('/upload')) expect(out.result.upload, 'no real upload URL in a dry run').toBe('dry_run_placeholder');
    }
    expect(await rows()).toBe(before);
    expect(await storage.list(`t/${w.tenant_id}/`)).toEqual(files);
    expect(egress.startRoomCompositeEgress).not.toHaveBeenCalled();
    expect(egress.stopEgress).not.toHaveBeenCalled();
    expect((await sql`select id from mail_outbox`).length).toBe(outbox);
  });
});

describe('review fixes: transcode lease, egress key', () => {
  const tinyUpload = async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wc-test-'));
    const src = join(dir, 'tiny.mp4');
    execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=25', '-t', '2', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', src]);
    const w = await webinar({ on_demand: true });
    const up = await json(await call('POST', `/v1/webinars/${w.id}/recordings/upload`, { content_type: 'video/mp4', size_bytes: statSync(src).size }));
    expect((await fetch(up.upload.url, { method: 'PUT', headers: { 'Content-Type': 'video/mp4' }, body: readFileSync(src) })).status).toBe(200);
    expect((await call('POST', `/v1/webinars/${w.id}/recordings/${up.recording_id}/complete`)).status).toBe(202);
    return { w, id: up.recording_id as string };
  };

  it('DELETE recording and DELETE webinar answer 409 processing while a transcoder holds the lease', async () => {
    const w = await webinar({ on_demand: true });
    const id = await readyRec(w);
    await sql`update recordings set status = 'processing', next_attempt_at = ${new Date(NOW.getTime() + 10 * 60_000)} where id = ${id}`;
    const r = await call('DELETE', `/v1/webinars/${w.id}/recordings/${id}`);
    expect(r.status).toBe(409);
    expect((await json(r)).error.code).toBe('processing');
    const d = await call('DELETE', `/v1/webinars/${w.id}`);
    expect(d.status).toBe(409);
    expect((await json(d)).error.code).toBe('processing');
    // Waiting for its (next) attempt, no lease held: deletes go through.
    await sql`update recordings set next_attempt_at = ${new Date(NOW.getTime() - 60_000)} where id = ${id}`;
    expect((await call('DELETE', `/v1/webinars/${w.id}/recordings/${id}`)).status).toBe(204);
    expect((await call('DELETE', `/v1/webinars/${w.id}`)).status).toBe(200);
  });

  it('a recording deleted during its transcode leaves no files behind', async () => {
    const { w, id } = await tinyUpload();
    // The row disappears while ffmpeg runs (e.g. a delete right after the lease lapsed): uploads land, then get cleaned.
    const racing = { ...storage, putFile: async (key: string, file: string, type: string) => {
      if (key.endsWith('master.mp4')) await sql`delete from recordings where id = ${id}`;
      return storage.putFile(key, file, type);
    } };
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await transcodeNext(sql, { storage: racing as never, now: () => NOW, preset: 'ultrafast', ladderPreset: 'ultrafast' })).toBe(id);
    log.mockRestore();
    expect(await storage.list(`t/${w.tenant_id}/w/${w.id}/r/${id}/`)).toEqual([]);
  }, 120_000);

  it('egress uploads with WC_S3_EGRESS_KEY/SECRET when set, else the main key', async () => {
    const env = { WC_S3_ENDPOINT: 'http://s3.local', WC_S3_BUCKET: 'b', WC_S3_KEY: 'main', WC_S3_SECRET: 'mainsecret' };
    expect(storageFromEnv(env)).not.toHaveProperty('egressKey');
    expect(storageFromEnv({ ...env, WC_S3_EGRESS_KEY: 'eg', WC_S3_EGRESS_SECRET: 'egsecret' })).toMatchObject({ accessKey: 'main', egressKey: 'eg', egressSecret: 'egsecret' });
    expect(() => storageFromEnv({ ...env, WC_S3_EGRESS_KEY: 'eg' })).toThrow(/WC_S3_EGRESS_SECRET/);
    const egressS3 = (call: unknown[]) => ((call[1] as { output: { value: { accessKey: string; secret: string } } }).output.value);
    const w = await webinar();
    await startRecording(sql, egress as never, storage, w, NOW);
    expect(egressS3(egress.startRoomCompositeEgress.mock.calls[0] as unknown[])).toMatchObject({ accessKey: s3cfg.accessKey, secret: s3cfg.secret });
    await sql`delete from recordings`;
    const scoped = storageClient({ ...s3cfg, egressKey: 'egress-only', egressSecret: 'egress-secret' }, s3.fetch);
    await startRecording(sql, egress as never, scoped, w, NOW);
    expect(egressS3(egress.startRoomCompositeEgress.mock.calls[1] as unknown[])).toMatchObject({ accessKey: 'egress-only', secret: 'egress-secret' });
  });
});
