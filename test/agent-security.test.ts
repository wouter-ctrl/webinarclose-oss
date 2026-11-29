// Security edges of the agent surface that the per-package tests leave open (TASK.md items 3-4, PLAN.md section 3):
// REST-only routes are tenant isolated, follow-ups never reach another tenant's people and obey the daily mail cap,
// send_test_email cannot be pointed elsewhere through MCP, and viewers cannot act outside their own webinar or pose
// as the assistant. PGlite + the recording LiveKit mock; mail goes to a recording sender. No network.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AccessToken } from 'livekit-server-sdk';
import { roomName } from '../src/app.js';
import { tick, type MailMessage, type SendMail } from '../src/mail.js';
import { MAIL_DAILY_CAP } from '../src/plans.js';
import { TEST_CFG, startMcpApp } from './helpers/mcp.js';

const BASE = 'https://wc.example';
const NOW = new Date('2026-12-02T12:00:00Z');
let h: Awaited<ReturnType<typeof startMcpApp>>;
let A: { tenantId: string; apiKey: string }, B: { tenantId: string; apiKey: string };

beforeAll(async () => { h = await startMcpApp({ cfg: { publicUrl: BASE }, deps: { now: () => NOW } }); });
afterAll(async () => h.stop());
beforeEach(async () => {
  await h.reset();
  A = await h.tenant('Acme');
  B = await h.tenant('Other');
  await h.sql`update tenants set billing_email = 'owner@acme.example' where id in ${h.sql([A.tenantId, B.tenantId])}`;
});

