// Runs INSIDE the private network namespace of scripts/turn-tls/run.sh (LiveKit + Caddy-l4 there, loopback only).
// 1. TLS to 443 with another SNI reaches the normal Caddy site.  2. TLS to 443 with the TURN SNI reaches LiveKit TURN
// (a STUN binding over TLS gets an answer).  3. A viewer forced to relay (iceTransportPolicy 'relay') plays the host's
// video, and the selected candidate is a relay over TLS.  Exit 0 = all passed.
import { createServer } from 'node:http';
import { readFileSync, writeFileSync } from 'node:fs';
import { connect as tlsConnect } from 'node:tls';
import { randomBytes } from 'node:crypto';
import { AccessToken } from 'livekit-server-sdk';

const KEY = 'turnkey', SECRET = 'turnsecret_turnsecret_turnsecret_00';
const LK = 'ws://10.99.0.1:7880';
const PLAYWRIGHT = process.env.PLAYWRIGHT_CORE ?? '/usr/local/lib/t3-deploy/node_modules/playwright-core/index.mjs';
const CHROME = process.env.CHROME ?? '/usr/bin/google-chrome';
const OUT = process.env.OUT ?? '.';
const results: { name: string; ok: boolean; detail?: unknown }[] = [];
const check = (name: string, ok: boolean, detail?: unknown) => { results.push({ name, ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`, detail === undefined ? '' : JSON.stringify(detail)); };

const tlsTalk = (servername: string, payload: Buffer) => new Promise<Buffer>((resolve, reject) => {
  const s = tlsConnect({ host: '10.99.0.1', port: 443, servername, rejectUnauthorized: false }, () => s.write(payload));
  const chunks: Buffer[] = [];
  s.on('data', (d) => { chunks.push(d); if (Buffer.concat(chunks).length >= 20) { s.end(); } });
  s.on('end', () => resolve(Buffer.concat(chunks)));
  s.on('error', reject);
  setTimeout(() => { s.destroy(); resolve(Buffer.concat(chunks)); }, 3000);
});

async function main() {
  // 1 + 2: SNI routing on 443
  const web = (await tlsTalk('web.test', Buffer.from('GET / HTTP/1.1\r\nHost: web.test\r\nConnection: close\r\n\r\n'))).toString();
  check('443 with SNI web.test -> normal HTTPS site', /^HTTP\/1\.1 200/.test(web) && web.includes('web ok'), web.split('\r\n')[0]);
  const tid = randomBytes(12);
  const stun = await tlsTalk('turn.wc.test', Buffer.concat([Buffer.from([0, 1, 0, 0, 0x21, 0x12, 0xa4, 0x42]), tid]));
  check('443 with SNI turn.wc.test (TURN name) -> LiveKit TURN answers a STUN binding over TLS',
    stun.length >= 20 && stun.readUInt16BE(0) === 0x0101 && stun.subarray(8, 20).equals(tid), stun.subarray(0, 4).toString('hex'));

  // 3: relay-only viewer through 443
  const token = async (identity: string, publish: boolean) => {
    const at = new AccessToken(KEY, SECRET, { identity, ttl: '10m' });
    at.addGrant({ roomJoin: true, room: 'turn-tls', canPublish: publish, canSubscribe: true });
    return at.toJwt();
  };
  const lkjs = readFileSync(new URL('../../public/assets/vendor/livekit-client-2.25.0.umd.js', import.meta.url));
  const PAGE = `<!doctype html><meta charset="utf-8"><script>
    window.pcs = []; const P = window.RTCPeerConnection;
    window.iceLog = []; window.RTCPeerConnection = function (...a) { const pc = new P(...a); window.pcs.push({ pc, config: a[0] });
      pc.addEventListener('icecandidate', (e) => window.iceLog.push(e.candidate ? e.candidate.candidate : 'end'));
      pc.addEventListener('icecandidateerror', (e) => window.iceLog.push('ERR ' + e.url + ' ' + e.errorCode + ' ' + e.errorText));
      return pc; };
    window.RTCPeerConnection.prototype = P.prototype;
  </script><script src="/lk.js"></script><video autoplay muted playsinline></video>`;
  const site = createServer((req, res) => req.url === '/lk.js'
    ? res.writeHead(200, { 'Content-Type': 'text/javascript' }).end(lkjs)
    : res.writeHead(200, { 'Content-Type': 'text/html' }).end(PAGE));
  await new Promise<void>((r) => site.listen(3170, '127.0.0.1', r));
  const { chromium } = await import(PLAYWRIGHT);
  const browser = await chromium.launch({ executablePath: CHROME, headless: true,
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--allow-loopback-in-peer-connection', '--autoplay-policy=no-user-gesture-required',
      ...(process.env.CHROME_SPKI ? [`--ignore-certificate-errors-spki-list=${process.env.CHROME_SPKI}`] : [])] });
  try {
    const host = await (await browser.newContext()).newPage();
    await host.goto('http://127.0.0.1:3170/');
    await host.evaluate(async ([url, t]: string[]) => {
      const L = (window as any).LivekitClient;
      const room = new L.Room();
      await room.connect(url, t);
      const tracks = await L.createLocalTracks({ audio: false, video: { resolution: L.VideoPresets.h360.resolution } });
      for (const tr of tracks) await room.localParticipant.publishTrack(tr);
    }, [LK, await token('host:1', true)]);

    const viewer = await (await browser.newContext()).newPage();
    viewer.on('console', (m: any) => { if (/error|ICE |turn/.test(m.text())) console.log('[viewer]', m.text().slice(0, 4000)); });
    await viewer.goto('http://127.0.0.1:3170/');
    const played = await viewer.evaluate(async ([url, t]: string[]) => {
      setTimeout(() => console.log('ICE ' + JSON.stringify({ log: (window as any).iceLog, cfg: (window as any).pcs.map((p: any) => p.config) })), 12000);
      const L = (window as any).LivekitClient;
      const room = new L.Room({ adaptiveStream: false });
      const video = document.querySelector('video')!;
      room.on(L.RoomEvent.TrackSubscribed, (track: any) => track.attach(video));
      await room.connect(url, t, { rtcConfig: { iceTransportPolicy: 'relay' } });
      const t0 = performance.now();
      while (performance.now() - t0 < 30000) {
        if (video.videoWidth > 0 && video.currentTime > 2) return { width: video.videoWidth, time: video.currentTime };
        await new Promise((r) => setTimeout(r, 250));
      }
      return { width: video.videoWidth, time: video.currentTime, timeout: true };
    }, [LK, await token('viewer:1', false)]);
    check('relay-only viewer plays the host video', !('timeout' in played) && played.width > 0, played);

    const pair: any[] = await viewer.evaluate(async () => {
      const out: any[] = [];
      for (const { pc, config } of (window as any).pcs) {
        const stats: any[] = [...(await pc.getStats()).values()];
        const sel = stats.find((s) => s.type === 'candidate-pair' && s.nominated && s.state === 'succeeded');
        const local = sel && stats.find((s) => s.id === sel.localCandidateId);
        out.push({ policy: config?.iceTransportPolicy, iceServers: config?.iceServers?.map((s: any) => s.urls), local: local && { type: local.candidateType, relayProtocol: local.relayProtocol, url: local.url }, bytesReceived: sel?.bytesReceived });
      }
      return out;
    });
    const used = pair.filter((p) => p.local);
    check('viewer media goes over a TURN relay via TLS (turns:...:443)', used.length > 0 && used.every((p) => p.policy === 'relay' && p.local.type === 'relay' && p.local.relayProtocol === 'tls'), pair);
    await viewer.screenshot({ path: `${OUT}/turn-tls-viewer.png` });
  } finally {
    await browser.close();
    site.close();
  }
  writeFileSync(`${OUT}/turn-tls-results.json`, JSON.stringify(results, null, 1));
  const failed = results.filter((r) => !r.ok).length;
  console.log(`${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(2); });
