// End-to-end proof of recordings + replays on this machine only: its own compose project (redis, RustFS bucket,
// LiveKit on 7890, egress) next to the shared dev stack, the API on 3151, a mail stub and headless Chrome.
// Run through scripts/e2e-local.sh replays. Tears its containers and volumes down at the end.
import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { mkdirSync, writeFileSync, appendFileSync, createWriteStream, readFileSync, statSync } from 'node:fs';
import { connect } from '../src/db.js';
import { createTenant } from '../src/keys.js';
import { storageClient } from '../src/storage.js';

const ROOT = new URL('../', import.meta.url).pathname;
const OUT = `${ROOT}e2e-artifacts/replays/`;
const PORT = 3151, API = `http://127.0.0.1:${PORT}`, STUB_PORT = 3198, SITE_PORT = 3161, SITE = `http://127.0.0.1:${SITE_PORT}`;
const LK_PORT = 7890, REDIS_PORT = 6391, S3_PORT = 9060, PROJECT = 'wc-replays-e2e';
const PLAYWRIGHT = process.env.PLAYWRIGHT_CORE ?? '/usr/local/lib/t3-deploy/node_modules/playwright-core/index.mjs';
const CHROME = process.env.CHROME ?? '/usr/bin/google-chrome';
const DOCKER = (process.env.DOCKER ?? 'docker').split(' ');
const RECORD_MS = Number(process.env.E2E_RECORD_MS ?? 45_000);

if (process.env.DATABASE_URL) throw new Error('run with env -u DATABASE_URL (it may point at the database of another app)');
mkdirSync(OUT, { recursive: true });
writeFileSync(`${OUT}e2e.log`, '');
const t0 = Date.now();
const log = (...a: unknown[]) => {
  const line = `[${((Date.now() - t0) / 1000).toFixed(1).padStart(6)}s] ${a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')}`;
  console.log(line);
  appendFileSync(`${OUT}e2e.log`, line + '\n');
};
const checks: { name: string; ok: boolean; detail?: unknown }[] = [];
const check = (name: string, ok: boolean, detail?: unknown) => { checks.push({ name, ok, detail }); log(`${ok ? 'PASS' : 'FAIL'} ${name}`, detail ?? ''); };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(label: string, fn: () => Promise<T | undefined | false> | T | undefined | false, timeoutMs: number, everyMs = 1000): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v as T;
    if (Date.now() > end) throw new Error(`timeout: ${label}`);
    await sleep(everyMs);
  }
}

// ---------- isolated media stack ----------
const env = process.env;
const s3 = { endpoint: `http://127.0.0.1:${S3_PORT}`, bucket: 'wc-e2e', accessKey: 'wce2ekey', secret: 'wce2esecret-local-only', region: 'us-east-1' };
const stackEnv = {
  ...env, WC_DEV_LIVEKIT_CONFIG: `${OUT}livekit.e2e.yaml`, WC_DEV_LIVEKIT_PORT: String(LK_PORT), WC_DEV_REDIS_PORT: String(REDIS_PORT),
  WC_DEV_S3_PORT: String(S3_PORT), WC_DEV_EGRESS_TEMPLATE_PORT: '7982', WC_DEV_EGRESS_HEALTH_PORT: '7983', WC_DEV_EGRESS_LOG_LEVEL: env.WC_DEV_EGRESS_LOG_LEVEL ?? 'info',
  WC_S3_KEY: s3.accessKey, WC_S3_SECRET: s3.secret, POSTGRES_PASSWORD: env.POSTGRES_PASSWORD ?? 'unused',
};
const compose = (...args: string[]) => execFileSync(DOCKER[0]!, [...(DOCKER[0] === 'sudo' ? ['-E'] : []), ...DOCKER.slice(1), 'compose', '-p', PROJECT, '-f', `${ROOT}docker-compose.yml`, ...args],
  { env: stackEnv, stdio: ['ignore', 'pipe', 'pipe'], cwd: ROOT }).toString();
const dockerOut = (...args: string[]) => execFileSync(DOCKER[0]!, [...DOCKER.slice(1), ...args]).toString();
writeFileSync(`${OUT}livekit.e2e.yaml`, `port: ${LK_PORT}
bind_addresses: [127.0.0.1]
rtc:
  tcp_port: 0
  port_range_start: 50300
  port_range_end: 50400
  use_external_ip: false
  node_ip: 127.0.0.1
  enable_loopback_candidate: true
  ips: { includes: [127.0.0.1/32] }
redis: { address: 127.0.0.1:${REDIS_PORT} }
webhook:
  api_key: ${env.LIVEKIT_API_KEY}
  urls: [${API}/livekit/webhook]
logging: { level: info }
`);

