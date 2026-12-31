import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import { createSocket, type Socket } from 'node:dgram';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { THROTTLE_MS, runOnce, step, stun, type CheckState } from '../scripts/uptime-check.js';

const MIN = 60_000;
describe('uptime alert rules (step)', () => {
  const run = (prev: Record<string, CheckState>, ok: boolean, now: number, failAfter?: number) => step(prev, [{ name: 'api', ok, detail: ok ? 'HTTP 200' : 'HTTP 502', failAfter }], now);

  it('alerts after 2 failures in a row, once, and once on recovery', () => {
    let s = run({}, false, 0);
    expect(s.alerts).toEqual([]);
    s = run(s.state, false, MIN);
    expect(s.alerts).toEqual([{ name: 'api', kind: 'down', detail: 'HTTP 502', since: MIN }]);
    s = run(s.state, false, 2 * MIN);
    expect(s.alerts).toEqual([]);
    s = run(s.state, true, 3 * MIN);
    expect(s.alerts).toMatchObject([{ name: 'api', kind: 'recovered', since: MIN }]);
    expect(run(s.state, true, 4 * MIN).alerts).toEqual([]);
  });

  it('a single blip never alerts', () => {
    let s = run({}, false, 0);
    s = run(s.state, true, MIN);
    s = run(s.state, false, 2 * MIN);
    expect(run(s.state, true, 3 * MIN).alerts).toEqual([]);
  });

  it('flapping: at most one down alert per 15 minutes, a held-back down alert goes out when the window ends', () => {
    let s = run({}, false, 0); s = run(s.state, false, MIN); // down alert at 1 min
    s = run(s.state, true, 2 * MIN); // recovered alert
    expect(s.alerts[0]!.kind).toBe('recovered');
    s = run(s.state, false, 3 * MIN); s = run(s.state, false, 4 * MIN);
    expect(s.alerts).toEqual([]); // throttled: last alert at 2 min
    s = run(s.state, false, 2 * MIN + THROTTLE_MS - 1);
    expect(s.alerts).toEqual([]);
    s = run(s.state, false, 2 * MIN + THROTTLE_MS);
    expect(s.alerts).toMatchObject([{ kind: 'down', since: 4 * MIN }]);
  });

  it('failAfter 1 alerts on the first failure; a check that disappears while down recovers', () => {
    const s = step({}, [{ name: 'host_video:w1', ok: false, detail: 'no host video', failAfter: 1 }], 0);
    expect(s.alerts).toHaveLength(1);
    const gone = step(s.state, [], MIN);
    expect(gone.alerts).toMatchObject([{ name: 'host_video:w1', kind: 'recovered', detail: 'no longer checked' }]);
  });
});

