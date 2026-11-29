import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { AccessToken } from 'livekit-server-sdk';
import { roomName } from '../src/app.js';
import { LIVE_TIMING } from '../src/live-agent.js';
import { pollResults } from '../src/live-events.js';
import { TEST_CFG, startMcpApp } from './helpers/mcp.js';

// Live webinar agent hooks (PLAN.md section 5): /v1 live actions, /live/* JWT routes, triggers, watch long poll.
// LiveKit is the recording mock from test/helpers/mcp.ts; nothing leaves the process.
let h: Awaited<ReturnType<typeof startMcpApp>>;
let key: string, tenantId: string;

const call = async (method: string, path: string, body?: unknown, auth: string | null = key) => {
  const res = await h.app.request(path, {
    method, headers: { ...(auth ? { Authorization: `Bearer ${auth}` } : {}), 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json().catch(() => undefined)) as any };
};
const PAGE = { hosts: [{ name: 'Hanna Host' }], ctas: [{ key: 'book-demo', label: 'Book a demo', url: 'https://example.com/demo' }] };
const webinar = async (live = true, page: Record<string, unknown> = PAGE, k = key) => {
  const r = await call('POST', '/v1/webinars', { title: 'Live hooks', starts_at: '2026-12-01T15:00:00Z', duration_min: 60, max_viewers: 50, emails_enabled: false, page }, k);
  expect(r.status, JSON.stringify(r.json)).toBe(201);
  if (live) await h.sql`update webinars set status = 'live' where id = ${r.json.id}`;
  return r.json as { id: string; tenant_id: string };
};
const register = async (w: string, name = 'Ann Viewer', email = `ann${randomUUID().slice(0, 6)}@example.com`) => {
  const r = await call('POST', `/v1/webinars/${w}/registrations`, { email, name });
  expect(r.status).toBe(201);
  return r.json as { id: string; join_token: string; name: string };
};
const jwt = async (identity: string, room: string, name = 'Someone', secret = TEST_CFG.livekitApiSecret) => {
  const at = new AccessToken(TEST_CFG.livekitApiKey, secret, { identity, name, ttl: '1h' });
  at.addGrant({ roomJoin: true, room, canPublish: false, canSubscribe: true });
  return at.toJwt();
};
const viewerToken = async (w: { id: string }, reg: { id: string; name: string }) => jwt(`viewer:${reg.id}`, roomName(tenantId, w.id), reg.name);
const hostToken = async (w: { id: string }, name = 'Hanna Host') => jwt(`host:${randomUUID()}`, roomName(tenantId, w.id), name);
const sent = (topic: string) => h.rooms.calls.sendData.filter((s) => (s.options as { topic?: string }).topic === topic);
const events = async (w: string, type?: string) => h.sql<{ id: string; type: string; actor: string; data: any; registration_id: string | null }[]>`
  select id, type, actor, data, registration_id from live_events where webinar_id = ${w} ${type ? h.sql`and type = ${type}` : h.sql``} order by id`;

beforeAll(async () => { h = await startMcpApp(); });
afterAll(async () => h.stop());
beforeEach(async () => {
  await h.reset();
  ({ apiKey: key, tenantId } = await h.tenant('Acme Live'));
  LIVE_TIMING.longPollStepMs = 50;
});

describe('triggers fill live_events', () => {
  it('registration.created, viewer.joined/left, cta.clicked, webinar.live and webinar.ended', async () => {
    const w = await webinar(false);
    const reg = await register(w.id, 'Ann', 'ann@example.com');
    await h.sql`update webinars set status = 'live' where id = ${w.id}`;
    await h.sql`insert into funnel_events (tenant_id, webinar_id, registration_id, type) values (${tenantId}, ${w.id}, ${reg.id}, 'joined')`;
    await h.sql`insert into funnel_events (tenant_id, webinar_id, registration_id, type, data) values (${tenantId}, ${w.id}, ${reg.id}, 'left', ${h.sql.json({ seconds: 120 })})`;
    const click = await h.app.request(`/c/${w.id}/book-demo?r=${reg.join_token}`);
    expect(click.status).toBe(302);
    await h.sql`update webinars set status = 'ended' where id = ${w.id}`;
    const all = await events(w.id);
    expect(all.map((e) => e.type)).toEqual(['registration.created', 'webinar.live', 'viewer.joined', 'viewer.left', 'cta.clicked', 'webinar.ended']);
    expect(all[0]).toMatchObject({ actor: 'system', registration_id: reg.id, data: { email: 'ann@example.com', name: 'Ann', source: 'api' } });
    expect(all[3]!.data).toEqual({ seconds: 120 });
    expect(all[4]).toMatchObject({ actor: 'viewer', registration_id: reg.id, data: { cta: 'book-demo' } });
  });
});

describe('live actions over /v1', () => {
  it('post_chat as the assistant (default): stored, relayed on topic chat with role assistant and the assistant name', async () => {
    const w = await webinar();
    const r = await call('POST', `/v1/webinars/${w.id}/live/chat`, { text: '  Welcome! Ask me anything.\u0007 ' });
    expect(r.status).toBe(201);
    expect(r.json).toMatchObject({ name: 'Assistant', role: 'assistant', text: 'Welcome! Ask me anything.', hidden: false });
    const [e] = await events(w.id, 'chat.message');
    expect(e).toMatchObject({ actor: 'assistant', data: { role: 'assistant', name: 'Assistant', text: 'Welcome! Ask me anything.' } });
    expect(sent('chat')).toHaveLength(1);
    expect(sent('chat')[0]).toMatchObject({ room: roomName(tenantId, w.id), data: { t: 'msg', id: String(r.json.id), role: 'assistant', name: 'Assistant' } });
    expect((sent('chat')[0]!.options as { destinationIdentities?: string[] }).destinationIdentities).toBeUndefined();
  });

  it('assistant name from tenants.assistant_name, Dutch default "Assistent"; as host uses the first page host, AI-labelled for API keys', async () => {
    const nl = await webinar(true, { ...PAGE, language: 'nl' });
    expect((await call('POST', `/v1/webinars/${nl.id}/live/chat`, { text: 'Hoi' })).json.name).toBe('Assistent');
    await h.sql`update tenants set assistant_name = 'Robin' where id = ${tenantId}`;
    expect((await call('POST', `/v1/webinars/${nl.id}/live/chat`, { text: 'Hoi' })).json.name).toBe('Robin');
    const host = await call('POST', `/v1/webinars/${nl.id}/live/chat`, { text: 'Hello', as: 'host' });
    expect(host.json).toMatchObject({ name: 'Hanna Host (AI-assistent)', role: 'host' });
    expect((await events(nl.id, 'chat.message')).at(-1)).toMatchObject({ actor: 'api', data: { via: 'assistant' } });
    const noHosts = await webinar(true, { ctas: PAGE.ctas });
    expect((await call('POST', `/v1/webinars/${noHosts.id}/live/chat`, { text: 'Hello', as: 'host' })).json.name).toBe('Acme Live (AI assistant)');
  });

  it('every live action answers 409 not_live when the webinar is not live; nothing is stored or sent', async () => {
    const w = await webinar(false);
    const tries: [string, string, unknown?][] = [
      ['POST', 'live/chat', { text: 'hi' }], ['POST', 'live/offer', { cta_key: 'book-demo' }], ['DELETE', 'live/offer'],
      ['PUT', 'live/pin', { event_id: null }], ['POST', 'live/polls', { question: 'Q?', options: ['a', 'b'] }], ['POST', 'live/notices', { text: 'x' }],
    ];
    for (const [m, p, b] of tries) {
      const r = await call(m, `/v1/webinars/${w.id}/${p}`, b);
      expect([r.status, r.json.error.code], `${m} ${p}`).toEqual([409, 'not_live']);
    }
    expect((await events(w.id)).filter((e) => e.type !== 'registration.created')).toEqual([]);
    expect(h.rooms.calls.sendData).toEqual([]);
  });

  it('strict bodies and queries: unknown fields 400, text over 500 400', async () => {
    const w = await webinar();
    expect((await call('POST', `/v1/webinars/${w.id}/live/chat`, { text: 'hi', name: 'CEO' })).json.error.details.unknown_fields).toEqual(['name']);
    expect((await call('POST', `/v1/webinars/${w.id}/live/chat`, { text: 'a'.repeat(501) })).status).toBe(400);
    expect((await call('POST', `/v1/webinars/${w.id}/live/chat`, { text: ' \u0000 ' })).status).toBe(400);
    expect((await call('GET', `/v1/webinars/${w.id}/live/events?foo=1`)).status).toBe(400);
    expect((await call('GET', `/v1/webinars/${w.id}/live/events?types=nope`)).status).toBe(400);
    expect((await call('GET', `/v1/webinars/${w.id}/chat?limit=0`)).status).toBe(400);
  });

  it('show_offer needs a cta key from page.ctas; sets live_state and relays a /c link; hide clears it', async () => {
    const w = await webinar();
    const bad = await call('POST', `/v1/webinars/${w.id}/live/offer`, { cta_key: 'nope' });
    expect([bad.status, bad.json.error.details.known_cta_keys]).toEqual([400, ['book-demo']]);
    const r = await call('POST', `/v1/webinars/${w.id}/live/offer`, { cta_key: 'book-demo', headline: 'Only today' });
    expect(r.status).toBe(201);
    expect(r.json.offer).toEqual({ key: 'book-demo', label: 'Book a demo', headline: 'Only today', href: `/c/${w.id}/book-demo` });
    expect(sent('offer')[0]!.data).toEqual({ t: 'show', key: 'book-demo', label: 'Book a demo', headline: 'Only today', href: `/c/${w.id}/book-demo` });
    const [st] = await h.sql<{ live_state: any }[]>`select live_state from webinars where id = ${w.id}`;
    expect(st!.live_state.offer).toMatchObject({ cta_key: 'book-demo', headline: 'Only today' });
    const off = await call('DELETE', `/v1/webinars/${w.id}/live/offer`);
    expect(off.json).toMatchObject({ offer: null, hidden_cta_key: 'book-demo' });
    expect(sent('offer')[1]!.data).toEqual({ t: 'hide' });
    expect((await events(w.id)).map((e) => e.type)).toEqual(expect.arrayContaining(['offer.shown', 'offer.hidden']));
  });

  it('pin_message pins a visible chat message, refuses hidden or foreign ids, unpins with null', async () => {
    const w = await webinar();
    const m = (await call('POST', `/v1/webinars/${w.id}/live/chat`, { text: 'Pricing: see the offer' })).json;
    const r = await call('PUT', `/v1/webinars/${w.id}/live/pin`, { event_id: m.id });
    expect(r.json.pinned).toEqual({ event_id: m.id, text: 'Pricing: see the offer', name: 'Assistant', role: 'assistant' });
    expect(sent('chat').at(-1)!.data).toEqual({ t: 'pin', id: String(m.id), text: 'Pricing: see the offer', name: 'Assistant', role: 'assistant' });
    expect((await call('PUT', `/v1/webinars/${w.id}/live/pin`, { event_id: String(m.id) })).status).toBe(200); // string ids from payloads work too
    const other = await webinar();
    expect((await call('PUT', `/v1/webinars/${other.id}/live/pin`, { event_id: m.id })).status).toBe(404);
    expect((await call('PUT', `/v1/webinars/${w.id}/live/pin`, { event_id: null })).json.pinned).toBeNull();
    expect(sent('chat').at(-1)!.data).toEqual({ t: 'unpin' });
    await h.sql`update live_events set data = data || '{"hidden":true}' where id = ${m.id}`;
    expect((await call('PUT', `/v1/webinars/${w.id}/live/pin`, { event_id: m.id })).status).toBe(404);
  });

  it('polls: one open at a time, viewers answer once, results math, end twice gives the same results', async () => {
    const w = await webinar();
    const r = await call('POST', `/v1/webinars/${w.id}/live/polls`, { question: 'Team size?', options: ['1-10', '11-50', '51+'] });
    expect(r.status).toBe(201);
    expect(sent('poll')[0]!.data).toEqual({ t: 'start', id: r.json.poll_id, question: 'Team size?', options: ['1-10', '11-50', '51+'], multi: false });
    const again = await call('POST', `/v1/webinars/${w.id}/live/polls`, { question: 'Other?', options: ['a', 'b'] });
    expect([again.status, again.json.error.code]).toEqual([409, 'poll_open']);
    expect((await call('POST', `/v1/webinars/${w.id}/live/polls`, { question: 'Dup', options: ['a', 'a'] })).status).toBe(400);

    const answer = async (choices: unknown, token: string) => call('POST', `/live/polls/${r.json.poll_id}/answer`, { choices }, token);
    const regs = await Promise.all(['A', 'B', 'C'].map((n) => register(w.id, n)));
    const tokens = await Promise.all(regs.map((g) => viewerToken(w, g)));
    expect((await answer([0], tokens[0]!)).status).toBe(201);
    expect((await answer([1], tokens[0]!)).json.error.code).toBe('already_answered');
    expect((await answer([0, 1], tokens[1]!)).status).toBe(400); // single choice
    expect((await answer([3], tokens[1]!)).status).toBe(400); // no option 3
    expect((await answer([1], tokens[1]!)).status).toBe(201);
    expect((await answer([1], tokens[2]!)).status).toBe(201);
    expect((await answer([0], await hostToken(w))).json.error.code).toBe('viewer_only');
    const answered = await events(w.id, 'poll.answered');
    expect(answered).toHaveLength(3);
    expect(answered[0]).toMatchObject({ actor: 'viewer', registration_id: regs[0]!.id, data: { poll_id: r.json.poll_id, choices: [0] } });

    const end = await call('POST', `/v1/webinars/${w.id}/live/polls/${r.json.poll_id}/end`);
    expect(end.json).toMatchObject({ status: 'closed', total: 3, results: [
      { index: 0, option: '1-10', count: 1, pct: 33 }, { index: 1, option: '11-50', count: 2, pct: 67 }, { index: 2, option: '51+', count: 0, pct: 0 },
    ] });
    expect(sent('poll').at(-1)!.data).toEqual({ t: 'end', id: r.json.poll_id, results: { counts: [1, 2, 0], pct: [33, 67, 0], total: 3 } });
    const twice = await call('POST', `/v1/webinars/${w.id}/live/polls/${r.json.poll_id}/end`);
    expect(twice.json).toMatchObject({ event_id: null, total: 3, results: end.json.results });
    expect(sent('poll')).toHaveLength(2);
    expect((await answer([2], (await viewerToken(w, await register(w.id, 'D'))))).json.error.code).toBe('poll_closed');
    expect((await call('POST', `/v1/webinars/${w.id}/live/polls`, { question: 'Next', options: ['a', 'b'], multi: true })).status).toBe(201);
    expect((await call('POST', `/v1/webinars/${w.id}/live/polls/${randomUUID()}/end`)).status).toBe(404);
  });

  it('pollResults: largest remainder for single choice, rounded shares for multi, zero answers', () => {
    expect(pollResults(['a', 'b', 'c'], [[0], [1], [2]], false)).toEqual({ counts: [1, 1, 1], pct: [34, 33, 33], total: 3 });
    expect(pollResults(['a', 'b'], [], false)).toEqual({ counts: [0, 0], pct: [0, 0], total: 0 });
    expect(pollResults(['a', 'b', 'c'], [[0, 1], [0], [0, 2, 2]], true)).toEqual({ counts: [3, 1, 1], pct: [100, 33, 33], total: 3 });
    expect(pollResults(['a', 'b'], [[0], [9]], false).counts).toEqual([1, 0]); // out of range ignored
  });

  it('notify_host goes only to host identities listed by LiveKit; with no host it is kept with delivered_to 0', async () => {
    const w = await webinar();
    const room = roomName(tenantId, w.id);
    h.rooms.participants.set(room, [{ identity: 'host:1' }, { identity: 'viewer:x' }, { identity: 'host:2' }]);
    const r = await call('POST', `/v1/webinars/${w.id}/live/notices`, { text: 'Three people asked about pricing', level: 'warning' });
    expect(r.json).toMatchObject({ delivered_to: 2, level: 'warning', from: 'Assistant' });
    expect(sent('notice')).toHaveLength(1);
    expect(sent('notice')[0]).toMatchObject({ room, data: { t: 'notice', id: String(r.json.event_id), text: 'Three people asked about pricing', level: 'warning', from: 'Assistant' }, options: { topic: 'notice', destinationIdentities: ['host:1', 'host:2'] } });
    h.rooms.participants.set(room, [{ identity: 'viewer:x' }]);
    const none = await call('POST', `/v1/webinars/${w.id}/live/notices`, { text: 'Nobody hears this' });
    expect(none.json).toMatchObject({ delivered_to: 0, level: 'info' });
    expect(sent('notice')).toHaveLength(1);
    expect(await events(w.id, 'host.notice')).toHaveLength(2);
  });

  it('LiveKit down: saved and answered as a success with delivered false and a warning (no retry), the event stays', async () => {
    const w = await webinar();
    h.rooms.state.failSendData = true;
    const r = await call('POST', `/v1/webinars/${w.id}/live/chat`, { text: 'Still stored' });
    expect(r.status).toBe(201);
    expect(r.json).toMatchObject({ text: 'Still stored', delivered: false, warning: expect.stringContaining('Do not retry') });
    expect(await events(w.id, 'chat.message')).toHaveLength(1);
  });

  it('tenant B cannot read or act on tenant A webinars', async () => {
    const w = await webinar();
    const b = await h.tenant('Other');
    for (const [m, p, body] of [['GET', 'live/events'], ['GET', 'chat'], ['GET', 'live/stream'], ['POST', 'live/chat', { text: 'x' }], ['POST', 'live/notices', { text: 'x' }]] as const) {
      expect((await call(m, `/v1/webinars/${w.id}/${p}`, body, b.apiKey)).status, `${m} ${p}`).toBe(404);
    }
    expect(h.rooms.calls.sendData).toEqual([]);
  });
});

describe('/live/* with the LiveKit JWT', () => {
  it('rejects a missing, badly signed or non-webinar token and a room that does not exist', async () => {
    const w = await webinar();
    expect((await call('GET', '/live/state', undefined, null)).status).toBe(401);
    expect((await call('GET', '/live/state', undefined, 'not.a.jwt')).status).toBe(401);
    const room = roomName(tenantId, w.id);
    expect((await call('GET', '/live/state', undefined, await jwt('host:1', room, 'H', 'y'.repeat(32)))).status).toBe(401);
    expect((await call('GET', '/live/state', undefined, await jwt('egress:1', room))).status).toBe(401);
    expect((await call('GET', '/live/state', undefined, await jwt('host:1', roomName(tenantId, randomUUID())))).status).toBe(404);
    // A viewer token naming a registration of another webinar is refused.
    const other = await webinar();
    const reg = await register(other.id);
    expect((await call('GET', '/live/state', undefined, await jwt(`viewer:${reg.id}`, room))).status).toBe(401);
  });

  it('viewer chat: name from the registration, role viewer, relayed; 1 message per 2 s; 409 when not live', async () => {
    const w = await webinar();
    const reg = await register(w.id, 'Ann <b>Viewer</b>');
    const t = await jwt(`viewer:${reg.id}`, roomName(tenantId, w.id), 'Forged CEO');
    const r = await call('POST', '/live/chat', { id: 'abc123def456', text: 'How much does it cost?' }, t);
    expect(r.status).toBe(201);
    expect(r.json).toMatchObject({ client_id: 'abc123def456', name: 'Ann <b>Viewer</b>', role: 'viewer', text: 'How much does it cost?' });
    const [e] = await events(w.id, 'chat.message');
    expect(e).toMatchObject({ actor: 'viewer', registration_id: reg.id });
    expect(sent('chat')[0]!.data).toMatchObject({ t: 'msg', role: 'viewer', name: 'Ann <b>Viewer</b>' });
    const fast = await call('POST', '/live/chat', { id: 'abc123def457', text: 'again' }, t);
    expect([fast.status, fast.json.error.code]).toEqual([429, 'rate_limited']);
    expect((await call('POST', '/live/chat', { id: 'abc123def458', text: 'x', role: 'assistant' }, t)).status).toBe(400);
    const ended = await webinar(false);
    const reg2 = await register(ended.id);
    expect((await call('POST', '/live/chat', { id: 'abc123def459', text: 'x' }, await viewerToken(ended, reg2))).json.error.code).toBe('not_live');
  });

  it('real /join tokens cannot publish data but chat through /live/chat (viewer and host)', async () => {
    const w = await webinar();
    const reg = await register(w.id, 'Ann');
    const join = async (body: Record<string, unknown>) => (await call('POST', `/v1/webinars/${w.id}/join`, body)).json.token as string;
    const viewer = await join({ role: 'viewer', join_token: reg.join_token });
    const host = await join({ role: 'host', name: 'Hanna' });
    for (const t of [viewer, host]) {
      const claims = JSON.parse(Buffer.from(t.split('.')[1]!, 'base64url').toString());
      expect(claims.video.canPublishData).toBe(false);
    }
    expect((await call('POST', '/live/chat', { id: 'join12345678', text: 'Hi from the player' }, viewer)).json).toMatchObject({ role: 'viewer', name: 'Ann' });
    expect((await call('POST', '/live/chat', { id: 'join12345679', text: 'Hi from the studio' }, host)).json).toMatchObject({ role: 'host', name: 'Hanna' });
    expect(sent('chat').map((s) => (s.data as { text: string }).text)).toEqual(['Hi from the player', 'Hi from the studio']);
  });

  it('host chat uses the token name; only a host can hide, and hiding unpins', async () => {
    const w = await webinar();
    const reg = await register(w.id);
    const host = await hostToken(w, 'Hanna');
    const m = (await call('POST', '/live/chat', { id: 'host12345678', text: 'Welcome all' }, host)).json;
    expect(m).toMatchObject({ name: 'Hanna', role: 'host' });
    await call('PUT', `/v1/webinars/${w.id}/live/pin`, { event_id: m.id });
    expect((await call('POST', `/live/chat/${m.id}/hide`, undefined, await viewerToken(w, reg))).json.error.code).toBe('host_only');
    const hide = await call('POST', `/live/chat/${m.id}/hide`, undefined, host);
    expect(hide.json).toEqual({ id: m.id, hidden: true, delivered: true });
    expect(sent('chat').slice(-2).map((s) => s.data)).toEqual([{ t: 'hide', id: String(m.id) }, { t: 'unpin' }]);
    expect((await events(w.id, 'chat.hidden'))[0]!.data).toEqual({ event_id: m.id });
    expect((await call('POST', '/live/chat/999999/hide', undefined, host)).status).toBe(404);
    const hist = await call('GET', `/v1/webinars/${w.id}/chat`);
    expect(hist.json.data).toEqual([]);
    const all = await call('GET', `/v1/webinars/${w.id}/chat?include_hidden=true`);
    expect(all.json.data).toMatchObject([{ id: m.id, hidden: true, role: 'host' }]);
  });

  it('GET /live/state: offer with the /c link, own join token, open poll with answered, pinned and recent chat', async () => {
    const w = await webinar();
    const reg = await register(w.id);
    const t = await viewerToken(w, reg);
    await call('POST', `/v1/webinars/${w.id}/live/offer`, { cta_key: 'book-demo' });
    const m = (await call('POST', `/v1/webinars/${w.id}/live/chat`, { text: 'Read the pinned note' })).json;
    await call('PUT', `/v1/webinars/${w.id}/live/pin`, { event_id: m.id });
    const poll = (await call('POST', `/v1/webinars/${w.id}/live/polls`, { question: 'Q?', options: ['a', 'b'], multi: true })).json;
    let s = (await call('GET', '/live/state', undefined, t)).json;
    expect(s).toMatchObject({
      status: 'live', role: 'viewer', r: reg.join_token, assistant_name: 'Assistant',
      offer: { key: 'book-demo', label: 'Book a demo', headline: null, href: `/c/${w.id}/book-demo` },
      pinned: { t: 'pin', id: String(m.id), role: 'assistant' },
      poll: { id: poll.poll_id, question: 'Q?', options: ['a', 'b'], multi: true, answered: null },
      chat: [{ t: 'msg', id: String(m.id), text: 'Read the pinned note', role: 'assistant' }],
    });
    await call('POST', `/live/polls/${poll.poll_id}/answer`, { choices: [1, 0] }, t);
    s = (await call('GET', '/live/state', undefined, t)).json;
    expect(s.poll.answered).toEqual([0, 1]);
    const hs = (await call('GET', '/live/state', undefined, await hostToken(w))).json;
    expect([hs.role, hs.r]).toEqual(['host', null]);
  });
});

describe('watch (GET /v1/webinars/:id/live/events) and chat history', () => {
  it('cursor paging, types filter, viewers_now and status', async () => {
    const w = await webinar();
    const reg = await register(w.id);
    await h.sql`insert into attendance (tenant_id, webinar_id, registration_id, joined_at) values (${tenantId}, ${w.id}, ${reg.id}, now())`;
    await call('POST', `/v1/webinars/${w.id}/live/chat`, { text: 'one' });
    await call('POST', `/v1/webinars/${w.id}/live/chat`, { text: 'two' });
    const first = (await call('GET', `/v1/webinars/${w.id}/live/events?limit=2`)).json;
    expect(first.events.map((e: any) => e.type)).toEqual(['webinar.live', 'registration.created']);
    expect(first).toMatchObject({ viewers_now: 1, status: 'live', cursor: first.events[1].id });
    const next = (await call('GET', `/v1/webinars/${w.id}/live/events?after=${first.cursor}`)).json;
    expect(next.events.map((e: any) => e.data.text)).toEqual(['one', 'two']);
    const chatOnly = (await call('GET', `/v1/webinars/${w.id}/live/events?types=chat.message,viewer.joined&types=cta.clicked`)).json;
    expect(chatOnly.events.map((e: any) => e.type)).toEqual(['chat.message', 'chat.message']);
    const empty = (await call('GET', `/v1/webinars/${w.id}/live/events?after=${next.cursor}`)).json;
    expect([empty.events, empty.cursor]).toEqual([[], next.cursor]);
    const page1 = (await call('GET', `/v1/webinars/${w.id}/chat?limit=1`)).json;
    expect([page1.data.map((m: any) => m.text), page1.next_cursor]).toEqual([['one'], page1.data[0].id]);
    const page2 = (await call('GET', `/v1/webinars/${w.id}/chat?limit=1&after=${page1.next_cursor}`)).json;
    expect(page2.data.map((m: any) => m.text)).toEqual(['two']);
  });

  it('long poll: holds until the first new event arrives; times out empty; an ended webinar answers at once', async () => {
    const w = await webinar();
    const cur = (await call('GET', `/v1/webinars/${w.id}/live/events`)).json.cursor;
    const t0 = Date.now();
    const pending = call('GET', `/v1/webinars/${w.id}/live/events?after=${cur}&wait=5`);
    await new Promise((r) => setTimeout(r, 300));
    await call('POST', `/v1/webinars/${w.id}/live/chat`, { text: 'arrived' });
    const got = (await pending).json;
    expect(got.events.map((e: any) => e.data.text)).toEqual(['arrived']);
    expect(Date.now() - t0).toBeLessThan(3000);
    const t1 = Date.now();
    const none = (await call('GET', `/v1/webinars/${w.id}/live/events?after=${got.cursor}&wait=1`)).json;
    expect(none.events).toEqual([]);
    expect(Date.now() - t1).toBeGreaterThanOrEqual(950);
    await h.sql`update webinars set status = 'ended' where id = ${w.id}`;
    const end = (await call('GET', `/v1/webinars/${w.id}/live/events?after=${got.cursor}&wait=20`)).json;
    expect([end.events.map((e: any) => e.type), end.status]).toEqual([['webinar.ended'], 'ended']);
    const t2 = Date.now();
    expect((await call('GET', `/v1/webinars/${w.id}/live/events?after=${end.cursor}&wait=20`)).json.events).toEqual([]);
    expect(Date.now() - t2).toBeLessThan(1000);
  });
});

describe('Live MCP tools', () => {
  it('watch_live, post_chat, pin_message, show/hide_offer, start/end_poll, notify_host, get_chat_history', async () => {
    const w = await webinar();
    const c = await h.connect(key);
    const watched = await h.tool(c, 'watch_live', { webinar_id: w.id, wait: 0 });
    expect(watched).toMatchObject({ result: 'ok', data: { status: 'live', viewers_now: 0 } });
    const posted = await h.tool(c, 'post_chat', { webinar_id: w.id, text: 'Hi from the assistant' });
    expect(posted.data).toMatchObject({ role: 'assistant', name: 'Assistant' });
    expect((await h.tool(c, 'pin_message', { webinar_id: w.id, event_id: posted.data.id })).data.pinned.event_id).toBe(posted.data.id);
    expect((await h.tool(c, 'show_offer', { webinar_id: w.id, cta_key: 'nope' })).error_code).toBe('invalid_request');
    expect((await h.tool(c, 'show_offer', { webinar_id: w.id, cta_key: 'book-demo' })).data.offer.key).toBe('book-demo');
    expect((await h.tool(c, 'hide_offer', { webinar_id: w.id })).data.offer).toBeNull();
    const poll = await h.tool(c, 'start_poll', { webinar_id: w.id, question: 'Ready?', options: ['Yes', 'No'] });
    expect((await h.tool(c, 'start_poll', { webinar_id: w.id, question: 'Again?', options: ['Yes', 'No'] })).error_code).toBe('poll_open');
    expect((await h.tool(c, 'end_poll', { webinar_id: w.id, poll_id: poll.data.poll_id })).data).toMatchObject({ total: 0, status: 'closed' });
    expect((await h.tool(c, 'notify_host', { webinar_id: w.id, text: 'Pricing questions are coming in' })).data.delivered_to).toBe(0);
    const hist = await h.tool(c, 'get_chat_history', { webinar_id: w.id });
    expect(hist.data.data.map((m: any) => m.text)).toEqual(['Hi from the assistant']);
    const after = await h.tool(c, 'watch_live', { webinar_id: w.id, after: watched.data.cursor, types: ['offer.shown', 'poll.ended'], wait: 0 });
    expect(after.data.events.map((e: any) => e.type)).toEqual(['offer.shown', 'poll.ended']);
    await h.sql`update webinars set status = 'ended' where id = ${w.id}`;
    expect((await h.tool(c, 'post_chat', { webinar_id: w.id, text: 'late' })).error_code).toBe('not_live');
  });

  it('a read key sees watch_live and get_chat_history but not the live write tools', async () => {
    const { apiKey } = await h.tenant('Reader', 'test', 'read');
    const names = (await (await h.connect(apiKey, { scope: 'read' })).listTools()).tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(['watch_live', 'get_chat_history']));
    expect(names).not.toContain('post_chat');
    expect(names).not.toContain('notify_host');
  });
});
