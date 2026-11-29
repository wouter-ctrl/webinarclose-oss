import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { AccessToken, RoomServiceClient, TokenVerifier } from 'livekit-server-sdk';
import { createApp, roomName } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { connect, migrate } from '../src/db.js';
import { createTenant } from '../src/keys.js';
import { documentedRoutes, servedRoutes } from './helpers/openapi.js';

// Tests truncate tables: refuse anything but the local dev database.
const dbUrl = new URL(process.env.WC_DATABASE_URL ?? 'postgres://unset');
if (!['127.0.0.1', 'localhost'].includes(dbUrl.hostname)) throw new Error(`refusing to test against ${dbUrl.hostname}`);

const cfg = loadConfig();
const sql = connect();
const app = createApp(sql, cfg);

let keyA: string, keyB: string, tenantA: string;

const call = (method: string, path: string, key?: string, body?: unknown) =>
  app.request(path, {
    method,
    headers: { ...(key ? { Authorization: `Bearer ${key}` } : {}), 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

const newWebinar = async (key: string, extra: Record<string, unknown> = {}) => {
  const res = await call('POST', '/v1/webinars', key, {
    title: 'Close more deals', starts_at: '2026-12-01T15:00:00Z', duration_min: 60, max_viewers: 80, ...extra,
  });
  expect(res.status).toBe(201);
  return (await res.json()) as { id: string; status: string; tenant_id: string };
};
const register = async (key: string, webinarId: string, email: string) => {
  const res = await call('POST', `/v1/webinars/${webinarId}/registrations`, key, { email, name: email.split('@')[0] });
  return (await res.json()) as { id: string; join_token: string };
};

// Signs a body the way LiveKit server does: a JWT whose sha256 claim is the body hash.
const signedWebhook = async (event: Record<string, unknown>, secret = cfg.livekitApiSecret) => {
  const body = JSON.stringify(event);
  const at = new AccessToken(cfg.livekitApiKey, secret);
  at.sha256 = createHash('sha256').update(body).digest('base64');
  return app.request('/livekit/webhook', {
    method: 'POST', headers: { Authorization: await at.toJwt(), 'Content-Type': 'application/webhook+json' }, body,
  });
};
let eventSeq = 0;
const lkEvent = (event: string, tenantId: string, webinarId: string, extra: Record<string, unknown> = {}, at = Date.now()) => ({
  id: `EV_test_${Date.now()}_${eventSeq++}`, event, createdAt: String(Math.floor(at / 1000)),
  room: { sid: 'RM_test', name: roomName(tenantId, webinarId) }, ...extra,
});

beforeAll(async () => {
  await migrate(sql);
});
beforeEach(async () => {
  await sql`truncate tenants cascade`;
  ({ apiKey: keyA, tenantId: tenantA } = await createTenant(sql, 'Tenant A', 'test'));
  ({ apiKey: keyB } = await createTenant(sql, 'Tenant B', 'live'));
});
afterAll(async () => {
  await sql.end();
});

describe('API key auth', () => {
  it('rejects missing, malformed and unknown keys', async () => {
    expect((await call('GET', '/v1/webinars')).status).toBe(401);
    expect((await call('GET', '/v1/webinars', 'not_a_key')).status).toBe(401);
    expect((await call('GET', '/v1/webinars', 'wc_test_doesnotexist')).status).toBe(401);
  });
  it('accepts a valid key, stores only its hash', async () => {
    expect(keyA).toMatch(/^wc_test_/);
    expect(keyB).toMatch(/^wc_live_/);
    expect((await call('GET', '/v1/webinars', keyA)).status).toBe(200);
    const rows = await sql`select key_hash from api_keys`;
    expect(rows.map((r) => r.key_hash)).toContain(createHash('sha256').update(keyA).digest('hex'));
    expect(JSON.stringify(rows)).not.toContain(keyA);
  });
  it('rejects a revoked key', async () => {
    await sql`update api_keys set revoked_at = now()`;
    expect((await call('GET', '/v1/webinars', keyA)).status).toBe(401);
  });
});

describe('tenant isolation', () => {
  it('tenant B cannot see or act on tenant A webinars', async () => {
    const w = await newWebinar(keyA);
    const reg = await register(keyA, w.id, 'ann@example.com');
    expect(((await (await call('GET', '/v1/webinars', keyB)).json()) as { data: unknown[] }).data).toHaveLength(0);
    for (const [method, path, body] of [
      ['GET', `/v1/webinars/${w.id}`],
      ['GET', `/v1/webinars/${w.id}/registrations`],
      ['POST', `/v1/webinars/${w.id}/registrations`, { email: 'x@example.com', name: 'X' }],
      ['POST', `/v1/webinars/${w.id}/join`, { role: 'viewer', join_token: reg.join_token }],
      ['POST', `/v1/webinars/${w.id}/join`, { role: 'host' }],
      ['POST', `/v1/webinars/${w.id}/end`],
      ['GET', `/v1/webinars/${w.id}/report`],
    ] as const) {
      expect((await call(method, path, keyB, body)).status, `${method} ${path}`).toBe(404);
    }
    expect((await call('GET', `/v1/webinars/${w.id}`, keyA)).status).toBe(200);
  });
});

describe('webinars and registrations', () => {
  it('validates input', async () => {
    const res = await call('POST', '/v1/webinars', keyA, { title: '', duration_min: -1 });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('invalid_request');
    expect((await call('GET', '/v1/webinars/not-a-uuid', keyA)).status).toBe(404);
  });
  it('rejects unknown fields with a 400 that names them (no silent drop)', async () => {
    type E = { error: { code: string; message: string; details: { unknown_fields: string[] } } };
    const base = { title: 'T', starts_at: '2026-12-01T15:00:00Z', duration_min: 60, max_viewers: 10 };
    const res = await call('POST', '/v1/webinars', keyA, { ...base, langauge: 'nl', colour: '#fff' });
    expect(res.status).toBe(400);
    const b = (await res.json()) as E;
    expect(b.error.code).toBe('invalid_request');
    expect(b.error.message).toBe('Unknown field(s): langauge, colour');
    expect(b.error.details.unknown_fields).toEqual(['langauge', 'colour']);
    const nested = (await (await call('POST', '/v1/webinars', keyA, { ...base, page: { language: 'nl', titel: 'x' } })).json()) as E;
    expect(nested.error.details.unknown_fields).toEqual(['page.titel']);
    expect((await sql`select count(*)::int as n from webinars`)[0]!.n).toBe(0);

    const w = await newWebinar(keyA);
    const reg = await call('POST', `/v1/webinars/${w.id}/registrations`, keyA, { email: 'a@example.com', name: 'A', company: 'X' });
    expect(((await reg.json()) as E).error.details.unknown_fields).toEqual(['company']);
    const join = await call('POST', `/v1/webinars/${w.id}/join`, keyA, { role: 'host', name: 'H', admin: true });
    expect(((await join.json()) as E).error.details.unknown_fields).toEqual(['admin']);
    // title is a PATCH field now; status and slug are not (status moves only via LiveKit and /end).
    const patch = await call('PATCH', `/v1/webinars/${w.id}`, keyA, { emails_enabled: false, status: 'ended', slug: 'x' });
    expect(((await patch.json()) as E).error.details.unknown_fields).toEqual(['status', 'slug']);
  });
  it('POST /v1/webinars applies page in the same call', async () => {
    const w = (await newWebinar(keyA, { page: { language: 'nl', title: 'Meer deals sluiten', timezone: 'Europe/Amsterdam' } })) as unknown as { page: Record<string, string> };
    expect(w.page).toEqual({ language: 'nl', title: 'Meer deals sluiten', timezone: 'Europe/Amsterdam' });
    const bad = await call('POST', '/v1/webinars', keyA, { title: 'T', starts_at: '2026-12-01T15:00:00Z', duration_min: 60, max_viewers: 10, page: { language: 'de' } });
    expect(bad.status).toBe(400);
    expect(((await newWebinar(keyA)) as unknown as { page: unknown }).page).toEqual({});
  });
  it('registration is idempotent per email', async () => {
    const w = await newWebinar(keyA);
    const first = await call('POST', `/v1/webinars/${w.id}/registrations`, keyA, { email: 'Ann@Example.com', name: 'Ann' });
    const again = await call('POST', `/v1/webinars/${w.id}/registrations`, keyA, { email: 'ann@example.com', name: 'Ann B' });
    expect([first.status, again.status]).toEqual([201, 200]);
    const list = (await (await call('GET', `/v1/webinars/${w.id}/registrations`, keyA)).json()) as { data: { name: string }[] };
    expect(list.data).toHaveLength(1);
    expect(list.data[0]!.name).toBe('Ann B');
  });
});

describe('plan caps on PATCH /v1/webinars/{id}', () => {
  type E = { error: { code: string; message: string; details: { limit: number; plan: string; plans: { plan: string; max_viewers: number }[] } } };
  const capApp = (planMaxViewers = { starter: 20, pro: 100, business: 300, scale: 750 }) => createApp(sql, { ...cfg, maxConcurrentViewers: 80, planMaxViewers });
  const patch = (a: ReturnType<typeof createApp>, id: string, max_viewers: number) => a.request(`/v1/webinars/${id}`, {
    method: 'PATCH', headers: { Authorization: `Bearer ${keyA}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ max_viewers }),
  });

  it('starter: raising to 21 is refused with the same error as POST, 20 is fine', async () => {
    const a = capApp();
    await sql`update tenants set plan = 'starter' where id = ${tenantA}`;
    const w = await newWebinar(keyA, { max_viewers: 10 });
    const res = await patch(a, w.id, 21);
    expect(res.status).toBe(400);
    const b = (await res.json()) as E;
    expect(b.error).toMatchObject({ code: 'max_viewers_too_high', details: { limit: 20, plan: 'starter' } });
    expect(b.error.message).toContain('starter plan allows 20');
    expect(b.error.details.plans).toEqual([
      { plan: 'starter', max_viewers: 20 }, { plan: 'pro', max_viewers: 80 }, { plan: 'business', max_viewers: 80 }, { plan: 'scale', max_viewers: 80 },
    ]);
    const ok = await patch(a, w.id, 20);
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { max_viewers: number }).max_viewers).toBe(20);
  });

  it('a webinar over the cap after a downgrade may keep or lower its value, not raise it', async () => {
    const a = capApp();
    const w = await newWebinar(keyA, { max_viewers: 80 }); // manual tenant: server cap 80
    await sql`update tenants set plan = 'starter' where id = ${tenantA}`;
    expect((await patch(a, w.id, 80)).status).toBe(200);
    expect((await patch(a, w.id, 50)).status).toBe(200);
    const up = await patch(a, w.id, 51);
    expect(up.status).toBe(400);
    expect(((await up.json()) as E).error.code).toBe('max_viewers_too_high');
    expect((await sql`select max_viewers from webinars where id = ${w.id}`)[0]!.max_viewers).toBe(50);
    // other fields still edit while the value stays over the cap
    expect((await call('PATCH', `/v1/webinars/${w.id}`, keyA, { title: 'Renamed' })).status).toBe(200);
  });

  it('respects cfg.planMaxViewers', async () => {
    const a = capApp({ starter: 12, pro: 60, business: 150, scale: 750 });
    await sql`update tenants set plan = 'starter' where id = ${tenantA}`;
    const w = await newWebinar(keyA, { max_viewers: 10 });
    const res = await patch(a, w.id, 13);
    expect(res.status).toBe(400);
    expect(((await res.json()) as E).error.details).toMatchObject({ limit: 12, plan: 'starter', plans: [{ plan: 'starter', max_viewers: 12 }, { plan: 'pro', max_viewers: 60 }, { plan: 'business', max_viewers: 80 }, { plan: 'scale', max_viewers: 80 }] });
    expect((await patch(a, w.id, 12)).status).toBe(200);
  });
});

describe('join tokens', () => {
  const verifier = () => new TokenVerifier(cfg.livekitApiKey, cfg.livekitApiSecret);

  it('create -> register -> viewer token is subscribe-only, no data (chat is server-relayed)', async () => {
    const w = await newWebinar(keyA);
    const reg = await register(keyA, w.id, 'ann@example.com');
    const res = await call('POST', `/v1/webinars/${w.id}/join`, keyA, { role: 'viewer', join_token: reg.join_token });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { token: string; livekit_url: string; room: string };
    expect(body.livekit_url).toBe(cfg.livekitUrl);
    expect(body.room).toBe(`${tenantA}:${w.id}`);
    const claims = await verifier().verify(body.token);
    expect(claims.sub).toBe(`viewer:${reg.id}`);
    expect(claims.video).toMatchObject({
      roomJoin: true, room: `${tenantA}:${w.id}`, canPublish: false, canSubscribe: true, canPublishData: false,
    });
  });
  it('host token can publish', async () => {
    const w = await newWebinar(keyA);
    const res = await call('POST', `/v1/webinars/${w.id}/join`, keyA, { role: 'host', name: 'Hanna Host' });
    const claims = await verifier().verify(((await res.json()) as { token: string }).token);
    expect(claims.sub).toMatch(/^host:/);
    expect(claims.name).toBe('Hanna Host');
    expect(claims.video).toMatchObject({ roomJoin: true, canPublish: true, canSubscribe: true, canPublishData: false });
  });
  it('viewer needs a registration of this webinar', async () => {
    const w = await newWebinar(keyA);
    const other = await newWebinar(keyA);
    const reg = await register(keyA, other.id, 'ann@example.com');
    const res = await call('POST', `/v1/webinars/${w.id}/join`, keyA, { role: 'viewer', join_token: reg.join_token });
    expect(res.status).toBe(404);
    expect((await call('POST', `/v1/webinars/${w.id}/join`, keyA, { role: 'viewer' })).status).toBe(400);
  });
  it('enforces max_viewers, allows a rejoin by an attendee already inside', async () => {
    const w = await newWebinar(keyA, { max_viewers: 2 });
    const [a, b, c] = [await register(keyA, w.id, 'a@x.io'), await register(keyA, w.id, 'b@x.io'), await register(keyA, w.id, 'c@x.io')];
    for (const r of [a, b]) {
      expect((await signedWebhook(lkEvent('participant_joined', tenantA, w.id, {
        participant: { sid: `PA_${r.id}`, identity: `viewer:${r.id}` },
      }))).status).toBe(200);
    }
    const full = await call('POST', `/v1/webinars/${w.id}/join`, keyA, { role: 'viewer', join_token: c.join_token });
    expect(full.status).toBe(409);
    expect(((await full.json()) as { error: { code: string } }).error.code).toBe('webinar_full');
    expect((await call('POST', `/v1/webinars/${w.id}/join`, keyA, { role: 'viewer', join_token: a.join_token })).status).toBe(200);
    expect((await call('POST', `/v1/webinars/${w.id}/join`, keyA, { role: 'host' })).status).toBe(200);
    // b leaves -> a seat frees up
    await signedWebhook(lkEvent('participant_left', tenantA, w.id, { participant: { sid: `PA_${b.id}`, identity: `viewer:${b.id}` } }));
    expect((await call('POST', `/v1/webinars/${w.id}/join`, keyA, { role: 'viewer', join_token: c.join_token })).status).toBe(200);
  });
  it('a new room (LiveKit restarted without participant_left) frees the seats of the old sessions', async () => {
    // 2026-11-27 chaos run: docker restart of LiveKit sent no participant_left/room_finished, only a new room_started.
    const w = await newWebinar(keyA, { max_viewers: 1 });
    const [a, b] = [await register(keyA, w.id, 'a@x.io'), await register(keyA, w.id, 'b@x.io')];
    const t0 = Date.now() - 60_000;
    await signedWebhook(lkEvent('room_started', tenantA, w.id, {}, t0));
    await signedWebhook(lkEvent('participant_joined', tenantA, w.id, { participant: { sid: 'PA_old', identity: `viewer:${a.id}` } }, t0 + 1000));
    expect((await call('POST', `/v1/webinars/${w.id}/join`, keyA, { role: 'viewer', join_token: b.join_token })).status).toBe(409);
    await signedWebhook(lkEvent('room_started', tenantA, w.id, {}, t0 + 30_000));
    expect((await call('POST', `/v1/webinars/${w.id}/join`, keyA, { role: 'viewer', join_token: b.join_token })).status).toBe(200);
    const [row] = await sql<{ seconds: number }[]>`select seconds from attendance where participant_sid = 'PA_old'`;
    expect(row!.seconds).toBe(29);
    expect(((await (await call('GET', `/v1/webinars/${w.id}`, keyA)).json()) as { status: string }).status).toBe('live');
  });
});

describe('LiveKit webhook', () => {
  it('rejects a bad signature, a tampered body and a missing header', async () => {
    const w = await newWebinar(keyA);
    const event = lkEvent('room_started', tenantA, w.id);
    expect((await signedWebhook(event, 'x'.repeat(64))).status).toBe(401);
    const body = JSON.stringify(event);
    const at = new AccessToken(cfg.livekitApiKey, cfg.livekitApiSecret);
    at.sha256 = createHash('sha256').update(body).digest('base64');
    const tampered = await app.request('/livekit/webhook', {
      method: 'POST', headers: { Authorization: await at.toJwt() }, body: body.replace('room_started', 'room_finished'),
    });
    expect(tampered.status).toBe(401);
    expect((await app.request('/livekit/webhook', { method: 'POST', body })).status).toBe(401);
    expect(((await (await call('GET', `/v1/webinars/${w.id}`, keyA)).json()) as { status: string }).status).toBe('scheduled');
  });
  it('accepts signed events: room_started -> live, room_finished -> paused (not ended); retries are idempotent', async () => {
    const w = await newWebinar(keyA);
    const started = lkEvent('room_started', tenantA, w.id);
    expect((await signedWebhook(started)).status).toBe(200);
    expect(((await (await call('GET', `/v1/webinars/${w.id}`, keyA)).json()) as { status: string }).status).toBe('live');
    const retry = (await (await signedWebhook(started)).json()) as { duplicate: boolean };
    expect(retry.duplicate).toBe(true);
    expect((await signedWebhook(lkEvent('room_finished', tenantA, w.id))).status).toBe(200);
    const after = (await (await call('GET', `/v1/webinars/${w.id}`, keyA)).json()) as { status: string; paused_at: string | null };
    expect(after.status).toBe('live');
    expect(after.paused_at).not.toBeNull();
    expect((await call('POST', `/v1/webinars/${w.id}/join`, keyA, { role: 'host' })).status).toBe(200);
    const [{ n }] = (await sql`select count(*)::int as n from events where webinar_id = ${w.id}`) as unknown as [{ n: number }];
    expect(n).toBe(2);
  });
  it('ignores a signed event for a room of another tenant', async () => {
    const w = await newWebinar(keyA);
    const [b] = await sql<{ tenant_id: string }[]>`select tenant_id from api_keys where mode = 'live'`;
    const res = await signedWebhook(lkEvent('room_started', b!.tenant_id, w.id));
    expect(await res.json()).toEqual({ ignored: true });
    expect(((await (await call('GET', `/v1/webinars/${w.id}`, keyA)).json()) as { status: string }).status).toBe('scheduled');
  });
});

describe('report', () => {
  it('sums seconds per attendee from join/leave webhooks, including a reconnect', async () => {
    const w = await newWebinar(keyA);
    const ann = await register(keyA, w.id, 'ann@example.com');
    const bob = await register(keyA, w.id, 'bob@example.com');
    await register(keyA, w.id, 'noshow@example.com');
    const t0 = Date.parse('2026-12-01T15:00:00Z');
    const p = (r: { id: string }, sid: string) => ({ participant: { sid, identity: `viewer:${r.id}` } });
    // Ann: 15:00-15:10, then reconnects (new sid joins before old left arrives) 15:10-15:30 => 1800 s
    await signedWebhook(lkEvent('participant_joined', tenantA, w.id, p(ann, 'PA_1'), t0));
    await signedWebhook(lkEvent('participant_joined', tenantA, w.id, p(ann, 'PA_2'), t0 + 600_000));
    await signedWebhook(lkEvent('participant_left', tenantA, w.id, p(ann, 'PA_1'), t0 + 600_000));
    await signedWebhook(lkEvent('participant_left', tenantA, w.id, p(ann, 'PA_2'), t0 + 1_800_000));
    // Bob: 15:05-15:06 => 60 s
    await signedWebhook(lkEvent('participant_joined', tenantA, w.id, p(bob, 'PB_1'), t0 + 300_000));
    await signedWebhook(lkEvent('participant_left', tenantA, w.id, p(bob, 'PB_1'), t0 + 360_000));
    // A host joining is not an attendee.
    await signedWebhook(lkEvent('participant_joined', tenantA, w.id, { participant: { sid: 'PH', identity: 'host:x' } }, t0));

    const rep = (await (await call('GET', `/v1/webinars/${w.id}/report`, keyA)).json()) as {
      registered: number; attended: number;
      attendees: { email: string; seconds_watched: number; sessions: number; first_join: string | null; last_leave: string | null }[];
    };
    expect(rep.registered).toBe(3);
    expect(rep.attended).toBe(2);
    expect(rep.attendees.map((a) => [a.email, a.seconds_watched, a.sessions])).toEqual([
      ['ann@example.com', 1800, 2], ['bob@example.com', 60, 1], ['noshow@example.com', 0, 0],
    ]);
    expect(rep.attendees[0]).toMatchObject({ first_join: '2026-12-01T15:00:00.000Z', last_leave: '2026-12-01T15:30:00.000Z' });
    expect(rep.attendees[2]).toMatchObject({ first_join: null, last_leave: null });
  });
});

describe('local LiveKit', () => {
  it('RoomServiceClient can create, list and delete a room', async () => {
    const rooms = new RoomServiceClient(cfg.livekitUrl, cfg.livekitApiKey, cfg.livekitApiSecret);
    const name = `test:${Date.now()}`;
    const created = await rooms.createRoom({ name, emptyTimeout: 60 });
    expect(created.name).toBe(name);
    expect((await rooms.listRooms([name])).map((r) => r.name)).toEqual([name]);
    await rooms.deleteRoom(name);
    expect(await rooms.listRooms([name])).toEqual([]);
  });
  it('POST /end deletes the LiveKit room and marks the webinar ended', async () => {
    const rooms = new RoomServiceClient(cfg.livekitUrl, cfg.livekitApiKey, cfg.livekitApiSecret);
    const w = await newWebinar(keyA);
    const name = roomName(tenantA, w.id);
    await rooms.createRoom({ name, emptyTimeout: 60 });
    const res = await call('POST', `/v1/webinars/${w.id}/end`, keyA);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { status: string }).status).toBe('ended');
    expect(await rooms.listRooms([name])).toEqual([]);
    // Ending a webinar whose room never existed is fine too.
    const w2 = await newWebinar(keyA);
    expect((await call('POST', `/v1/webinars/${w2.id}/end`, keyA)).status).toBe(200);
  });
});

describe('static', () => {
  it('answers /favicon.ico without a 404 (browsers request it on every hosted page)', async () => {
    expect((await app.request('/favicon.ico')).status).toBe(204);
  });
});

describe('openapi.yaml', () => {
  it('documents exactly the routes the app serves', async () => {
    const documented = await documentedRoutes();
    const served = servedRoutes(app.routes);
    expect(documented.sort()).toEqual(served.sort());
  });
});