// ---------- mail stub ----------
type Mail = { at: number; to: string; subject: string; text: string; headers?: Record<string, string> };
const mails: Mail[] = [];
const stub: Server = createServer((req, res) => {
  let body = '';
  req.on('data', (d) => (body += d));
  req.on('end', () => {
    const batch = req.url === '/emails/batch';
    const ids = (batch ? JSON.parse(body) : [JSON.parse(body)]).map((b: Mail & { to: string[] }) => {
      mails.push({ at: Date.now(), to: b.to[0]!, subject: b.subject, text: b.text, headers: b.headers });
      log(`stub <- mail to=${b.to[0]} subject="${b.subject}"`);
      return { id: `stub_${mails.length}` };
    });
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(batch ? { data: ids } : ids[0]));
  });
});
const PUBLISHER = `<!doctype html><meta charset="utf-8"><title>publisher</title>
<script src="https://cdn.jsdelivr.net/npm/livekit-client@2.25.0/dist/livekit-client.umd.js"></script>
<script>
window.publish = async (url, token) => {
  const room = new LivekitClient.Room();
  await room.connect(url, token);
  const tracks = await LivekitClient.createLocalTracks({ audio: true, video: { resolution: { width: 1280, height: 720 } } });
  for (const t of tracks) await room.localParticipant.publishTrack(t);
  window.room = room;
  return room.localParticipant.trackPublications.size;
};
</script>`;
const site: Server = createServer((_req, res) => res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(PUBLISHER));
const listen = (s: Server, port: number) => new Promise<void>((r) => s.listen(port, '127.0.0.1', r));

let server: ChildProcess | undefined;
const api = async (method: string, path: string, body?: unknown, auth?: string) => {
  const res = await fetch(API + path, { method, body: body === undefined ? undefined : JSON.stringify(body), headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: `Bearer ${auth}` } : {}) } });
  const text = await res.text();
  let json: any; try { json = JSON.parse(text); } catch { json = undefined; }
  return { status: res.status, json, text };
};

/** CPU % and memory of the egress container, sampled while it records. */
const egressStats = () => {
  try {
    const [cpu, mem] = dockerOut('stats', '--no-stream', '--format', '{{.CPUPerc}}|{{.MemUsage}}', `${PROJECT}-egress-1`).trim().split('|');
    return { cpu: cpu!, mem: mem!.split('/')[0]!.trim() };
  } catch { return undefined; }
};