describe('uptime checker end to end (local fakes, mail to a local Resend stub)', () => {
  let api: Server, stub: Server, udp: Socket, udpPort = 0, apiPort = 0, stubPort = 0;
  let healthy = true, deep: any = {};
  const mails: { subject: string; text: string; to: string[] }[] = [];
  beforeAll(async () => {
    api = createServer((req, res) => {
      if (req.url === '/health/deep') {
        if (req.headers.authorization !== 'Bearer hc') return res.writeHead(401).end();
        return res.writeHead(deep.ok ? 200 : 503, { 'Content-Type': 'application/json' }).end(JSON.stringify(deep));
      }
      res.writeHead(healthy ? 200 : 502).end(healthy ? '{"ok":true}' : 'bad gateway');
    });
    stub = createServer((req, res) => {
      let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => { mails.push(JSON.parse(b)); res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"id":"stub"}'); });
    });
    udp = createSocket('udp4');
    udp.on('message', (m, r) => { const out = Buffer.from(m); out.writeUInt16BE(0x0101, 0); udp.send(out, r.port, r.address); });
    await Promise.all([new Promise<void>((r) => api.listen(0, '127.0.0.1', r)), new Promise<void>((r) => stub.listen(0, '127.0.0.1', r)), new Promise<void>((r) => udp.bind(0, '127.0.0.1', r))]);
    apiPort = (api.address() as { port: number }).port; stubPort = (stub.address() as { port: number }).port; udpPort = udp.address().port;
  });
  afterAll(() => { api.close(); stub.close(); udp.close(); });

  it('STUN probe: reply from a server, timeout from a closed port', async () => {
    expect(await stun('s', '127.0.0.1', udpPort)).toMatchObject({ ok: true });
    expect(await stun('s', '127.0.0.1', 9, 300)).toMatchObject({ ok: false, detail: 'no STUN reply in 300 ms' });
  });

  it('two failed runs -> one mail; host video gone -> mail at once; recovery -> mail', async () => {
    const env = {
      WC_UPTIME_API: `http://127.0.0.1:${apiPort}`, WC_UPTIME_LK: `http://127.0.0.1:${apiPort}/`, WC_UPTIME_STUN: `127.0.0.1:${udpPort}`,
      WC_HEALTH_TOKEN: 'hc', WC_UPTIME_STATE: join(mkdtempSync(join(tmpdir(), 'wc-uptime-')), 'state.json'),
      RESEND_API_KEY: 're_test', RESEND_API_URL: `http://127.0.0.1:${stubPort}`, WC_ALERT_EMAIL: 'owner@example.com',
    };
    const okDeep = { ok: true, checks: { db: { ok: true }, livekit: { ok: true }, outbox: { ok: true, failed_24h: 0 }, disk: { ok: true } }, live: [] };
    deep = okDeep;
    let t = Date.parse('2026-12-01T15:00:00Z');
    expect((await runOnce(env, t)).alerts).toEqual([]);
    healthy = false;
    expect((await runOnce(env, (t += MIN))).alerts).toEqual([]);
    const down = await runOnce(env, (t += MIN));
    expect(down.delivered).toEqual(['email']);
    expect(mails.at(-1)).toMatchObject({ to: ['owner@example.com'], subject: '[webinarclose] DOWN: api, livekit' });
    expect(mails.at(-1)!.text).toContain('api: HTTP 502');
    healthy = true;
    deep = { ...okDeep, ok: false, live: [{ id: 'w1', title: 'Launch', ok: false, host_track_missing_s: 75, paused_at: null }] };
    const r = await runOnce(env, (t += MIN));
    expect(r.alerts.map((a) => `${a.kind} ${a.name}`).sort()).toEqual(['down host_video:w1', 'recovered api', 'recovered livekit']);
    expect(mails.at(-1)!.text).toContain('webinar w1 is live but no host video for 75 s');
    expect(mails.at(-1)!.text).not.toContain('Launch');
    deep = okDeep;
    expect((await runOnce(env, (t += MIN))).alerts).toMatchObject([{ name: 'host_video:w1', kind: 'recovered' }]);
    expect(mails).toHaveLength(3);
  });

  it('a failed recording alerts on the first run', async () => {
    deep = { ok: false, checks: { recordings: { ok: false, failed_24h: 1 } }, live: [] };
    const env = { WC_UPTIME_API: `http://127.0.0.1:${apiPort}`, WC_UPTIME_LK: `http://127.0.0.1:${apiPort}/`, WC_UPTIME_STUN: `127.0.0.1:${udpPort}`,
      WC_HEALTH_TOKEN: 'hc', WC_UPTIME_STATE: join(mkdtempSync(join(tmpdir(), 'wc-uptime-')), 'state.json'),
      RESEND_API_KEY: 're_test', RESEND_API_URL: `http://127.0.0.1:${stubPort}`, WC_ALERT_EMAIL: 'owner@example.com' };
    expect((await runOnce(env, 0)).alerts).toMatchObject([{ name: 'deep.recordings', kind: 'down' }]);
  });

  it('an alert that could not be delivered is sent again on the next run', async () => {
    const env = { WC_UPTIME_API: `http://127.0.0.1:${apiPort}`, WC_UPTIME_LK: `http://127.0.0.1:${apiPort}/`, WC_UPTIME_STUN: `127.0.0.1:${udpPort}`,
      WC_UPTIME_STATE: join(mkdtempSync(join(tmpdir(), 'wc-uptime-')), 'state.json'), WC_ALERT_WEBHOOK: 'http://127.0.0.1:9/never' };
    healthy = false;
    let t = 0;
    await runOnce(env, (t += MIN));
    expect((await runOnce(env, (t += MIN))).delivered).toEqual([]);
    const before = mails.length;
    const r = await runOnce({ ...env, WC_ALERT_WEBHOOK: undefined, RESEND_API_KEY: 're', RESEND_API_URL: `http://127.0.0.1:${stubPort}`, WC_ALERT_EMAIL: 'o@x.io' }, (t += MIN));
    expect(r.alerts.map((a) => a.kind)).toEqual(['down', 'down']);
    expect(mails.length).toBe(before + 1);
    healthy = true;
  });
});
