import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { AccessToken } from 'livekit-server-sdk';
import { createApp, roomName, type Config } from '../src/app.js';
import { createTenant, insertKey, mintKey } from '../src/keys.js';
import { startDb } from './helpers/pglite.js';
import { documentedRoutes, servedRoutes } from './helpers/openapi.js';

// Tenants A and B in every test: every delete and export must stay inside the caller's tenant.
const NOW = new Date('2026-11-28T10:00:00Z');
const cfg: Config = { livekitUrl: 'ws://127.0.0.1:1', livekitApiKey: 'devkey', livekitApiSecret: 'x'.repeat(32), publicUrl: 'https://wc.example' };
let db: Awaited<ReturnType<typeof startDb>>;
let app: ReturnType<typeof createApp>;
type T = { tenantId: string; apiKey: string };
let A: T, B: T;

const call = (key: string, method: string, path: string, body?: unknown) => app.request(path, {
  method, headers: { Authorization: `Bearer ${key}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
  ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
});
const json = async (res: Response) => res.json() as Promise<any>;

async function webinar(t: T, title = 'Close more deals') {
  const res = await call(t.apiKey, 'POST', '/v1/webinars', {
    title, starts_at: '2026-12-10T15:00:00Z', duration_min: 60, max_viewers: 80,
    page: { ctas: [{ key: 'book', label: 'Book', url: 'https://x.example/book' }] },
  });
  expect(res.status).toBe(201);
  return json(res) as Promise<{ id: string; slug: string }>;
}
/** Registration via the API (queues mails, logs a funnel event), plus one attendance row and one LiveKit event. */
async function person(t: T, webinarId: string, email: string, name = 'Ann') {
  const res = await call(t.apiKey, 'POST', `/v1/webinars/${webinarId}/registrations`, { email, name });
  expect(res.status).toBe(201);
  const r = await json(res) as { id: string; join_token: string; unsub_token: string };
  await db.sql`insert into attendance (tenant_id, webinar_id, registration_id, participant_sid, joined_at, left_at)
               values (${t.tenantId}, ${webinarId}, ${r.id}, 'PA_1', '2026-12-10T15:00:00Z', '2026-12-10T15:20:00Z')`;
  await db.sql`insert into events (tenant_id, webinar_id, type, payload) values (${t.tenantId}, ${webinarId}, 'participant_joined',
    ${db.sql.json({ event: 'participant_joined', participant: { sid: 'PA_1', identity: `viewer:${r.id}`, name, metadata: '{"role":"viewer"}' } } as never)})`;
  return r;
}
// Signs a body the way LiveKit server does (same as test/api.test.ts): a JWT whose sha256 claim is the body hash.
let eventSeq = 0;
const signedWebhook = async (event: string, t: T, webinarId: string, participant: Record<string, unknown>) => {
  const body = JSON.stringify({
    id: `EV_gdpr_${eventSeq++}`, event, createdAt: String(Math.floor(NOW.getTime() / 1000)),
    room: { sid: 'RM_test', name: roomName(t.tenantId, webinarId) }, participant,
  });
  const at = new AccessToken(cfg.livekitApiKey, cfg.livekitApiSecret);
  at.sha256 = createHash('sha256').update(body).digest('base64');
  return app.request('/livekit/webhook', {
    method: 'POST', headers: { Authorization: await at.toJwt(), 'Content-Type': 'application/webhook+json' }, body,
  });
};
const count = async (table: string, where: string, id: string) =>
  (await db.sql.unsafe<{ n: number }[]>(`select count(*)::int as n from ${table} where ${where} = $1`, [id]))[0]!.n;
const childCounts = async (regId: string) => ({
  registrations: await count('registrations', 'id', regId),
  attendance: await count('attendance', 'registration_id', regId),
  mail_outbox: await count('mail_outbox', 'registration_id', regId),
  funnel_events: await count('funnel_events', 'registration_id', regId),
});
/**
 * Agentic data of one person (migrations 014-016): a chat message (pinned), a poll answer, a follow-up draft, a webhook
 * delivery of the chat event and an Idempotency-Key answer holding the registration. Needs a webhook (hook()) first.
 */
async function agentData(t: T, webinarId: string, regId: string, email: string) {
  const [m] = await db.sql<{ id: string }[]>`insert into live_events (tenant_id, webinar_id, registration_id, type, actor, data)
    values (${t.tenantId}, ${webinarId}, ${regId}, 'chat.message', 'viewer', ${db.sql.json({ text: 'what does it cost?', name: email, role: 'viewer', hidden: false })}) returning id`;
  await db.sql`update webinars set live_state = ${db.sql.json({ pinned: { event_id: Number(m!.id), text: 'what does it cost?', name: email, role: 'viewer' } })} where id = ${webinarId}`;
  const [p] = await db.sql<{ id: string }[]>`insert into polls (tenant_id, webinar_id, question, options, actor, status)
    values (${t.tenantId}, ${webinarId}, ${'Q ' + email}, ${['a', 'b']}, 'api', 'closed') returning id`;
  await db.sql`insert into poll_answers (poll_id, tenant_id, registration_id, choices) values (${p!.id}, ${t.tenantId}, ${regId}, ${[0]})`;
  await db.sql`insert into followup_drafts (tenant_id, webinar_id, registration_id, subject, body, drafted_by)
    values (${t.tenantId}, ${webinarId}, ${regId}, 'Hi', ${'Dear ' + email}, 'session')`;
  await db.sql`insert into idempotency_keys (tenant_id, key, fingerprint, status, body)
    values (${t.tenantId}, ${'idem-' + regId}, 'f', 201, ${db.sql.json({ id: regId, email, join_token: 'jt' })})`;
  return m!.id;
}
const hook = (t: T) => db.sql`insert into webhooks (tenant_id, url, events, secret) values (${t.tenantId}, 'https://hook.example/x', ${['chat.message']}, 'whsec_secret_value')`;
const agentCounts = async (regId: string) => ({
  live_events: await count('live_events', 'registration_id', regId),
  poll_answers: await count('poll_answers', 'registration_id', regId),
  followup_drafts: await count('followup_drafts', 'registration_id', regId),
  webhook_deliveries: (await db.sql<{ n: number }[]>`select count(*)::int as n from webhook_deliveries d join live_events e on e.id = d.event_id where e.registration_id = ${regId}`)[0]!.n,
  idempotency_keys: await count('idempotency_keys', 'key', `idem-${regId}`),
});
const pinnedOf = async (webinarId: string) => (await db.sql<{ p: unknown }[]>`select live_state->'pinned' as p from webinars where id = ${webinarId}`)[0]!.p;
const payloadOf = async (regId: string) => (await db.sql<{ payload: any }[]>`
  select payload from events where payload->'participant'->>'sid' = 'PA_1' and webinar_id = (
    select webinar_id from attendance where registration_id = ${regId} limit 1) order by id`).map((r) => r.payload);

beforeAll(async () => {
  db = await startDb();
  app = createApp(db.sql, cfg, { rooms: { deleteRoom: async () => {} }, now: () => NOW, exportBatch: 2 });
}, 60_000); // PGlite start plus migrations can take over 10 s on a loaded machine
afterAll(async () => db.stop());
beforeEach(async () => {
  await db.sql`truncate tenants, events cascade`;
  A = await createTenant(db.sql, 'A', 'live'); // live: DELETE /v1/tenant needs a live key
  B = await createTenant(db.sql, 'B', 'test');
});

describe('DELETE /v1/registrations/:id', () => {
  it("removes the person's live events, poll answers, follow-up draft, webhook deliveries, pin and stored replays", async () => {
    await hook(A);
    const w = await webinar(A), w2 = await webinar(A, 'Two');
    const ann = await person(A, w.id, 'ann@example.com', 'Ann');
    const bob = await person(A, w2.id, 'bob@example.com', 'Bob');
    await agentData(A, w.id, ann.id, 'ann@example.com');
    await agentData(A, w2.id, bob.id, 'bob@example.com');
    const full = { live_events: 2, poll_answers: 1, followup_drafts: 1, webhook_deliveries: 1, idempotency_keys: 1 };
    expect(await agentCounts(ann.id)).toEqual(full);
    expect((await call(A.apiKey, 'DELETE', `/v1/registrations/${ann.id}`)).status).toBe(200);
    expect(await agentCounts(ann.id)).toEqual({ live_events: 0, poll_answers: 0, followup_drafts: 0, webhook_deliveries: 0, idempotency_keys: 0 });
    expect(await pinnedOf(w.id)).toBeNull();
    expect(await agentCounts(bob.id)).toEqual(full);
    expect(await pinnedOf(w2.id)).toMatchObject({ name: 'bob@example.com' });
  });

  it('deletes the registration with attendance, mails, funnel events and scrubs its event payloads', async () => {
    const w = await webinar(A);
    const ann = await person(A, w.id, 'ann@example.com', 'Ann');
    const bob = await person(A, w.id, 'bob@example.com', 'Bob');
    const before = await childCounts(ann.id);
    expect(before.mail_outbox).toBeGreaterThan(0);
    expect(before.funnel_events).toBeGreaterThan(0);

    const res = await call(A.apiKey, 'DELETE', `/v1/registrations/${ann.id}`);
    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({ id: ann.id, deleted: true });
    expect(await childCounts(ann.id)).toEqual({ registrations: 0, attendance: 0, mail_outbox: 0, funnel_events: 0 });

    const events = await db.sql<{ payload: any }[]>`select payload from events where webinar_id = ${w.id} order by id`;
    expect(events).toHaveLength(2);
    expect(events[0]!.payload).toEqual({ event: 'participant_joined', participant: {} }); // other fields kept
    expect(events[1]!.payload.participant).toMatchObject({ identity: `viewer:${bob.id}`, name: 'Bob' });
    expect((await childCounts(bob.id)).registrations).toBe(1);

    expect((await call(A.apiKey, 'DELETE', `/v1/registrations/${ann.id}`)).status).toBe(404); // second delete
  });

  it('a webhook for an erased viewer (still in the live room) is stored without participant PII', async () => {
    const w = await webinar(A);
    const ann = await person(A, w.id, 'ann@example.com', 'Ann');
    const bob = await person(A, w.id, 'bob@example.com', 'Bob');
    expect((await call(A.apiKey, 'DELETE', `/v1/registrations/${ann.id}`)).status).toBe(200);

    const lkAnn = { sid: 'PA_late', identity: `viewer:${ann.id}`, name: 'Ann', metadata: '{"role":"viewer"}', state: 'ACTIVE' };
    for (const e of ['participant_joined', 'participant_left']) {
      const res = await signedWebhook(e, A, w.id, lkAnn);
      expect(res.status, e).toBe(200);
      expect(await json(res), e).toEqual({ ok: true, duplicate: false });
    }
    const late = await db.sql<{ type: string; payload: any }[]>`
      select type, payload from events where webinar_id = ${w.id} and source_id like 'EV_gdpr_%' order by id`;
    expect(late.map((e) => e.type)).toEqual(['participant_joined', 'participant_left']);
    for (const e of late) {
      expect(e.payload.participant).toEqual({ state: 'ACTIVE' });
      expect(JSON.stringify(e.payload)).not.toMatch(/Ann|viewer:|PA_late/);
    }
    expect(await count('attendance', 'registration_id', ann.id)).toBe(0); // the erased viewer is not tracked again

    // a viewer that still has a registration keeps the identity (needed for attendance)
    expect((await signedWebhook('participant_joined', A, w.id, { sid: 'PA_bob', identity: `viewer:${bob.id}`, name: 'Bob' })).status).toBe(200);
    const [kept] = await db.sql<{ payload: any }[]>`select payload from events where payload->'participant'->>'sid' = 'PA_bob'`;
    expect(kept!.payload.participant).toMatchObject({ identity: `viewer:${bob.id}`, name: 'Bob' });
    expect(await count('attendance', 'registration_id', bob.id)).toBe(2);
  });

  it("is tenant-isolated: B's key on A's registration is 404 and A's data stays", async () => {
    const w = await webinar(A);
    const ann = await person(A, w.id, 'ann@example.com');
    const before = await childCounts(ann.id);
    const res = await call(B.apiKey, 'DELETE', `/v1/registrations/${ann.id}`);
    expect(res.status).toBe(404);
    expect((await json(res)).error.code).toBe('not_found');
    expect(await childCounts(ann.id)).toEqual(before);
    expect((await payloadOf(ann.id))[0].participant.name).toBe('Ann');
    expect((await call(B.apiKey, 'DELETE', '/v1/registrations/not-a-uuid')).status).toBe(404);
    expect((await call(A.apiKey, 'DELETE', '/v1/registrations/00000000-0000-4000-8000-000000000000')).status).toBe(404);
  });
});

describe('DELETE /v1/webinars/:id', () => {
  it('deletes a scheduled webinar and all its children; B gets 404 and keeps its own', async () => {
    const w = await webinar(A);
    const ann = await person(A, w.id, 'ann@example.com');
    const wb = await webinar(B);
    const bobB = await person(B, wb.id, 'bob@example.com');

    expect((await call(B.apiKey, 'DELETE', `/v1/webinars/${w.id}`)).status).toBe(404);
    expect(await count('webinars', 'id', w.id)).toBe(1);

    const res = await call(A.apiKey, 'DELETE', `/v1/webinars/${w.id}`);
    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({ id: w.id, deleted: true });
    expect(await count('webinars', 'id', w.id)).toBe(0);
    expect(await childCounts(ann.id)).toEqual({ registrations: 0, attendance: 0, mail_outbox: 0, funnel_events: 0 });
    expect(await count('events', 'webinar_id', w.id)).toBe(0);
    expect(await count('funnel_events', 'webinar_id', w.id)).toBe(0);

    expect(await count('webinars', 'id', wb.id)).toBe(1);
    expect((await childCounts(bobB.id)).registrations).toBe(1);
    expect(await count('events', 'webinar_id', wb.id)).toBe(1);
    expect((await call(A.apiKey, 'DELETE', `/v1/webinars/${w.id}`)).status).toBe(404);
    expect((await call(A.apiKey, 'DELETE', '/v1/webinars/nope')).status).toBe(404);
  });

  it('refuses a live webinar with 409 webinar_live and deletes nothing; an ended one goes', async () => {
    const live = await webinar(A, 'Live');
    const ann = await person(A, live.id, 'ann@example.com');
    await db.sql`update webinars set status = 'live' where id = ${live.id}`;
    const res = await call(A.apiKey, 'DELETE', `/v1/webinars/${live.id}`);
    expect(res.status).toBe(409);
    expect((await json(res)).error.code).toBe('webinar_live');
    expect(await count('webinars', 'id', live.id)).toBe(1);
    expect((await childCounts(ann.id)).registrations).toBe(1);
    // B never learns that A's webinar is live
    expect((await call(B.apiKey, 'DELETE', `/v1/webinars/${live.id}`)).status).toBe(404);

    const ended = await webinar(A, 'Ended');
    await db.sql`update webinars set status = 'ended' where id = ${ended.id}`;
    expect((await call(A.apiKey, 'DELETE', `/v1/webinars/${ended.id}`)).status).toBe(200);
  });
});

describe('POST /v1/contacts/erase', () => {
  it("removes the person's agent data in every webinar with counts; others keep theirs", async () => {
    await hook(A);
    const w1 = await webinar(A, 'One'), w2 = await webinar(A, 'Two');
    const a1 = await person(A, w1.id, 'ann@example.com');
    const a2 = await person(A, w2.id, 'ann@example.com');
    const bob = await person(A, w1.id, 'bob@example.com', 'Bob');
    await agentData(A, w1.id, a1.id, 'ann@example.com');
    await agentData(A, w2.id, a2.id, 'ann@example.com');
    await agentData(A, w1.id, bob.id, 'bob@example.com'); // Bob's message is the pinned one in w1 now
    const res = await json(await call(A.apiKey, 'POST', '/v1/contacts/erase', { email: 'ann@example.com' }));
    expect(res).toMatchObject({ registrations: 2, live_events: 4, poll_answers: 2, followup_drafts: 2, webhook_deliveries: 2 });
    for (const id of [a1.id, a2.id]) {
      expect(await agentCounts(id)).toEqual({ live_events: 0, poll_answers: 0, followup_drafts: 0, webhook_deliveries: 0, idempotency_keys: 0 });
    }
    expect(await pinnedOf(w2.id)).toBeNull();
    expect(await pinnedOf(w1.id)).toMatchObject({ name: 'bob@example.com' });
    expect(await agentCounts(bob.id)).toEqual({ live_events: 2, poll_answers: 1, followup_drafts: 1, webhook_deliveries: 1, idempotency_keys: 1 });
  });

  it("erases the email across A's webinars with counts, never B's", async () => {
    const w1 = await webinar(A, 'One'), w2 = await webinar(A, 'Two'), wb = await webinar(B);
    const a1 = await person(A, w1.id, 'ann@example.com');
    const a2 = await person(A, w2.id, 'ann@example.com');
    const keep = await person(A, w1.id, 'bob@example.com', 'Bob');
    const b1 = await person(B, wb.id, 'ann@example.com');
    const mails = (await childCounts(a1.id)).mail_outbox + (await childCounts(a2.id)).mail_outbox;
    const funnel = (await childCounts(a1.id)).funnel_events + (await childCounts(a2.id)).funnel_events;

    const res = await call(A.apiKey, 'POST', '/v1/contacts/erase', { email: 'ANN@Example.com' });
    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({
      email: 'ann@example.com', registrations: 2, attendance: 2, funnel_events: funnel, mail_outbox: mails, events_scrubbed: 2,
      live_events: 2, poll_answers: 0, followup_drafts: 0, webhook_deliveries: 0, // live_events: registration.created
    });
    for (const id of [a1.id, a2.id]) expect(await childCounts(id)).toEqual({ registrations: 0, attendance: 0, mail_outbox: 0, funnel_events: 0 });
    const scrubbed = await db.sql<{ n: number }[]>`select count(*)::int as n from events where tenant_id = ${A.tenantId} and payload->'participant' ? 'name'`;
    expect(scrubbed[0]!.n).toBe(1); // only Bob's event still names someone
    expect((await childCounts(keep.id)).registrations).toBe(1);
    expect((await childCounts(b1.id)).registrations).toBe(1);
    expect((await childCounts(b1.id)).attendance).toBe(1);
    expect((await payloadOf(b1.id))[0].participant.name).toBe('Ann');

    // nothing left to match: 200 with zeros (idempotent)
    expect(await json(await call(A.apiKey, 'POST', '/v1/contacts/erase', { email: 'ann@example.com' }))).toEqual({
      email: 'ann@example.com', registrations: 0, attendance: 0, funnel_events: 0, mail_outbox: 0, events_scrubbed: 0,
      live_events: 0, poll_answers: 0, followup_drafts: 0, webhook_deliveries: 0,
    });
  });

  it('keeps a tenant-scoped complaint suppression on purpose (never mail someone who complained)', async () => {
    const w = await webinar(A);
    await person(A, w.id, 'ann@example.com');
    await db.sql`insert into mail_suppressions (tenant_id, email, reason) values (${A.tenantId}, 'ann@example.com', 'complaint')`;
    expect((await call(A.apiKey, 'POST', '/v1/contacts/erase', { email: 'ann@example.com' })).status).toBe(200);
    expect(await db.sql`select * from mail_suppressions where tenant_id = ${A.tenantId} and email = 'ann@example.com'`).toHaveLength(1);
  });

  it('validates the body strictly', async () => {
    const w = await webinar(B);
    await person(B, w.id, 'ann@example.com');
    const unknown = await call(A.apiKey, 'POST', '/v1/contacts/erase', { email: 'ann@example.com', all: true });
    expect(unknown.status).toBe(400);
    expect((await json(unknown)).error.details.unknown_fields).toEqual(['all']);
    expect((await call(A.apiKey, 'POST', '/v1/contacts/erase', { email: 'not-an-email' })).status).toBe(400);
    expect((await call(A.apiKey, 'POST', '/v1/contacts/erase')).status).toBe(400);
    expect((await call(A.apiKey, 'POST', '/v1/contacts/erase', '{bad json')).status).toBe(400);
    expect(await count('registrations', 'tenant_id', B.tenantId)).toBe(1);
  });
});

describe('GET /v1/registrations/:id/export', () => {
  it("returns one person's data incl. their events, no-store; B gets 404", async () => {
    const w = await webinar(A);
    const ann = await person(A, w.id, 'ann@example.com', 'Ann');
    await person(A, w.id, 'bob@example.com', 'Bob');
    const res = await call(A.apiKey, 'GET', `/v1/registrations/${ann.id}/export`);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const x = await json(res);
    expect(x.registration).toMatchObject({ id: ann.id, email: 'ann@example.com', name: 'Ann', tenant_id: A.tenantId });
    expect(x.webinar).toEqual({ id: w.id, title: 'Close more deals', slug: w.slug, starts_at: '2026-12-10T15:00:00.000Z' });
    expect(x.attendance).toHaveLength(1);
    expect(x.funnel_events.map((e: { type: string }) => e.type)).toContain('registered');
    expect(x.mail_outbox.length).toBeGreaterThan(0);
    expect(Object.keys(x.mail_outbox[0]).sort()).toEqual(['attempts', 'kind', 'send_at', 'sent_at', 'status']);
    expect(x.events).toHaveLength(1);
    expect(x.events[0].payload.participant).toMatchObject({ identity: `viewer:${ann.id}`, name: 'Ann' });
    expect(x.live_events.map((e: { type: string }) => e.type)).toEqual(['registration.created']);
    expect(x.poll_answers).toEqual([]);
    expect(x.followup).toBeNull();
    await agentData(A, w.id, ann.id, 'ann@example.com');
    const y = await json(await call(A.apiKey, 'GET', `/v1/registrations/${ann.id}/export`));
    expect(y.live_events.map((e: { type: string }) => e.type)).toEqual(['registration.created', 'chat.message']);
    expect(y.poll_answers).toEqual([expect.objectContaining({ question: 'Q ann@example.com', options: ['a', 'b'], choices: [0] })]);
    expect(y.followup).toMatchObject({ subject: 'Hi', body: 'Dear ann@example.com', status: 'draft' });
    expect(JSON.stringify(x)).not.toContain('bob@example.com');
    // capabilities stay out: whoever holds the export must not be able to join or unsubscribe as Ann
    for (const k of ['join_token', 'unsub_token']) expect(x.registration, k).not.toHaveProperty(k);
    for (const v of [ann.join_token, ann.unsub_token]) expect(JSON.stringify(x)).not.toContain(v);

    expect((await call(B.apiKey, 'GET', `/v1/registrations/${ann.id}/export`)).status).toBe(404);
    expect((await call(A.apiKey, 'GET', '/v1/registrations/x/export')).status).toBe(404);
  });
});

describe('GET /v1/tenant/export', () => {
  it('streams all sections, pages through every row, holds no B rows and no secrets', async () => {
    const w = await webinar(A);
    const ids: string[] = [];
    const tokens: string[] = [];
    for (let i = 0; i < 5; i++) {
      const p = await person(A, w.id, `p${i}@example.com`, `P${i}`);
      ids.push(p.id);
      tokens.push(p.join_token, p.unsub_token);
    }
    const wb = await webinar(B, 'B only');
    await person(B, wb.id, 'secret-b@example.com', 'Bea');
    await db.sql`update tenants set stripe_checkout_hash = 'checkouthash-a' where id = ${A.tenantId}`;
    await db.sql`insert into key_claims (checkout_hash, tenant_id, sealed, expires_at) values ('ch-a', ${A.tenantId}, 'sealed-secret', now())`;
    // Suppressions: A's own complaint is exported; B's and the global (hard bounce) rows are not.
    await db.sql`insert into mail_suppressions (tenant_id, email, reason, provider_id) values
      (${A.tenantId}, 'complained@example.com', 'complaint', 're_a'), (${B.tenantId}, 'complained-b@example.com', 'complaint', 're_b'),
      (null, 'bounced-global@example.com', 'bounce', 're_g')`;

    const res = await call(A.apiKey, 'GET', '/v1/tenant/export');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/json; charset=utf-8');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('content-disposition')).toBe(`attachment; filename="webinarclose-export-${A.tenantId}.json"`);
    const text = await res.text();
    const x = JSON.parse(text);
    expect(Object.keys(x)).toEqual(['format', 'exported_at', 'tenant', 'api_keys', 'webinars', 'presenter_links', 'registrations', 'attendance', 'funnel_events', 'mail_outbox', 'events', 'recordings', 'mail_suppressions',
      'live_events', 'polls', 'poll_answers', 'followup_drafts', 'webhooks', 'webhook_deliveries', 'audit_log', 'idempotency_keys', 'oauth_clients', 'complete']);
    expect(x.complete).toBe(true);
    expect(x.format).toBe('webinarclose-export-v1');
    expect(x.exported_at).toBe(NOW.toISOString());
    expect(x.tenant).toMatchObject({ id: A.tenantId, name: 'A', deletion_requested_at: null });
    expect(x.api_keys).toHaveLength(1);
    expect(Object.keys(x.api_keys[0]).sort()).toEqual(['created_at', 'expires_at', 'id', 'key_hint', 'label', 'last_used_at', 'mode', 'oauth_client_id', 'revoked_at', 'scope']);
    for (const m of x.mail_outbox) expect(Object.keys(m)).not.toContain('secret'); // host app login links never leave
    expect(x.webinars.map((r: { id: string }) => r.id)).toEqual([w.id]);
    expect(x.registrations.map((r: { id: string }) => r.id).sort()).toEqual([...ids].sort()); // 5 rows with page size 2
    expect(x.attendance).toHaveLength(5);
    expect(x.events).toHaveLength(5);
    expect(x.mail_outbox.length).toBeGreaterThanOrEqual(5);
    expect(x.funnel_events.length).toBeGreaterThanOrEqual(5);
    expect(x.mail_suppressions).toHaveLength(1);
    expect(x.mail_suppressions[0]).toMatchObject({ tenant_id: A.tenantId, email: 'complained@example.com', reason: 'complaint' });
    expect(Object.keys(x.mail_suppressions[0]).sort()).toEqual(['created_at', 'email', 'id', 'reason', 'tenant_id']);
    for (const k of ['api_keys', 'webinars', 'registrations', 'attendance', 'funnel_events', 'mail_outbox', 'events', 'recordings', 'mail_suppressions']) {
      for (const row of x[k]) if ('tenant_id' in row) expect(row.tenant_id, k).toBe(A.tenantId);
    }
    expect(Object.keys(x.registrations[0])).not.toContain('join_token');
    for (const s of [B.tenantId, wb.id, 'secret-b@example.com', 'complained-b@example.com', 'bounced-global@example.com', 'key_hash', 'stripe_checkout_hash', 'checkouthash-a', 'sealed', A.apiKey,
      'join_token', 'unsub_token', ...tokens]) {
      expect(text).not.toContain(s);
    }
  });

  it('exports the agentic tables (pages composite keys) without webhook secrets, OAuth hashes or stored replays', async () => {
    await hook(A);
    const w = await webinar(A);
    const regs = [];
    for (let i = 0; i < 3; i++) {
      const p = await person(A, w.id, `p${i}@example.com`, `P${i}`);
      regs.push(p.id);
      await agentData(A, w.id, p.id, `p${i}@example.com`); // 3 polls, 3 answers: poll_answers pages over (poll_id, registration_id)
    }
    const wb = await webinar(B);
    const pb = await person(B, wb.id, 'b@example.com');
    await agentData(B, wb.id, pb.id, 'b@example.com');
    await call(A.apiKey, 'POST', `/v1/webinars/${w.id}/registrations`, { email: 'audit@example.com', name: 'Audit' }); // one audit row
    const [cl] = await db.sql<{ id: string }[]>`insert into oauth_clients (client_id, client_secret_hash, name, redirect_uris)
      values ('cl-a', 'client-secret-hash', 'Claude', ${['https://claude.ai/cb']}) returning id`;
    await db.sql`insert into oauth_clients (client_id, name, redirect_uris) values ('cl-other', 'Not connected', ${['https://x.example/cb']})`;
    await db.sql`insert into oauth_refresh_tokens (token_hash, family, client_id, tenant_id, scope, mode, expires_at)
      values ('refresh-token-hash', gen_random_uuid(), ${cl!.id}, ${A.tenantId}, 'read', 'live', now() + interval '1 day')`;
    await db.sql`insert into oauth_codes (code_hash, client_id, tenant_id, mode, scope, redirect_uri, code_challenge, expires_at)
      values ('oauth-code-hash', ${cl!.id}, ${A.tenantId}, 'live', 'read', 'https://claude.ai/cb', 'challenge-value', now() + interval '5 minutes')`;

    const text = await (await call(A.apiKey, 'GET', '/v1/tenant/export')).text();
    const x = JSON.parse(text);
    expect(x.complete).toBe(true);
    expect(x.live_events.length).toBeGreaterThanOrEqual(7); // 4 registration.created + 3 chat
    expect(x.polls).toHaveLength(3);
    expect(x.poll_answers.map((a: { registration_id: string }) => a.registration_id).sort()).toEqual([...regs].sort());
    expect(x.followup_drafts).toHaveLength(3);
    expect(x.webhooks).toHaveLength(1);
    expect(x.webhooks[0]).not.toHaveProperty('secret');
    expect(x.webhook_deliveries).toHaveLength(3);
    expect(x.audit_log.length).toBeGreaterThanOrEqual(1);
    expect(x.idempotency_keys).toHaveLength(3);
    expect(Object.keys(x.idempotency_keys[0]).sort()).toEqual(['created_at', 'fingerprint', 'key', 'status', 'tenant_id']);
    expect(x.oauth_clients.map((c: { name: string }) => c.name)).toEqual(['Claude']);
    for (const k of ['live_events', 'polls', 'poll_answers', 'followup_drafts', 'webhooks', 'webhook_deliveries', 'audit_log', 'idempotency_keys']) {
      for (const row of x[k]) expect(row.tenant_id, k).toBe(A.tenantId);
    }
    for (const v of ['whsec_secret_value', 'client-secret-hash', 'refresh-token-hash', 'oauth-code-hash', 'challenge-value', 'join_token', 'b@example.com', B.tenantId]) {
      expect(text, v).not.toContain(v);
    }
  });

  it('exports an empty tenant as valid JSON with empty sections', async () => {
    const x = await json(await call(B.apiKey, 'GET', '/v1/tenant/export'));
    expect(x.tenant.id).toBe(B.tenantId);
    expect(x.webinars).toEqual([]);
    expect(x.events).toEqual([]);
  });

  it('allows one export at a time per tenant (429 export_in_progress); other tenants are not blocked', async () => {
    const w = await webinar(A);
    for (let i = 0; i < 3; i++) await person(A, w.id, `p${i}@example.com`);
    const first = await call(A.apiKey, 'GET', '/v1/tenant/export');
    const reader = first.body!.getReader();
    await reader.read(); // the export is client-paced: it now waits for us to read on

    const second = await call(A.apiKey, 'GET', '/v1/tenant/export');
    expect(second.status).toBe(429);
    expect((await json(second)).error.code).toBe('export_in_progress');
    expect((await call(B.apiKey, 'GET', '/v1/tenant/export')).status).toBe(200);

    let rest = '';
    for (let r = await reader.read(); !r.done; r = await reader.read()) rest += new TextDecoder().decode(r.value);
    expect(rest).toMatch(/,"complete":true}$/);
    const third = await call(A.apiKey, 'GET', '/v1/tenant/export');
    expect(third.status).toBe(200);
    expect((JSON.parse(await third.text())).complete).toBe(true);
  });

  it('stops paging when the client disconnects and frees the slot', async () => {
    const w = await webinar(A);
    for (let i = 0; i < 4; i++) await person(A, w.id, `p${i}@example.com`);
    // Same app on a counting sql: every keyset page of the export is one statement with the row comparison "(key) > (start)".
    let pages = 0;
    const counted = new Proxy(db.sql, {
      apply(target, self, args: unknown[]) {
        const strings = args[0]; // sql(...) is also called with identifiers; only count tagged templates
        if (Array.isArray(strings) && 'raw' in strings && strings.some((part) => part.includes(') > ('))) pages++;
        return Reflect.apply(target, self, args);
      },
    });
    const app2 = createApp(counted, cfg, { rooms: { deleteRoom: async () => {} }, now: () => NOW, exportBatch: 1 });
    const get = () => app2.request('/v1/tenant/export', { headers: { Authorization: `Bearer ${A.apiKey}` } });

    expect(JSON.parse(await (await get()).text()).complete).toBe(true);
    const full = pages;
    expect(full).toBeGreaterThan(20); // batch 1: one page per row plus one empty page per table

    pages = 0;
    const res = await get();
    const reader = res.body!.getReader();
    await reader.read();
    await reader.cancel();
    let freed!: Response; // the slot is freed once the loop saw the abort
    await vi.waitFor(async () => { freed = await get(); expect(freed.status).toBe(200); });
    expect(JSON.parse(await freed.text()).complete).toBe(true); // one more full export...
    expect(pages - full).toBeLessThan(5); // ...so this is what the aborted one ran: only a few pages
  });
});

describe('DELETE /v1/tenant', () => {
  it('needs {"confirm":"DELETE"} exactly', async () => {
    for (const body of [undefined, {}, { confirm: 'yes' }, { confirm: 'delete' }, { confirm: 'DELETE', now: true }]) {
      const res = await call(A.apiKey, 'DELETE', '/v1/tenant', body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    const [t] = await db.sql`select deletion_requested_at from tenants where id = ${A.tenantId}`;
    expect(t!.deletion_requested_at).toBeNull();
  });

  it('needs a live key: a test key gets 403 live_key_required and nothing changes', async () => {
    const testKeyA = mintKey('test');
    await insertKey(db.sql, A.tenantId, testKeyA, 'test');
    for (const key of [testKeyA, B.apiKey]) {
      const res = await call(key, 'DELETE', '/v1/tenant', { confirm: 'DELETE' });
      expect(res.status).toBe(403);
      expect((await json(res)).error).toMatchObject({ code: 'live_key_required', message: expect.stringContaining('live API key') });
    }
    const marked = await db.sql`select id from tenants where deletion_requested_at is not null`;
    expect(marked).toHaveLength(0);
    expect((await call(testKeyA, 'GET', '/v1/webinars')).status).toBe(200); // test keys work for everything else
    expect((await call(A.apiKey, 'DELETE', '/v1/tenant', { confirm: 'DELETE' })).status).toBe(202);
  });

  it('refuses while a webinar is live', async () => {
    const w = await webinar(A);
    await db.sql`update webinars set status = 'live' where id = ${w.id}`;
    const res = await call(A.apiKey, 'DELETE', '/v1/tenant', { confirm: 'DELETE' });
    expect(res.status).toBe(409);
    expect((await json(res)).error.code).toBe('webinar_live');
    expect((await call(A.apiKey, 'GET', '/v1/webinars')).status).toBe(200);
  });

  it('marks for deletion (202), skips pending mails, freezes the API except export; B unaffected', async () => {
    const w = await webinar(A);
    const ann = await person(A, w.id, 'ann@example.com');
    const wb = await webinar(B);
    const bob = await person(B, wb.id, 'bob@example.com');

    const res = await call(A.apiKey, 'DELETE', '/v1/tenant', { confirm: 'DELETE' });
    expect(res.status).toBe(202);
    const body = await json(res);
    expect(body).toMatchObject({
      tenant_id: A.tenantId, deletion_requested_at: NOW.toISOString(), erase_after: '2026-12-28T10:00:00.000Z',
    });
    expect(body.message).toContain('subscription');
    const mails = await db.sql<{ status: string; last_error: string | null }[]>`select status, last_error from mail_outbox where registration_id = ${ann.id}`;
    expect(mails.length).toBeGreaterThan(0);
    expect(mails.every((m) => m.status === 'skipped' && m.last_error === 'tenant_deleted')).toBe(true);
    // nothing is erased yet: the retention worker does that after 30 days
    expect((await childCounts(ann.id)).registrations).toBe(1);

    // repeat: same timestamps
    const again = await call(A.apiKey, 'DELETE', '/v1/tenant', { confirm: 'DELETE' });
    expect(again.status).toBe(202);
    expect(await json(again)).toMatchObject({ deletion_requested_at: NOW.toISOString(), erase_after: '2026-12-28T10:00:00.000Z' });

    const frozen = await call(A.apiKey, 'GET', '/v1/webinars');
    expect(frozen.status).toBe(410);
    expect((await json(frozen)).error).toMatchObject({ code: 'tenant_deleted', message: expect.stringContaining('2026-12-28') });
    for (const [m, p, b] of [
      ['DELETE', `/v1/registrations/${ann.id}`], ['POST', '/v1/contacts/erase', { email: 'ann@example.com' }],
      ['GET', `/v1/registrations/${ann.id}/export`], ['DELETE', `/v1/webinars/${w.id}`], ['POST', '/v1/webinars', {}],
    ] as [string, string, unknown?][]) {
      expect((await call(A.apiKey, m, p, b)).status, `${m} ${p}`).toBe(410);
    }
    const exp = await call(A.apiKey, 'GET', '/v1/tenant/export');
    expect(exp.status).toBe(200);
    expect((await exp.json() as any).tenant.deletion_requested_at).toBe(NOW.toISOString());

    // tenant B: still active, mails still pending
    expect((await call(B.apiKey, 'GET', '/v1/webinars')).status).toBe(200);
    const bMails = await db.sql<{ status: string }[]>`select status from mail_outbox where registration_id = ${bob.id}`;
    expect(bMails.some((m) => m.status === 'pending')).toBe(true);
    const [tb] = await db.sql`select deletion_requested_at from tenants where id = ${B.tenantId}`;
    expect(tb!.deletion_requested_at).toBeNull();
  });

  it('takes every public surface of the deleted tenant offline, not those of B', async () => {
    const setup = async (t: T) => {
      const w = await webinar(t);
      const r = await person(t, w.id, 'ann@example.com');
      const [row] = await db.sql<{ publishable_key: string }[]>`select publishable_key from tenants where id = ${t.tenantId}`;
      return { w, r, pk: row!.publishable_key };
    };
    const a = await setup(A), b = await setup(B);
    const surfaces = (s: typeof a) => [
      app.request(`/w/${s.w.slug}`),
      app.request(`/w/${s.w.slug}/join?r=${s.r.join_token}`),
      app.request(`/embed/${s.w.id}?r=${s.r.join_token}`),
      app.request(`/public/v1/webinars/${s.w.id}`, { headers: { Authorization: `Bearer ${s.pk}` } }),
      app.request(`/public/v1/registrations/${s.r.id}.ics`),
      app.request(`/c/${s.w.id}/book?r=${s.r.join_token}`),
      app.request(`/u/${s.r.unsub_token}`),
    ];
    const statuses = async (s: typeof a) => Promise.all(surfaces(s)).then((rs) => rs.map((r) => r.status));
    expect(await statuses(a)).toEqual([200, 200, 200, 200, 200, 302, 200]);

    expect((await call(A.apiKey, 'DELETE', '/v1/tenant', { confirm: 'DELETE' })).status).toBe(202);
    expect(await statuses(a)).toEqual([404, 404, 404, 404, 404, 404, 404]);
    expect(await statuses(b)).toEqual([200, 200, 200, 200, 200, 302, 200]);
  });
});

describe('migration 012', () => {
  it('creates the tenant keyset indexes and the viewer identity index', async () => {
    const rows = await db.sql<{ indexname: string; indexdef: string }[]>`select indexname, indexdef from pg_indexes where schemaname = 'public'`;
    const def = Object.fromEntries(rows.map((r) => [r.indexname, r.indexdef]));
    for (const t of ['events', 'funnel_events', 'mail_outbox', 'attendance', 'registrations', 'webinars']) {
      expect(def[`${t}_tenant_id_idx`], t).toMatch(new RegExp(`ON public\\.${t} USING btree \\(tenant_id, id\\)`));
    }
    expect(def.events_participant_identity_idx).toContain("(((payload -> 'participant'::text) ->> 'identity'::text))");
  });
});

describe('openapi.yaml', () => {
  it('documents exactly the served routes, GDPR routes included', async () => {
    const documented = await documentedRoutes();
    for (const r of ['DELETE /v1/registrations/:id', 'DELETE /v1/webinars/:id', 'POST /v1/contacts/erase',
      'GET /v1/registrations/:id/export', 'GET /v1/tenant/export', 'DELETE /v1/tenant']) expect(documented).toContain(r);
    expect(documented.sort()).toEqual(servedRoutes(app.routes).sort());
  });
});
