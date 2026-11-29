// Local chaos run for the live path: real API process, local Postgres (WC_DATABASE_URL), local LiveKit
// (webinarclose-dev), headless Chrome. Run: env -u DATABASE_URL node_modules/.bin/tsx --env-file=.env scripts/chaos-local.ts
// Scenarios: subscriber offline 10 s, host page reload, same join link in two tabs, LiveKit restart (CHAOS_LK_RESTART=1,
// needs `sudo -n docker`). Nothing leaves this machine: mail goes to a closed local port, emails are off per webinar.
import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdirSync, writeFileSync, appendFileSync, createWriteStream } from 'node:fs';
import { connect } from '../src/db.js';
import { createTenant } from '../src/keys.js';

const OUT = new URL('../e2e-artifacts/chaos/', import.meta.url).pathname;
const API = 'http://127.0.0.1:3150'; // fixed: livekit.yaml sends webhooks here
const SITE_PORT = 3161, SITE = `http://127.0.0.1:${SITE_PORT}`;
const PLAYWRIGHT = process.env.PLAYWRIGHT_CORE ?? '/usr/local/lib/t3-deploy/node_modules/playwright-core/index.mjs';
const CHROME = process.env.CHROME ?? '/usr/bin/google-chrome';
if (process.env.DATABASE_URL) throw new Error('run with env -u DATABASE_URL (it may point at the database of another app)');
mkdirSync(OUT, { recursive: true });
writeFileSync(`${OUT}chaos.log`, '');
const t0 = Date.now();
const log = (...a: unknown[]) => {
  const line = `[${((Date.now() - t0) / 1000).toFixed(1).padStart(6)}s] ${a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')}`;
  console.log(line);
  appendFileSync(`${OUT}chaos.log`, line + '\n');
};
const results: { name: string; ok: boolean; detail?: unknown }[] = [];
const check = (name: string, ok: boolean, detail?: unknown) => { results.push({ name, ok, detail }); log(`${ok ? 'PASS' : 'FAIL'} ${name}`, detail ?? ''); };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(fn: () => Promise<T | undefined | false>, timeoutMs: number, everyMs = 250): Promise<T | undefined> {
  const end = Date.now() + timeoutMs;
  for (;;) { const v = await fn(); if (v) return v as T; if (Date.now() > end) return undefined; await sleep(everyMs); }
}

const PUBLISHER = `<!doctype html><meta charset="utf-8"><title>publisher</title>
<script src="https://cdn.jsdelivr.net/npm/livekit-client@2.25.0/dist/livekit-client.umd.js"></script>
<script>
window.publish = async (url, token) => {
  const room = new LivekitClient.Room({ dynacast: true });
  await room.connect(url, token);
  const tracks = await LivekitClient.createLocalTracks({ audio: true, video: { resolution: LivekitClient.VideoPresets.h720.resolution } });
  for (const t of tracks) await room.localParticipant.publishTrack(t, { simulcast: true });
  window.room = room;
  return room.localParticipant.trackPublications.size;
};
</script>`;
const site = createServer((_req, res) => res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(PUBLISHER));

let server: ChildProcess | undefined;
const api = async (method: string, path: string, body?: unknown, auth?: string) => {
  const res = await fetch(API + path, { method, body: body === undefined ? undefined : JSON.stringify(body),
    headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: `Bearer ${auth}` } : {}) } });
  const text = await res.text();
  let json: any; try { json = JSON.parse(text); } catch { json = undefined; }
  if (process.env.CHAOS_DEBUG) log(method, path, res.status);
  return { status: res.status, json };
};

