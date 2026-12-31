import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { AccessToken, RoomServiceClient, TrackType } from 'livekit-server-sdk';
import { createApp, roomName, type Config, type Deps } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { connect, migrate } from '../src/db.js';
import { createTenant } from '../src/keys.js';
import { RESUME_WINDOW_MS, monitorLive } from '../src/live.js';
import { planMaxViewers } from '../src/plans.js';

const dbUrl = new URL(process.env.WC_DATABASE_URL ?? 'postgres://unset');
if (!['127.0.0.1', 'localhost'].includes(dbUrl.hostname)) throw new Error(`refusing to test against ${dbUrl.hostname}`);

const base = loadConfig();
const sql = connect();
let key: string, tenantId: string;

// Fake LiveKit: who is in which room, and whether it answers at all.
let inRoom: Record<string, { identity: string; tracks: { type: TrackType; muted: boolean }[] }[]> = {};
let lkDown = false, diskFree = 0.5;
const deleted: string[] = [];
const rooms = {
  deleteRoom: async (r: string) => { deleted.push(r); },
  listRooms: async () => { if (lkDown) throw new Error('connect ECONNREFUSED'); await new Promise((r) => setTimeout(r, 20)); return []; },
  listParticipants: async (r: string) => {
    if (lkDown) throw new Error('connect ECONNREFUSED');
    if (!inRoom[r]) throw Object.assign(new Error('requested room does not exist'), { status: 404 });
    return inRoom[r];
  },
} as unknown as NonNullable<Deps['rooms']> & Parameters<typeof monitorLive>[1];
let clock = new Date('2026-12-01T15:00:00Z');
const mkApp = (cfg: Partial<Config> = {}) => createApp(sql, { ...base, healthToken: 'hc_secret', ...cfg }, { rooms, now: () => clock, statfs: async () => ({ bavail: diskFree * 1e6, blocks: 1e6, bsize: 4096 }) });
let app = mkApp();