async function main() {
  log('starting media stack', PROJECT);
  compose('up', '-d', '--no-deps', 'redis', 's3', 'livekit', 'egress');
  const storage = storageClient(s3);
  await until('bucket', async () => { try { await storage.ensureBucket(); return true; } catch { return false; } }, 60_000);
  await until('livekit', () => fetch(`http://127.0.0.1:${LK_PORT}/`).then((r) => r.ok).catch(() => false), 60_000);
  await until('egress health', () => fetch('http://127.0.0.1:7983/').then(() => true).catch(() => false), 120_000);
  log('media stack up');

  const sql = connect();
  const { apiKey: key, tenantId } = await createTenant(sql, 'Replay E2E BV', 'live');
  await sql`update tenants set billing_email = 'host@replay-e2e.example' where id = ${tenantId}`;
  await listen(stub, STUB_PORT);
  await listen(site, SITE_PORT);
  const apiEnv: NodeJS.ProcessEnv = {
    ...env, HOST: '127.0.0.1', PORT: String(PORT), WC_PUBLIC_URL: API, LIVEKIT_URL: `ws://127.0.0.1:${LK_PORT}`,
    RESEND_API_KEY: 're_local_stub', RESEND_API_URL: `http://127.0.0.1:${STUB_PORT}`, MAIL_FROM: 'Webinarclose <noreply@example.com>',
    WC_S3_ENDPOINT: s3.endpoint, WC_S3_BUCKET: s3.bucket, WC_S3_KEY: s3.accessKey, WC_S3_SECRET: s3.secret, WC_S3_REGION: s3.region,
    
  };
  delete apiEnv.DATABASE_URL;
  delete apiEnv.STRIPE_SECRET_KEY;
  if (!/^http:\/\/127\.0\.0\.1:/.test(apiEnv.RESEND_API_URL!)) throw new Error('mail must go to the local stub');
  const out = createWriteStream(`${OUT}server.log`);
  server = spawn('node_modules/.bin/tsx', ['--env-file=.env', 'src/server.ts'], { env: apiEnv, stdio: ['ignore', 'pipe', 'pipe'], cwd: ROOT });
  server.stdout!.pipe(out); server.stderr!.pipe(out);
  await until('API health', () => fetch(`${API}/health`).then((r) => r.ok).catch(() => false), 30_000);

  // ---------- 1. live webinar, recorded by egress ----------
  const W = (await api('POST', '/v1/webinars', {
    title: 'Replay E2E: Close more deals', starts_at: new Date(Date.now() + 60_000).toISOString(), duration_min: 2, max_viewers: 50,
    page: { replay: { enabled: true, deadline_at: new Date(Date.now() + 7 * 86_400_000).toISOString() }, ctas: [{ key: 'book', label: 'Book a call', url: '/demo/cover.jpg' }] },
  }, key)).json;
  const regs: Record<string, any> = {};
  for (const [email, extra] of [['came@e2e.example', {}], ['missed@e2e.example', {}], ['unsub@e2e.example', {}], ['quiet@e2e.example', { notify: false }]] as const) {
    regs[email] = (await api('POST', `/v1/webinars/${W.id}/registrations`, { email, name: email.split('@')[0]!.replace(/^./, (x) => x.toUpperCase()), ...extra }, key)).json;
  }
  await fetch(`${API}/u/${(await sql`select unsub_token from registrations where id = ${regs['unsub@e2e.example'].id}`)[0]!.unsub_token}`, { method: 'POST' });

  const { chromium } = await import(PLAYWRIGHT);
  const browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--allow-loopback-in-peer-connection', '--autoplay-policy=no-user-gesture-required'] });
  const mobile = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  const desktop = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  for (const ctx of [mobile, desktop]) await ctx.grantPermissions(['camera', 'microphone']);
  const consoleErrors: string[] = [];
  const watch = (p: any, label: string) => p.on('console', (m: any) => { if (m.type() === 'error') consoleErrors.push(`${label}: ${m.text()}`); });
  const shot = (p: any, name: string) => p.screenshot({ path: `${OUT}${name}.png`, fullPage: true });

  const host = (await api('POST', `/v1/webinars/${W.id}/join`, { role: 'host', name: 'E2E Host' }, key)).json;
  const pp = await desktop.newPage(); watch(pp, 'publisher');
  await pp.goto(`${SITE}/publisher.html`);
  await pp.waitForFunction(() => (window as any).LivekitClient, null, { timeout: 30_000 });
  check('fake host publishes audio + video', (await pp.evaluate(([u, t]: string[]) => (window as any).publish(u, t), [host.livekit_url, host.token])) === 2);
  const rec = await until('egress recording', async () => (await sql`select id, status, egress_id, error from recordings where webinar_id = ${W.id}`)[0]?.egress_id ? (await sql`select id, status, egress_id from recordings where webinar_id = ${W.id}`)[0] : undefined, 30_000);
  check('host publish auto-starts one egress recording', !!rec.egress_id, rec);
  await until('egress active', async () => (await sql`select status from recordings where id = ${rec.id}`)[0]!.status === 'recording', 30_000);

  const viewer = await mobile.newPage(); watch(viewer, 'live-viewer');
  await viewer.goto(`${API}/w/${W.slug}/join?r=${regs['came@e2e.example'].join_token}`);
  const playing = () => viewer.evaluate(() => { const v = document.querySelector('#player video') as HTMLVideoElement | null; return !!v && v.videoWidth > 0 && !v.paused; }).catch(() => false);
  await until('live viewer plays', playing, 45_000);
  check('came@ watches live (mobile)', true);
  const stats: { cpu: string; mem: string }[] = [];
  const recEnd = Date.now() + RECORD_MS;
  while (Date.now() < recEnd) { const s = egressStats(); if (s) stats.push(s); await sleep(5000); }
  log('egress container while recording 1080p30', stats);
  writeFileSync(`${OUT}egress-stats.json`, JSON.stringify(stats, null, 2));
  await viewer.close();

  const ended = await api('POST', `/v1/webinars/${W.id}/end`, undefined, key);
  check('end webinar', ended.status === 200 && ended.json.status === 'ended');
  const afterEgress = await until('egress_ended -> processing', async () => {
    const [r] = await sql`select status, size_bytes, duration_s, error from recordings where id = ${rec.id}`;
    return r!.status !== 'recording' && r!.status !== 'starting' ? r : undefined;
  }, 120_000);
  check('egress_ended webhook moves the recording to processing (MP4 in the bucket)', ['processing', 'ready'].includes(afterEgress.status) && Number(afterEgress.size_bytes) > 0, afterEgress);
  const tReady = Date.now();
  const ready = await until('transcode ready', async () => {
    const [r] = await sql`select * from recordings where id = ${rec.id}`;
    if (r!.status === 'failed') throw new Error(`transcode failed: ${r!.error}`);
    return r!.status === 'ready' ? r : undefined;
  }, 15 * 60_000, 3000);
  log('recording ready', { transcode_s: (Date.now() - tReady) / 1000, duration_s: ready.duration_s, width: ready.width, height: ready.height, renditions: ready.renditions, master_bytes: ready.master_bytes });
  check('egress recording is 1080p and transcoded to 3 renditions', ready.height === 1080 && ready.renditions.length === 3, { h: ready.height, r: ready.renditions.map((x: any) => x.name) });
  check('original deleted after transcode', ready.original_deleted_at !== null && !(await storage.head(ready.original_key)));
  // ffprobe the master straight from the bucket
  const probe = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_streams', storage.presign('GET', ready.master_key)]).toString());
  const vs = probe.streams.find((s: any) => s.codec_type === 'video'), as = probe.streams.find((s: any) => s.codec_type === 'audio');
  check('master: H.264 High yuv420p 1080p + AAC 48 kHz', vs.codec_name === 'h264' && vs.profile === 'High' && vs.pix_fmt === 'yuv420p' && vs.height === 1080 && as?.codec_name === 'aac' && as?.sample_rate === '48000', { v: `${vs.codec_name} ${vs.profile} ${vs.pix_fmt} ${vs.width}x${vs.height}`, a: `${as?.codec_name} ${as?.sample_rate}` });
  const anon = await fetch(`${s3.endpoint}/${s3.bucket}/${ready.master_key}`);
  check('bucket is private (anonymous GET 403)', anon.status === 403, anon.status);

  // ---------- 2. replay mails, segmented ----------
  const replayMails = () => mails.filter((m) => /^(The recording|Missed it)/.test(m.subject));
  await until('replay mails', () => replayMails().length >= 2, 60_000);
  await sleep(20_000); // one more worker tick: nothing else may go out
  const rm = replayMails();
  log('replay mails', rm.map((m) => `${m.to} | ${m.subject}`));
  check('came@ (attended) got "The recording" once', rm.filter((m) => m.to === 'came@e2e.example').map((m) => m.subject).join() === 'The recording: Replay E2E: Close more deals');
  check('missed@ (no-show) got "Missed it?" once', rm.filter((m) => m.to === 'missed@e2e.example').map((m) => m.subject).join() === 'Missed it? Watch the replay: Replay E2E: Close more deals');
  check('unsubscribed and notify:false got no replay mail', !rm.some((m) => ['unsub@e2e.example', 'quiet@e2e.example'].includes(m.to)));
  const again = await api('POST', `/v1/webinars/${W.id}/replay/send`, { segment: 'all' }, key);
  check('manual re-send is idempotent (0 queued)', again.status === 200 && again.json.queued === 0, again.json);

  // ---------- 3. replay page on a phone ----------
  const missedLink = rm.find((m) => m.to === 'missed@e2e.example')!.text.match(/https?:\/\/\S+\/replay\?r=[0-9a-f-]{36}/)![0];
  const rp = await mobile.newPage(); watch(rp, 'replay-mobile');
  const rres = await rp.goto(missedLink);
  check('replay page from the mail loads', rres.status() === 200);
  await rp.waitForSelector('#replay video');
  await rp.evaluate(() => { const v = document.querySelector('#replay video') as HTMLVideoElement; v.muted = true; return v.play(); });
  const t1 = await until('replay plays', () => rp.evaluate(() => { const v = document.querySelector('#replay video') as HTMLVideoElement; return v.currentTime > 2 ? v.currentTime : 0; }), 30_000, 500);
  check('mobile replay: video currentTime advances', t1 > 2, t1);
  const mode = await rp.evaluate(() => ({ hls: !!(window as any).Hls, src: (document.querySelector('#replay video') as HTMLVideoElement).currentSrc.slice(0, 5), quality: [...document.querySelectorAll('#wc-quality option')].map((o) => o.textContent), qualityHidden: (document.getElementById('wc-quality-l') as HTMLElement).hidden, playsinline: (document.querySelector('#replay video') as HTMLVideoElement).hasAttribute('playsinline') }));
  check('hls.js plays (MSE blob:) with quality menu Auto/1080p/720p/480p, playsinline', mode.hls && mode.src === 'blob:' && JSON.stringify(mode.quality) === '["Auto","1080p","720p","480p"]' && !mode.qualityHidden && mode.playsinline, mode);
  check('replay mobile: no horizontal scroll', !(await rp.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)));
  await rp.selectOption('#wc-speed', '2');
  check('speed 2x', (await rp.evaluate(() => (document.querySelector('#replay video') as HTMLVideoElement).playbackRate)) === 2);
  await rp.selectOption('#wc-quality', { label: '480p' });
  await sleep(4000);
  check('manual quality 480p', (await rp.evaluate(() => (window as any).document.querySelector('#replay video').videoHeight)) === 480, await rp.evaluate(() => (document.querySelector('#replay video') as HTMLVideoElement).videoHeight));
  await shot(rp, 'replay-1-mobile-playing');
  const dur = Number(ready.duration_s);
  await until('played to the end', () => rp.evaluate(() => (document.querySelector('#replay video') as HTMLVideoElement).ended), (dur / 2 + 30) * 1000, 1000);
  await sleep(4000); // last progress beacon
  await rp.click('text=Book a call');
  await rp.waitForURL(`${API}/demo/cover.jpg`, { timeout: 10_000 });
  check('replay CTA goes through /c/', true);
  await rp.close();
  const tl = (await api('GET', `/v1/registrations/${regs['missed@e2e.example'].id}/timeline`, undefined, key)).json;
  const types = tl.events.map((e: any) => (e.type === 'replay_watched' ? `replay_watched_${e.data.pct}` : e.type));
  check('timeline missed@: registered -> replay_view -> watched 25/50/75/100 -> cta_click', JSON.stringify(types) === JSON.stringify(['registered', 'replay_view', 'replay_watched_25', 'replay_watched_50', 'replay_watched_75', 'replay_watched_100', 'cta_click']), types);

  // ---------- 4. old webinar upload -> on-demand, gated ----------
  const clip = `${OUT}old-webinar.mp4`;
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=25', '-f', 'lavfi', '-i', 'sine=frequency=220:sample_rate=44100',
    '-t', '20', '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', clip]);
  const OD = (await api('POST', '/v1/webinars', { title: 'Replay E2E: old webinar', max_viewers: 100, on_demand: true, page: { language: 'nl', ctas: [{ key: 'demo', label: 'Plan een demo', url: '/demo/cover.jpg' }] } }, key)).json;
  check('on-demand webinar created as ended', OD.status === 'ended' && OD.kind === 'on_demand');
  const up = await api('POST', `/v1/webinars/${OD.id}/recordings/upload`, { content_type: 'video/mp4', size_bytes: statSync(clip).size, filename: 'old-webinar.mp4' }, key);
  const put = await fetch(up.json.upload.url, { method: 'PUT', headers: { 'Content-Type': 'video/mp4' }, body: readFileSync(clip) });
  check('presigned PUT of the old MP4', put.status === 200, put.status);
  const comp = await api('POST', `/v1/webinars/${OD.id}/recordings/${up.json.recording_id}/complete`, undefined, key);
  check('complete -> processing', comp.status === 202 && comp.json.status === 'processing', comp.json);
  await until('upload transcoded', async () => (await sql`select status from recordings where id = ${up.json.recording_id}`)[0]!.status === 'ready', 10 * 60_000, 2000);
  check('on-demand duration taken from the recording', (await sql`select duration_min from webinars where id = ${OD.id}`)[0]!.duration_min === 1);
  const gp = await mobile.newPage(); watch(gp, 'gated');
  const gate = await gp.goto(`${API}/w/${OD.slug}/replay`);
  check('gated replay without token -> registration page', gp.url() === `${API}/w/${OD.slug}` && gate.status() === 200 && (await gp.textContent('h2'))?.includes('Bekijk de opname'));
  await shot(gp, 'replay-2-gated-registration-mobile');
  await gp.fill('#wc-name', 'Lead Lotte');
  await gp.fill('#wc-email', 'lead@e2e.example');
  await gp.click('button[type=submit]');
  await gp.waitForURL(/\/replay\?r=[0-9a-f-]{36}$/, { timeout: 15_000 });
  await gp.evaluate(() => { const v = document.querySelector('#replay video') as HTMLVideoElement; v.muted = true; return v.play(); });
  const t2 = await until('on-demand replay plays', () => gp.evaluate(() => { const v = document.querySelector('#replay video') as HTMLVideoElement; return v.currentTime > 2 ? v.currentTime : 0; }), 30_000, 500);
  check('registered lead watches the old webinar on mobile', t2 > 2, t2);
  await shot(gp, 'replay-3-on-demand-playing-mobile');
  await until('access mail', () => mails.some((m) => m.to === 'lead@e2e.example'), 60_000);
  check('lead got the replay access mail (NL)', mails.find((m) => m.to === 'lead@e2e.example')!.subject === 'Je link om terug te kijken: Replay E2E: old webinar');
  await sleep(4000);
  await gp.close();
  const dp = await desktop.newPage(); watch(dp, 'replay-desktop');
  await dp.goto(mails.find((m) => m.to === 'lead@e2e.example')!.text.match(/https?:\/\/\S+\/replay\?r=[0-9a-f-]{36}/)![0]);
  await dp.waitForSelector('#replay video');
  await sleep(2000);
  await shot(dp, 'replay-4-desktop');
  await dp.close();

  // ---------- 5. funnel ----------
  const fw = (await api('GET', `/v1/webinars/${W.id}/funnel`, undefined, key)).json;
  const fo = (await api('GET', `/v1/webinars/${OD.id}/funnel`, undefined, key)).json;
  const rs = (f: any) => Object.fromEntries(f.replay_steps.map((s: any) => [s.step, s.count]));
  log('funnel live webinar', fw.steps, fw.replay_steps);
  log('funnel on-demand', fo.steps, fo.replay_steps);
  check('live funnel: joined 1, replay_view 1, watched_100 1, replay CTA 1', fw.steps[2].count === 1 && rs(fw).replay_view === 1 && rs(fw).replay_watched_100 === 1 && rs(fw).replay_cta_click === 1, rs(fw));
  check('on-demand funnel: page_view >= 1, registered 1, replay_view 1', fo.steps[0].count >= 1 && fo.steps[1].count === 1 && rs(fo).replay_view === 1, { steps: fo.steps.map((s: any) => s.count), replay: rs(fo) });
  writeFileSync(`${OUT}funnel.json`, JSON.stringify({ live: fw, on_demand: fo }, null, 2));
  log('browser console errors', consoleErrors);
  check('no browser console errors on replay pages', !consoleErrors.some((e) => /^replay|^gated/.test(e)), consoleErrors);
  writeFileSync(`${OUT}mails.json`, JSON.stringify(mails, null, 2));
  await browser.close();
  await sql.end();
}

let failed = false;
try {
  await main();
} catch (e) {
  failed = true;
  log('ERROR', String((e as Error).stack ?? e));
} finally {
  server?.kill('SIGTERM');
  stub.close(); site.close();
  try { writeFileSync(`${OUT}egress.log`, dockerOut('logs', '--tail', '2000', `${PROJECT}-egress-1`)); } catch { /* not started */ }
  if (process.env.E2E_KEEP_STACK !== '1') { try { compose('down', '-v'); log('media stack removed'); } catch (e) { log('compose down failed', String(e)); } }
  const bad = checks.filter((c) => !c.ok);
  log(`SUMMARY ${checks.length - bad.length}/${checks.length} checks passed${failed ? ', run aborted' : ''}; artifacts in ${OUT}`);
  writeFileSync(`${OUT}checks.json`, JSON.stringify(checks, null, 2));
  process.exit(failed || bad.length ? 1 : 0);
}
