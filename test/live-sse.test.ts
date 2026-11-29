import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { LIVE_TIMING } from '../src/live-agent.js';
import { startMcpApp } from './helpers/mcp.js';

// SSE stream GET /v1/webinars/:id/live/stream: frames, Last-Event-ID resume, heartbeat, viewers, close on ended or
// after the max duration, per-account cap. Timings are shortened through LIVE_TIMING.
let h: Awaited<ReturnType<typeof startMcpApp>>;
let key: string;
const DEFAULT_TIMING = { ...LIVE_TIMING };

const call = async (method: string, path: string, body?: unknown, auth = key) => {
  const res = await h.app.request(path, { method, headers: { Authorization: `Bearer ${auth}`, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, json: (await res.json().catch(() => undefined)) as any };
};
const liveWebinar = async () => {
  const r = await call('POST', '/v1/webinars', { title: 'SSE', starts_at: '2026-12-01T15:00:00Z', duration_min: 60, max_viewers: 50, emails_enabled: false });
  await h.sql`update webinars set status = 'live' where id = ${r.json.id}`;
  return r.json.id as string;
};

/** Opens the stream; read(until) collects text until the predicate holds, the stream ends or 3 s pass. */
async function open(path: string, headers: Record<string, string> = {}) {
  const res = await h.app.request(path, { headers: { Authorization: `Bearer ${key}`, ...headers } });
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let text = '', done = false;
  // One read in flight at a time, kept across timeouts: a new reader.read() after a timed-out race would leave the
  // old one pending and its chunk would be lost (seen as a missing close frame on a loaded machine).
  let pending: Promise<ReadableStreamReadResult<Uint8Array>> | null = null;
  const read = async (until: (t: string) => boolean) => {
    const deadline = Date.now() + 3000;
    while (!done && !until(text) && Date.now() < deadline) {
      pending ??= reader.read();
      const chunk = await Promise.race([pending, new Promise<null>((r) => setTimeout(() => r(null), 100))]);
      if (chunk === null) continue;
      pending = null;
      if (chunk.done) done = true; else text += dec.decode(chunk.value, { stream: true });
    }
    return text;
  };
  return { res, read, done: () => done, close: () => reader.cancel().catch(() => {}) };
}
/** Parsed SSE frames (comments dropped). */
const frames = (text: string) => text.split('\n\n').filter((b) => b.trim() && !b.startsWith(':')).map((b) => {
  const f: Record<string, string> = {};
  for (const line of b.split('\n')) { const i = line.indexOf(':'); if (i > 0) f[line.slice(0, i)] = line.slice(i + 1).trim(); }
  return f;
});

beforeAll(async () => { h = await startMcpApp(); });
afterAll(async () => { Object.assign(LIVE_TIMING, DEFAULT_TIMING); await h.stop(); });
beforeEach(async () => {
  await h.reset();
  ({ apiKey: key } = await h.tenant('SSE'));
  Object.assign(LIVE_TIMING, { pollMs: 20, heartbeatMs: 80, viewersMs: 150, maxStreamMs: 5000, maxStreamsPerTenant: 10 });
});

describe('live SSE stream', () => {
  it('sends a viewers frame, then new events as frames (id = event id, event = type), and closes on webinar.ended', async () => {
    const w = await liveWebinar();
    const s = await open(`/v1/webinars/${w}/live/stream`);
    expect(s.res.headers.get('content-type')).toMatch(/text\/event-stream/);
    expect(frames(await s.read((t) => t.includes('event: viewers')))[0]).toMatchObject({ event: 'viewers', data: '{"viewers_now":0,"status":"live"}' });
    const posted = (await call('POST', `/v1/webinars/${w}/live/chat`, { text: 'hello stream' })).json;
    const text = await s.read((t) => t.includes('event: chat.message'));
    const chat = frames(text).find((f) => f.event === 'chat.message')!;
    expect(chat.id).toBe(String(posted.id));
    expect(JSON.parse(chat.data!)).toMatchObject({ id: posted.id, type: 'chat.message', actor: 'assistant', data: { text: 'hello stream', role: 'assistant' } });
    expect(frames(text).some((f) => f.event === 'webinar.live')).toBe(false); // no cursor: new events only
    await h.sql`update webinars set status = 'ended' where id = ${w}`;
    const end = frames(await s.read((t) => t.includes('event: close')));
    expect(end.map((f) => f.event).slice(-2)).toEqual(['webinar.ended', 'close']);
    expect(JSON.parse(end.at(-1)!.data!)).toMatchObject({ reason: 'ended' });
    await s.read(() => false);
    expect(s.done()).toBe(true);
  });

  it('Last-Event-ID resumes after that event; ?after works the same', async () => {
    const w = await liveWebinar();
    const ids: number[] = [];
    for (const t of ['a', 'b', 'c']) ids.push((await call('POST', `/v1/webinars/${w}/live/chat`, { text: t })).json.id);
    const s = await open(`/v1/webinars/${w}/live/stream`, { 'Last-Event-ID': String(ids[0]) });
    const got = frames(await s.read((t) => t.includes(`id: ${ids[2]}`))).filter((f) => f.event === 'chat.message');
    expect(got.map((f) => Number(f.id))).toEqual([ids[1], ids[2]]);
    await s.close();
    const q = await open(`/v1/webinars/${w}/live/stream?after=${ids[1]}&types=chat.message`);
    expect(frames(await q.read((t) => t.includes(`id: ${ids[2]}`))).filter((f) => f.id).map((f) => Number(f.id))).toEqual([ids[2]]);
    await q.close();
  });

  it('heartbeat comments and repeated viewers frames keep the connection alive', async () => {
    const w = await liveWebinar();
    const s = await open(`/v1/webinars/${w}/live/stream`);
    const text = await s.read((t) => t.includes(': heartbeat') && (t.match(/event: viewers/g) ?? []).length >= 2);
    expect(text).toContain(': heartbeat');
    expect((text.match(/event: viewers/g) ?? []).length).toBeGreaterThanOrEqual(2);
    await s.close();
  });

  it('closes after the max duration with reason timeout, and on ended even when types hides webinar.ended', async () => {
    const w = await liveWebinar();
    LIVE_TIMING.maxStreamMs = 200;
    const s = await open(`/v1/webinars/${w}/live/stream`);
    const close = frames(await s.read((t) => t.includes('event: close'))).at(-1)!;
    expect(JSON.parse(close.data!)).toMatchObject({ reason: 'timeout' });
    LIVE_TIMING.maxStreamMs = 5000;
    const f = await open(`/v1/webinars/${w}/live/stream?types=chat.message`);
    await f.read((t) => t.includes('event: viewers'));
    await h.sql`update webinars set status = 'ended' where id = ${w}`;
    const last = frames(await f.read((t) => t.includes('event: close'))).at(-1)!;
    expect(JSON.parse(last.data!)).toMatchObject({ reason: 'ended' });
  });

  it('caps open streams per account (429 rate_limited) and frees the slot when a stream ends', async () => {
    const w = await liveWebinar();
    LIVE_TIMING.maxStreamsPerTenant = 1;
    LIVE_TIMING.maxStreamMs = 300;
    const s = await open(`/v1/webinars/${w}/live/stream`);
    await s.read((t) => t.includes('event: viewers'));
    const second = await call('GET', `/v1/webinars/${w}/live/stream`);
    expect([second.status, second.json.error.code]).toEqual([429, 'rate_limited']);
    await s.read((t) => t.includes('event: close'));
    await s.read(() => false);
    const third = await open(`/v1/webinars/${w}/live/stream`);
    expect(third.res.status).toBe(200);
    await third.close();
  });

  it('404 for another tenant and 400 for an unknown query field', async () => {
    const w = await liveWebinar();
    const b = await h.tenant('B');
    expect((await call('GET', `/v1/webinars/${w}/live/stream`, undefined, b.apiKey)).status).toBe(404);
    expect((await call('GET', `/v1/webinars/${w}/live/stream?limit=5`)).status).toBe(400);
  });
});