const call = async (method: string, path: string, body?: unknown, auth: string | null = key) => {
  const res = await app.request(path, { method, headers: { ...(auth ? { Authorization: `Bearer ${auth}` } : {}), 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, json: (await res.json().catch(() => undefined)) as any, text: '' };
};
const page = async (path: string) => (await app.request(path)).text();
let seq = 0;
const hook = async (event: string, webinarId: string, extra: Record<string, unknown> = {}, at = clock.getTime()) => {
  const body = JSON.stringify({ id: `EV_live_${Date.now()}_${seq++}`, event, createdAt: String(Math.floor(at / 1000)), room: { sid: 'RM', name: roomName(tenantId, webinarId) }, ...extra });
  const t = new AccessToken(base.livekitApiKey, base.livekitApiSecret);
  t.sha256 = createHash('sha256').update(body).digest('base64');
  const res = await app.request('/livekit/webhook', { method: 'POST', headers: { Authorization: await t.toJwt() }, body });
  expect(res.status).toBe(200);
};
const webinar = async (extra: Record<string, unknown> = {}) => {
  const r = await call('POST', '/v1/webinars', { title: 'Resume me', starts_at: clock.toISOString(), duration_min: 60, max_viewers: 10, emails_enabled: false, ...extra });
  expect(r.status, JSON.stringify(r.json)).toBe(201);
  return r.json as { id: string; slug: string };
};
const row = async (id: string) => (await sql<{ status: string; paused_at: Date | null; host_track_at: Date | null }[]>`select status, paused_at, host_track_at from webinars where id = ${id}`)[0]!;
const host = (publishing = true) => ({ identity: 'host:1', tracks: publishing ? [{ type: TrackType.VIDEO, muted: false }] : [] });
const later = (ms: number) => { clock = new Date(clock.getTime() + ms); return clock; };

beforeAll(async () => { await migrate(sql); });
beforeEach(async () => {
  await sql`truncate tenants cascade`;
  ({ apiKey: key, tenantId } = await createTenant(sql, 'Live', 'test'));
  inRoom = {}; lkDown = false; diskFree = 0.5; deleted.length = 0; clock = new Date('2026-12-01T15:00:00Z'); app = mkApp();
});
afterAll(async () => { await sql.end(); });

describe('resumable webinars', () => {
  it('room_finished mid-webinar pauses: viewers see "right back", the host rejoins and it goes on', async () => {
    const w = await webinar();
    const reg = (await call('POST', `/v1/webinars/${w.id}/registrations`, { email: 'ann@x.io', name: 'Ann', notify: false })).json;
    await hook('room_started', w.id);
    await hook('participant_joined', w.id, { participant: { sid: 'PH', identity: 'host:1' } });
    expect(await page(`/w/${w.slug}/join?r=${reg.join_token}`)).toContain('id="player"');
    later(60_000);
    await hook('room_finished', w.id); // LiveKit crashed / room closed under us
    expect(await row(w.id)).toMatchObject({ status: 'live', paused_at: clock });
    const html = await page(`/w/${w.slug}/join?r=${reg.join_token}`);
    expect(html).toContain('The host will be right back');
    expect(html).toContain('http-equiv="refresh" content="15"');
    expect(html).not.toContain('has ended');
    expect((await call('POST', `/v1/webinars/${w.id}/join`, { role: 'host' })).status).toBe(200);
    await hook('room_started', w.id);
    await hook('participant_joined', w.id, { participant: { sid: 'PH2', identity: 'host:1' } });
    expect((await row(w.id)).paused_at).toBeNull();
    expect(await page(`/w/${w.slug}/join?r=${reg.join_token}`)).toContain('id="player"');
  });

  it('ends only after 30 minutes without a host, not before', async () => {
    const w = await webinar();
    await hook('room_started', w.id);
    const r = roomName(tenantId, w.id);
    inRoom[r] = [host()];
    await monitorLive(sql, rooms, clock);
    expect(await row(w.id)).toMatchObject({ status: 'live', paused_at: null, host_track_at: clock });
    inRoom[r] = [{ identity: 'viewer:x', tracks: [] }]; // host gone, viewers still in
    const gone = later(1000);
    expect(await monitorLive(sql, rooms, clock)).toMatchObject({ paused: 1, ended: 0 });
    expect((await row(w.id)).paused_at).toEqual(gone);
    later(RESUME_WINDOW_MS - 2000);
    await monitorLive(sql, rooms, clock);
    expect((await row(w.id)).status).toBe('live');
    later(2000);
    expect(await monitorLive(sql, rooms, clock)).toMatchObject({ ended: 1 });
    expect((await row(w.id)).status).toBe('ended');
    expect(deleted).toContain(r);
    expect((await sql`select type from events where webinar_id = ${w.id} and type like 'webinar_ended%'`).map((e) => e.type)).toEqual(['webinar_ended_no_host']);
  });

  it('the end after 30 minutes without a host records watch time for the funnel, like POST /end', async () => {
    clock = new Date(); // endWebinar closes sessions at the database's now()
    const w = await webinar();
    const reg = (await call('POST', `/v1/webinars/${w.id}/registrations`, { email: 'w@x.io', name: 'W', notify: false })).json;
    await hook('room_started', w.id);
    await hook('participant_joined', w.id, { participant: { sid: 'PW', identity: `viewer:${reg.id}` } }, clock.getTime() - 50 * 60_000);
    await monitorLive(sql, rooms, new Date(clock.getTime() - RESUME_WINDOW_MS - 1000)); // no host: paused
    expect(await monitorLive(sql, rooms, clock)).toMatchObject({ ended: 1 });
    const pcts = (await sql<{ pct: number }[]>`select (data->>'pct')::int as pct from funnel_events
      where webinar_id = ${w.id} and registration_id = ${reg.id} and type = 'watched' order by 1`).map((r) => r.pct);
    expect(pcts).toEqual([25, 50, 75]); // about 50 of 60 minutes
  });

  it('host back within the window clears the pause; a room that is gone counts as no host', async () => {
    const w = await webinar();
    await hook('room_started', w.id);
    await monitorLive(sql, rooms, clock); // no room at all (404)
    expect((await row(w.id)).paused_at).toEqual(clock);
    later(RESUME_WINDOW_MS - 60_000);
    inRoom[roomName(tenantId, w.id)] = [host(false)];
    await monitorLive(sql, rooms, clock);
    expect(await row(w.id)).toMatchObject({ status: 'live', paused_at: null });
    later(RESUME_WINDOW_MS);
    await monitorLive(sql, rooms, clock);
    expect((await row(w.id)).status).toBe('live');
  });

  it('LiveKit unreachable never pauses or ends anything', async () => {
    const w = await webinar();
    await hook('room_started', w.id);
    lkDown = true;
    later(2 * RESUME_WINDOW_MS);
    expect(await monitorLive(sql, rooms, clock)).toMatchObject({ unreachable: 1, ended: 0 });
    expect(await row(w.id)).toMatchObject({ status: 'live', paused_at: null });
  });

  it('an explicit POST /end is final: a later room_finished or host join changes nothing', async () => {
    const w = await webinar();
    await hook('room_started', w.id);
    expect((await call('POST', `/v1/webinars/${w.id}/end`)).json.status).toBe('ended');
    await hook('room_finished', w.id);
    expect(await row(w.id)).toMatchObject({ status: 'ended', paused_at: null });
    expect((await call('POST', `/v1/webinars/${w.id}/join`, { role: 'host' })).status).toBe(409);
  });
});

describe('capacity caps', () => {
  it('plan caps max_viewers with a clear error; manual tenants get the server cap', async () => {
    await sql`update tenants set plan = 'starter' where id = ${tenantId}`;
    const r = await call('POST', '/v1/webinars', { title: 'Big', starts_at: clock.toISOString(), duration_min: 60, max_viewers: 21 });
    expect(r.status).toBe(400);
    expect(r.json.error).toMatchObject({ code: 'max_viewers_too_high', details: { limit: 20, plan: 'starter' } });
    expect(r.json.error.message).toContain('starter plan allows 20');
    expect((await webinar({ max_viewers: 20 })).id).toBeTruthy();
    await sql`update tenants set plan = null where id = ${tenantId}`;
    const big = await call('POST', '/v1/webinars', { title: 'Big', starts_at: clock.toISOString(), duration_min: 60, max_viewers: 751 });
    expect(big.json.error.message).toContain('this server carries 750 viewers at once');
    await sql`update tenants set plan = 'business' where id = ${tenantId}`;
    expect((await call('POST', '/v1/webinars', { title: 'Big', starts_at: clock.toISOString(), duration_min: 60, max_viewers: 301 })).json.error.details.limit).toBe(300);
  });

  it('server-wide cap over all webinars: viewers see "full", the API says server_full', async () => {
    app = mkApp({ maxConcurrentViewers: 2 });
    const [w1, w2] = [await webinar({ max_viewers: 2 }), await webinar({ max_viewers: 2 })];
    const reg = async (w: { id: string }, e: string) => (await call('POST', `/v1/webinars/${w.id}/registrations`, { email: e, name: e, notify: false })).json;
    const [a, b, c] = [await reg(w1, 'a@x.io'), await reg(w2, 'b@x.io'), await reg(w2, 'c@x.io')];
    await hook('room_started', w1.id); await hook('room_started', w2.id);
    await hook('participant_joined', w1.id, { participant: { sid: 'PA', identity: `viewer:${a.id}` } });
    await hook('participant_joined', w2.id, { participant: { sid: 'PB', identity: `viewer:${b.id}` } });
    const r = await call('POST', `/v1/webinars/${w2.id}/join`, { role: 'viewer', join_token: c.join_token });
    expect(r.status).toBe(409);
    expect(r.json.error.code).toBe('server_full');
    expect(await page(`/w/${(w2 as { slug: string }).slug}/join?r=${c.join_token}`)).toContain('This webinar is full');
    expect((await call('POST', `/v1/webinars/${w2.id}/join`, { role: 'viewer', join_token: b.join_token })).status).toBe(200); // already inside
  });

  it('WC_PLAN_MAX_VIEWERS overrides per plan and refuses nonsense', () => {
    expect(planMaxViewers('pro=60, business=300')).toEqual({ starter: 20, pro: 60, business: 300, scale: 750 });
    expect(() => planMaxViewers('gold=5')).toThrow(/bad entry/);
    expect(() => planMaxViewers('pro=0')).toThrow(/bad entry/);
  });
});

describe('GET /health/deep', () => {
  it('does not exist without a token configured, refuses a wrong token', async () => {
    app = mkApp({ healthToken: undefined });
    expect((await call('GET', '/health/deep', undefined, 'x')).status).toBe(404);
    app = mkApp();
    expect((await call('GET', '/health/deep', undefined, 'wrong')).status).toBe(401);
    expect((await call('GET', '/health/deep', undefined, null)).status).toBe(401);
  });

  it('200 when DB, LiveKit, outbox and disk are fine', async () => {
    const r = await call('GET', '/health/deep', undefined, 'hc_secret');
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json).toMatchObject({ ok: true, checks: { db: { ok: true }, livekit: { ok: true }, outbox: { ok: true, failed_24h: 0, backlog: 0 }, disk: { ok: true } }, live: [] });
    expect(r.json.checks.disk.free_pct).toBe(50);
    expect(r.json.checks.livekit.ms).toBeGreaterThanOrEqual(15); // measured after the call, not before
  });

  it('503 on LiveKit down, failed mails, and a live webinar whose host video is gone > 60 s', async () => {
    const w = await webinar();
    const reg = (await call('POST', `/v1/webinars/${w.id}/registrations`, { email: 'f@x.io', name: 'F', notify: false })).json;
    await hook('room_started', w.id);
    later(30_000);
    let r = await call('GET', '/health/deep', undefined, 'hc_secret');
    expect(r.json.live).toEqual([expect.objectContaining({ id: w.id, ok: true, host_track_missing_s: 30 })]);
    later(31_000);
    r = await call('GET', '/health/deep', undefined, 'hc_secret');
    expect(r.status).toBe(503);
    expect(r.json.live[0]).toMatchObject({ ok: false, host_track_missing_s: 61 });
    await sql`insert into mail_outbox (tenant_id, registration_id, kind, status, send_at, next_attempt_at, attempts, last_error)
              values (${tenantId}, ${reg.id}, 'confirmation', 'failed', ${clock}, ${clock}, 5, 'boom')`;
    lkDown = true; diskFree = 0.05;
    r = await call('GET', '/health/deep', undefined, 'hc_secret');
    expect(r.json.checks).toMatchObject({ livekit: { ok: false, error: 'connect ECONNREFUSED' }, outbox: { ok: false, failed_24h: 1 }, db: { ok: true }, disk: { ok: false, free_pct: 5 } });
  });
});

describe('GET /health/deep recordings', () => {
  it('fails on a recording that failed in the last 24 h, not on an older one', async () => {
    const w = await webinar();
    const deep = async () => (await call('GET', '/health/deep', undefined, 'hc_secret')).json.checks.recordings;
    expect(await deep()).toEqual({ ok: true, failed_24h: 0 });
    const [rec] = await sql<{ id: string }[]>`insert into recordings (tenant_id, webinar_id, source, status, error, created_at)
      values (${tenantId}, ${w.id}, 'egress', 'failed', ${'no cpu '.repeat(50)}, ${clock}) returning id`;
    expect(await deep()).toEqual({ ok: false, failed_24h: 1, newest_id: rec!.id, newest_error: 'no cpu '.repeat(50).slice(0, 200) });
    later(25 * 3_600_000);
    expect(await deep()).toEqual({ ok: true, failed_24h: 0 });
  });
});

describe('local LiveKit', () => {
  it('listParticipants of a room that does not exist is an empty list (monitorLive: "no host")', async () => {
    const real = new RoomServiceClient(base.livekitUrl, base.livekitApiKey, base.livekitApiSecret);
    expect(await real.listParticipants(`test:none:${Date.now()}`)).toEqual([]);
  });
});