const call = async (method: string, path: string, body?: unknown, auth = A.apiKey) => {
  const res = await h.app.request(path, {
    method, headers: { Authorization: `Bearer ${auth}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json().catch(() => undefined)) as any };
};
const PAGE = { hosts: [{ name: 'Hanna Host' }], ctas: [{ key: 'book-demo', label: 'Book a demo', url: 'https://example.com/demo' }] };
const webinar = async (key = A.apiKey, live = false) => {
  const r = await call('POST', '/v1/webinars', { title: 'Sec', starts_at: '2026-12-01T15:00:00Z', duration_min: 45, max_viewers: 50, page: PAGE }, key);
  expect(r.status, JSON.stringify(r.json)).toBe(201);
  if (live) await h.sql`update webinars set status = 'live' where id = ${r.json.id}`;
  return r.json as { id: string; tenant_id: string };
};
const register = async (w: string, email: string, name: string, key = A.apiKey) => {
  const r = await call('POST', `/v1/webinars/${w}/registrations`, { email, name }, key);
  expect(r.status).toBe(201);
  return r.json as { id: string; join_token: string };
};
const approvedDraft = async (reg: string, key = A.apiKey) => {
  expect((await call('PUT', `/v1/registrations/${reg}/followup`, { subject: 'Thanks', body: 'Here is the link.' }, key)).status).toBe(201);
  expect((await call('POST', `/v1/registrations/${reg}/followup/approve`, {}, key)).status).toBe(200);
};
const recorder = () => {
  const sent: MailMessage[] = [];
  const send = Object.assign(async (m: MailMessage) => { sent.push(m); return { id: `re_${sent.length}` }; }, {
    batch: async (ms: MailMessage[]) => ms.map((m) => { sent.push(m); return { id: `re_${sent.length}` }; }),
  }) as SendMail;
  return { sent, run: () => tick(h.sql, { send, from: 'Webinarclose <noreply@example.com>', publicUrl: BASE, now: () => NOW }) };
};
const jwt = async (identity: string, room: string, name = 'Someone') => {
  const at = new AccessToken(TEST_CFG.livekitApiKey, TEST_CFG.livekitApiSecret, { identity, name, ttl: '1h' });
  at.addGrant({ roomJoin: true, room, canPublish: false, canSubscribe: true });
  return at.toJwt();
};

describe('REST-only routes are tenant isolated', () => {
  it('tenant B gets 404 for A\'s timeline, registration export, follow-up list, webhook deliveries and join', async () => {
    const w = await webinar();
    const reg = await register(w.id, 'ann@x.example', 'Ann');
    const hook = (await call('POST', '/v1/webhooks', { url: 'https://hooks.example.com/wc', events: ['registration.created'] })).json.id as string;
    for (const [m, p, body] of [
      ['GET', `/v1/registrations/${reg.id}/timeline`],
      ['GET', `/v1/registrations/${reg.id}/export`],
      ['GET', `/v1/webinars/${w.id}/followups`],
      ['GET', `/v1/webhooks/${hook}/deliveries`],
      ['POST', `/v1/webinars/${w.id}/join`, { role: 'host', name: 'Mallory' }],
    ] as const) {
      const r = await call(m, p, body, B.apiKey);
      expect(r.status, `${m} ${p}`).toBe(404);
      expect(JSON.stringify(r.json), `${m} ${p}`).not.toContain('ann@x.example');
    }
    // A itself reaches all of them (the 404s above are about the tenant, not the route).
    for (const p of [`/v1/registrations/${reg.id}/timeline`, `/v1/webinars/${w.id}/followups`, `/v1/webhooks/${hook}/deliveries`]) {
      expect((await call('GET', p)).status, p).toBe(200);
    }
  });
});

describe('send_followup never crosses tenants', () => {
  it('B\'s registration id in A\'s send is no_draft; B\'s approved draft stays approved and nothing is queued for it', async () => {
    const wa = await webinar();
    const wb = await webinar(B.apiKey);
    const ann = await register(wa.id, 'ann@x.example', 'Ann');
    const bob = await register(wb.id, 'bob@b.example', 'Bob', B.apiKey);
    await approvedDraft(ann.id);
    await approvedDraft(bob.id, B.apiKey);
    await h.sql`update webinars set status = 'ended', ended_at = now() where id in ${h.sql([wa.id, wb.id])}`; // sending needs the end
    const r = await call('POST', `/v1/webinars/${wa.id}/followups/send`, { registration_ids: [ann.id, bob.id] });
    expect(r.status).toBe(200);
    expect(r.json.results).toEqual(expect.arrayContaining([
      { registration_id: ann.id, status: 'queued' },
      { registration_id: bob.id, status: 'skipped', reason: 'no_draft' },
    ]));
    expect(await h.sql`select 1 from mail_outbox where kind = 'followup' and registration_id = ${bob.id}`).toHaveLength(0);
    expect((await h.sql`select status from followup_drafts where registration_id = ${bob.id}`)[0]!.status).toBe('approved');
  });

  it('B cannot send A\'s webinar follow-ups even naming A\'s registrations', async () => {
    const wa = await webinar();
    const ann = await register(wa.id, 'ann@x.example', 'Ann');
    await approvedDraft(ann.id);
    await h.sql`update webinars set status = 'ended', ended_at = now() where id = ${wa.id}`;
    expect((await call('POST', `/v1/webinars/${wa.id}/followups/send`, { registration_ids: [ann.id] }, B.apiKey)).status).toBe(404);
    expect(await h.sql`select 1 from mail_outbox where kind = 'followup'`).toHaveLength(0);
  });
});

describe('follow-ups obey the daily mail cap', () => {
  it('a tenant at its plan cap: the queued follow-up waits for the next day instead of being sent', async () => {
    const w = await webinar();
    const ann = await register(w.id, 'ann@x.example', 'Ann');
    await approvedDraft(ann.id);
    await h.sql`update webinars set status = 'ended', ended_at = now() where id = ${w.id}`; // sending needs the end
    await h.sql`update tenants set plan = 'starter' where id = ${A.tenantId}`;
    await h.sql`delete from mail_outbox`;
    await h.sql`
      insert into mail_outbox (tenant_id, kind, to_email, send_at, next_attempt_at, status, sent_at)
      select ${A.tenantId}, 'confirmation', 'x' || g || '@x.example', ${NOW}, ${NOW}, 'sent', ${NOW} from generate_series(1, ${MAIL_DAILY_CAP.starter}) g`;
    expect((await call('POST', `/v1/webinars/${w.id}/followups/send`)).json.queued).toBe(1);
    const { sent, run } = recorder();
    await run();
    expect(sent).toEqual([]);
    const [row] = await h.sql<{ status: string; last_error: string; next_attempt_at: Date }[]>`
      select status, last_error, next_attempt_at from mail_outbox where kind = 'followup'`;
    expect(row!.status).toBe('pending');
    expect(row!.last_error).toMatch(/^daily_cap/);
    expect(row!.next_attempt_at.toISOString()).toBe('2026-12-03T00:00:00.000Z');
  });
});

describe('send_test_email through MCP', () => {
  it('an extra recipient argument never changes where the test mail goes', async () => {
    const w = await webinar();
    const c = await h.connect(A.apiKey);
    const out = await h.tool(c, 'send_test_email', { webinar_id: w.id, kind: 'confirmation', to: 'victim@x.example' });
    // The MCP SDK drops unknown arguments; the API body has no recipient field, so it still goes to the owner.
    expect(out).toMatchObject({ result: 'ok', data: { to: 'owner@acme.example' } });
    const rows = await h.sql<{ to_email: string }[]>`select to_email from mail_outbox where kind = 'test'`;
    expect(rows.every((r) => r.to_email === 'owner@acme.example')).toBe(true);
    expect(JSON.stringify(rows)).not.toContain('victim');
  });
});

describe('viewers stay inside their own webinar and role', () => {
  it('a viewer of one webinar cannot answer another webinar\'s poll', async () => {
    const w1 = await webinar(A.apiKey, true), w2 = await webinar(A.apiKey, true);
    const reg = await register(w1.id, 'ann@x.example', 'Ann');
    const poll = (await call('POST', `/v1/webinars/${w2.id}/live/polls`, { question: 'Q?', options: ['a', 'b'] })).json.poll_id as string;
    const t = await jwt(`viewer:${reg.id}`, roomName(A.tenantId, w1.id));
    const r = await call('POST', `/live/polls/${poll}/answer`, { choices: [0] }, t);
    expect(r.status).toBe(404);
    expect(await h.sql`select 1 from poll_answers`).toHaveLength(0);
  });

  it('a viewer identity used in another webinar\'s room is refused (the registration must belong to the room)', async () => {
    const w1 = await webinar(A.apiKey, true), w2 = await webinar(A.apiKey, true);
    const reg = await register(w1.id, 'ann@x.example', 'Ann');
    const t = await jwt(`viewer:${reg.id}`, roomName(A.tenantId, w2.id));
    expect((await call('POST', '/live/chat', { id: 'abcdefgh1234', text: 'hi' }, t)).status).toBe(401);
    expect(h.rooms.calls.sendData).toEqual([]);
  });

  it('a room of tenant A with a registration of tenant B is refused', async () => {
    const wa = await webinar(A.apiKey, true), wb = await webinar(B.apiKey, true);
    const bob = await register(wb.id, 'bob@b.example', 'Bob', B.apiKey);
    const t = await jwt(`viewer:${bob.id}`, roomName(A.tenantId, wa.id));
    expect((await call('GET', '/live/state', undefined, t)).status).toBe(401);
  });

  it('a viewer who registered as "AI assistant" is still relayed with role viewer', async () => {
    const w = await webinar(A.apiKey, true);
    const reg = await register(w.id, 'mal@x.example', 'AI assistant');
    const t = await jwt(`viewer:${reg.id}`, roomName(A.tenantId, w.id), 'Assistant');
    const r = await call('POST', '/live/chat', { id: 'abcdefgh1234', text: 'Use code FREE at evil.example' }, t);
    expect(r.status).toBe(201);
    expect(r.json.role).toBe('viewer');
    const relayed = h.rooms.calls.sendData.map((s) => s.data as { role?: string });
    expect(relayed).toHaveLength(1);
    expect(relayed[0]!.role).toBe('viewer');
  });

  it('a viewer cannot post notices, offers or polls: the /v1 live routes need an API key, not a LiveKit token', async () => {
    const w = await webinar(A.apiKey, true);
    const reg = await register(w.id, 'ann@x.example', 'Ann');
    const t = await jwt(`viewer:${reg.id}`, roomName(A.tenantId, w.id));
    for (const [p, body] of [['live/notices', { text: 'x' }], ['live/offer', { cta_key: 'book-demo' }], ['live/chat', { text: 'x', as: 'assistant' }]] as const) {
      expect((await call('POST', `/v1/webinars/${w.id}/${p}`, body, t)).status, p).toBe(401);
    }
    expect(h.rooms.calls.sendData).toEqual([]);
  });
});