async function main() {
  const sql = connect();
  await new Promise<void>((r) => site.listen(SITE_PORT, '127.0.0.1', r));
  const env: NodeJS.ProcessEnv = { ...process.env, HOST: '127.0.0.1', PORT: '3150', WC_PUBLIC_URL: API,
    RESEND_API_KEY: 're_local_none', RESEND_API_URL: 'http://127.0.0.1:9', STRIPE_SECRET_KEY: 'sk_test_chaos_never_called', STRIPE_WEBHOOK_SECRET: 'whsec_chaos',
    STRIPE_PRICE_STARTER: 'price_c1', STRIPE_PRICE_PRO: 'price_c2', STRIPE_PRICE_BUSINESS: 'price_c3', STRIPE_PRICE_SCALE: 'price_c4' };
  delete env.DATABASE_URL;
  // detached: tsx runs node as a child, so kill the whole group on exit or a stale API keeps port 3150.
  server = spawn('node_modules/.bin/tsx', ['--env-file=.env', 'src/server.ts'], { env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  const out = createWriteStream(`${OUT}server.log`); server.stdout!.pipe(out); server.stderr!.pipe(out);
  if (!(await until(() => fetch(`${API}/health`).then((r) => r.ok).catch(() => false), 30_000))) throw new Error('API did not start');

  const { tenantId, apiKey: key } = await createTenant(sql, 'chaos-local', 'test');
  const W = (await api('POST', '/v1/webinars', { title: 'Chaos run', starts_at: new Date(Date.now() + 60_000).toISOString(),
    duration_min: 30, max_viewers: 10, emails_enabled: false }, key)).json;
  const reg = async (n: string) => (await api('POST', `/v1/webinars/${W.id}/registrations`, { email: `${n}@chaos.example`, name: n, notify: false }, key)).json;
  const [a, b] = [await reg('ann'), await reg('bo')];
  const status = async () => (await sql`select status from webinars where id = ${W.id}`)[0]!.status as string;
  log('webinar', { id: W.id, tenantId });

  const { chromium } = await import(PLAYWRIGHT);
  const browser = await chromium.launch({ executablePath: CHROME, headless: true,
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--allow-loopback-in-peer-connection', '--autoplay-policy=no-user-gesture-required'] });
  const ctx = async () => { const c = await browser.newContext(); await c.grantPermissions(['camera', 'microphone']); return c; };
  const pubCtx = await ctx(), annCtx = await ctx(), boCtx = await ctx();

  const hj = await api('POST', `/v1/webinars/${W.id}/join`, { role: 'host', name: 'Host' }, key);
  if (hj.status !== 200) throw new Error(`host join ${hj.status} ${JSON.stringify(hj.json)}`);
  const host = hj.json;
  const pp = await pubCtx.newPage();
  await pp.goto(`${SITE}/publisher.html`);
  const publish = () => pp.evaluate(([u, t]: string[]) => (window as any).publish(u, t), [host.livekit_url, host.token]);
  check('host publishes 720p simulcast + audio', (await publish()) === 2);
  check('webinar goes live on room_started', !!(await until(async () => (await status()) === 'live', 10_000)));

  // A viewer page and a probe: loads (reloads) and what the player shows.
  const viewer = async (c: any, r: any, label: string) => {
    const p = await c.newPage();
    let loads = 0; p.on('load', () => { loads++; });
    p.on('console', (m: any) => { if (m.type() === 'error') log(`${label} console:`, m.text().slice(0, 200)); });
    await p.goto(r.join_url);
    const state = () => p.evaluate(() => {
      const v = document.querySelector('#player video') as HTMLVideoElement | null;
      const st = document.querySelector('#player .st') as HTMLElement | null;
      return { playing: !!v && v.videoWidth > 0 && !v.paused, frames: v ? (v as any).getVideoPlaybackQuality?.().totalVideoFrames ?? 0 : 0,
        st: st && !st.hidden ? st.textContent : '', h1: document.querySelector('h1')?.textContent ?? '' };
    }).catch(() => ({ playing: false, frames: 0, st: '(navigating)', h1: '' }));
    return { p, state, loads: () => loads };
  };
  const timeline = async (v: { state: () => Promise<any> }, ms: number, label: string) => {
    const seen: string[] = [];
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const s = await v.state();
      const line = `${s.playing ? 'playing' : 'stalled'} ${s.st || ''} ${s.h1 && !s.playing ? `[${s.h1}]` : ''}`.trim();
      if (seen.at(-1) !== line) { seen.push(line); log(`${label}:`, line); }
      await sleep(250);
    }
    return seen;
  };
  // Frames advancing = real media, not a frozen last frame.
  const advancing = async (v: { state: () => Promise<any> }) => {
    const f1 = (await v.state()).frames; await sleep(1500); const s = await v.state();
    return s.playing && s.frames > f1;
  };

  const ann = await viewer(annCtx, a, 'ann');
  const ttff = Date.now();
  check('viewer ann plays', !!(await until(() => advancing(ann), 30_000)), `${Date.now() - ttff} ms to advancing frames`);

  // ---------- 1. network drop: dev LiveKit unreachable over loopback (signal tcp 7880 + media udp 50100-50200) ----------
  // Chrome's offline emulation does not touch WebRTC, so drop packets instead (CHAOS_NET=1, needs sudo -n iptables).
  // Scoped to lo and the dev LiveKit ports only; it hits every dev participant, i.e. "viewer and host lose LiveKit".
  for (const ms of process.env.CHAOS_NET === '1' ? [10_000, 30_000] : []) {
    log(`--- 1. LiveKit unreachable for ${ms / 1000} s`);
    const rules = [['-p', 'tcp', '--dport', '7880'], ['-p', 'udp', '--dport', '50100:50200']].map((r) => ['INPUT', '-i', 'lo', ...r, '-j', 'DROP']);
    const before = ann.loads();
    try {
      for (const r of rules) execFileSync('sudo', ['-n', 'iptables', '-I', ...r]);
      await timeline(ann, ms, `ann net-down ${ms / 1000}s`);
    } finally {
      for (const r of rules) execFileSync('sudo', ['-n', 'iptables', '-D', ...r]);
    }
    const t1 = Date.now();
    const rec1 = await until(() => advancing(ann), 60_000);
    await timeline(ann, 1000, 'ann after');
    check(`1. viewer recovers after ${ms / 1000} s outage`, !!rec1, { ms_after_restore: Date.now() - t1, reloads: ann.loads() - before });
    check(`1. webinar still live after ${ms / 1000} s outage`, (await status()) === 'live', await status());
    if ((await pp.evaluate(() => (window as any).room?.state)) !== 'connected') { log('host dropped, republishing'); await pp.reload(); await publish(); }
  }

  // ---------- 2. host reloads ----------
  log('--- 2. host reload');
  await pp.reload();
  const tl2 = timeline(ann, 6000, 'ann during host reload');
  await sleep(2000);
  const t2 = Date.now();
  check('2. host republishes after reload', (await publish()) === 2);
  await tl2;
  const rec2 = await until(() => advancing(ann), 30_000);
  check('2. viewer gets video back after host reload', !!rec2, { ms_after_republish: Date.now() - t2 });
  check('2. webinar still live', (await status()) === 'live');

  // ---------- 3. same join link in two tabs ----------
  log('--- 3. same registration in two tabs');
  const loadsBefore = ann.loads();
  const ann2 = await viewer(boCtx, a, 'ann-tab2');
  await timeline(ann, 20_000, 'ann tab1');
  const s1 = await ann.state(), s2 = await ann2.state();
  check('3. two tabs settle (no reload ping-pong)', ann.loads() - loadsBefore <= 1 && ann2.loads() <= 2,
    { tab1_reloads_20s: ann.loads() - loadsBefore, tab2_loads: ann2.loads(), tab1: s1.st || (s1.playing ? 'playing' : 'stalled'), tab2: s2.st || (s2.playing ? 'playing' : 'stalled') });
  await ann2.p.close();

  // ---------- 4. LiveKit restart ----------
  if (process.env.CHAOS_LK_RESTART === '1') {
    const bo = await viewer(boCtx, b, 'bo');
    await until(() => advancing(bo), 30_000);
    log('--- 4. docker restart webinarclose-dev-livekit-1');
    const t4 = Date.now();
    execFileSync('sudo', ['-n', 'docker', 'restart', 'webinarclose-dev-livekit-1']);
    log('livekit restarted in', Date.now() - t4, 'ms');
    const tl4 = timeline(bo, 40_000, 'bo during LK restart');
    await sleep(3000);
    const st4 = await status();
    log('webinar status after restart:', st4);
    const h = await api('POST', `/v1/webinars/${W.id}/join`, { role: 'host', name: 'Host' }, key);
    log('host rejoin after restart:', h.status, h.json?.error ?? '');
    if (h.status === 200) { await pp.reload(); await pp.evaluate(([u, t]: string[]) => (window as any).publish(u, t), [h.json.livekit_url, h.json.token]); }
    await tl4;
    check('4. webinar not ended by a LiveKit restart', st4 !== 'ended', st4);
    check('4. host can rejoin after LiveKit restart', h.status === 200, h.status);
    check('4. viewer plays again after LiveKit restart', !!(await until(() => advancing(bo), 30_000)), { reloads: bo.loads() - 1, status: await status() });
  }

  await browser.close();
  await api('POST', `/v1/webinars/${W.id}/end`, {}, key);
  writeFileSync(`${OUT}results.json`, JSON.stringify(results, null, 2));
  log(`${results.filter((r) => r.ok).length}/${results.length} passed`);
  await sql.end();
}

main().catch((e) => { log('ERROR', String(e?.stack ?? e)); process.exitCode = 1; })
  .finally(() => { try { process.kill(-server!.pid!); } catch { /* already gone */ } site.close(); setTimeout(() => process.exit(), 500); });
