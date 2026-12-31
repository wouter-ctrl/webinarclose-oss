// External uptime check for a Webinarclose server. Runs on ANOTHER machine (deploy/wc-uptime.timer, every minute):
//   node_modules/.bin/tsx scripts/uptime-check.ts         (env: deploy/wc-uptime.env.example)
// Checks api /health, /health/deep (DB, LiveKit, outbox, recordings, disk, host video of live webinars), the LiveKit URL
// and a STUN binding on udp 3478. A check alerts after WC_UPTIME_FAIL_AFTER (2) failures in a row and again when it
// recovers; a new "down" alert at most once per 15 minutes per check. Alerts: mail via Resend to WC_ALERT_EMAIL
// and/or a POST to WC_ALERT_WEBHOOK (ntfy: plain text; Slack incoming webhook: {text}). State: WC_UPTIME_STATE.
import { createSocket } from 'node:dgram';
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export const THROTTLE_MS = 15 * 60_000;
export interface CheckState { fails: number; down: boolean; alerted: boolean; lastAlertAt?: number; since?: number; detail?: string }
export interface Result { name: string; ok: boolean; detail: string; failAfter?: number }
export type Alert = { name: string; kind: 'down' | 'recovered'; detail: string; since?: number };

/** Pure: new state per check plus the alerts to send. Checks missing from this run count as recovered. */
export function step(prev: Record<string, CheckState>, results: Result[], now: number, failAfterDefault = 2) {
  const next: Record<string, CheckState> = {};
  const alerts: Alert[] = [];
  const seen = new Set(results.map((r) => r.name));
  const all: Result[] = [...results, ...Object.keys(prev).filter((n) => !seen.has(n)).map((name) => ({ name, ok: true, detail: 'no longer checked' }))];
  for (const r of all) {
    const s: CheckState = { ...(prev[r.name] ?? { fails: 0, down: false, alerted: false }) };
    if (r.ok) {
      if (s.down && s.alerted) { alerts.push({ name: r.name, kind: 'recovered', detail: r.detail, since: s.since }); s.lastAlertAt = now; }
      Object.assign(s, { fails: 0, down: false, alerted: false, since: undefined, detail: undefined });
    } else {
      s.fails++;
      s.detail = r.detail;
      if (!s.down && s.fails >= (r.failAfter ?? failAfterDefault)) { s.down = true; s.since = now; }
      if (s.down && !s.alerted && (s.lastAlertAt === undefined || now - s.lastAlertAt >= THROTTLE_MS)) {
        alerts.push({ name: r.name, kind: 'down', detail: r.detail, since: s.since });
        s.alerted = true;
        s.lastAlertAt = now;
      }
    }
    if (seen.has(r.name) || s.down || (s.lastAlertAt ?? -Infinity) > now - THROTTLE_MS) next[r.name] = s; // keep the throttle of a vanished check
  }
  return { state: next, alerts };
}

// ---------- probes ----------

const timeoutMs = 10_000;
async function http(name: string, url: string, headers: Record<string, string> = {}): Promise<Result & { json?: any }> {
  const t = Date.now();
  try {
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs), redirect: 'manual' });
    const text = await res.text();
    let json: any; try { json = JSON.parse(text); } catch { /* not json */ }
    return { name, ok: res.status === 200, detail: `HTTP ${res.status} in ${Date.now() - t} ms`, json };
  } catch (e) {
    return { name, ok: false, detail: `${(e as Error).name === 'TimeoutError' ? `timeout after ${timeoutMs} ms` : (e as Error).message}` };
  }
}

/** RFC 5389 binding request; ok when a binding success with our transaction id comes back. */
export function stun(name: string, host: string, port: number, ms = 3000): Promise<Result> {
  return new Promise((resolve) => {
    const sock = createSocket(host.includes(':') ? 'udp6' : 'udp4');
    const tid = randomBytes(12);
    const req = Buffer.concat([Buffer.from([0x00, 0x01, 0x00, 0x00, 0x21, 0x12, 0xa4, 0x42]), tid]);
    const t = Date.now();
    const done = (ok: boolean, detail: string) => { clearTimeout(timer); sock.close(); resolve({ name, ok, detail }); };
    const timer = setTimeout(() => done(false, `no STUN reply in ${ms} ms`), ms);
    sock.on('message', (m) => {
      if (m.length >= 20 && m.readUInt16BE(0) === 0x0101 && m.subarray(8, 20).equals(tid)) done(true, `STUN reply in ${Date.now() - t} ms`);
    });
    sock.on('error', (e) => done(false, e.message));
    sock.send(req, port, host);
  });
}

export interface Env { [k: string]: string | undefined }

export async function probes(env: Env): Promise<Result[]> {
  const need = (k: string) => env[k] || (() => { throw new Error(`${k} is not set (see deploy/wc-uptime.env.example)`); })();
  const api = need('WC_UPTIME_API').replace(/\/$/, '');
  const lk = need('WC_UPTIME_LK');
  const [stunHost, stunPort] = need('WC_UPTIME_STUN').split(/:(?=\d+$)/);
  const out: Result[] = await Promise.all([http('api', `${api}/health`), http('livekit', lk), stun('turn_udp', stunHost!, Number(stunPort))]);
  if (env.WC_HEALTH_TOKEN) {
    const deep = await http('deep', `${api}/health/deep`, { Authorization: `Bearer ${env.WC_HEALTH_TOKEN}` });
    const body = deep.json;
    if (!body?.checks) out.push(deep);
    else {
      // One check per part, so "LiveKit down" and "mail failing" alert and recover on their own.
      for (const [k, v] of Object.entries(body.checks as Record<string, { ok: boolean; error?: string }>)) {
        const { ok, error, ...rest } = v;
        // Failed mails and recordings stay failed: alert at once (no second run needed) and recover when the 24 h window passes.
        out.push({ name: `deep.${k}`, ok, detail: error ?? JSON.stringify(rest), failAfter: k === 'outbox' || k === 'recordings' ? 1 : undefined });
      }
      for (const w of (body.live ?? []) as { id: string; title: string; ok: boolean; host_track_missing_s: number | null; paused_at: string | null }[]) {
        // host_track_missing_s is already > 60 s when this fails: alert on the first run.
        out.push({ name: `host_video:${w.id}`, ok: w.ok, failAfter: 1,
          // Id only: titles are tenant data and the alert may go to a shared webhook topic.
          detail: `webinar ${w.id} is live but no host video for ${w.host_track_missing_s ?? '?'} s${w.paused_at ? ' (host left the room)' : ''}` });
      }
    }
  }
  return out;
}

// ---------- notify ----------

export async function notify(alerts: Alert[], env: Env, fetchImpl: typeof fetch = fetch): Promise<string[]> {
  if (!alerts.length) return [];
  const down = alerts.filter((a) => a.kind === 'down');
  const subject = down.length
    ? `[webinarclose] DOWN: ${down.map((a) => a.name).join(', ')}`
    : `[webinarclose] recovered: ${alerts.map((a) => a.name).join(', ')}`;
  const lines = alerts.map((a) => `${a.kind === 'down' ? 'DOWN' : 'OK again'}  ${a.name}: ${a.detail}${a.since ? ` (since ${new Date(a.since).toISOString()})` : ''}`);
  const text = `${lines.join('\n')}\n\nChecked from ${env.WC_UPTIME_FROM_HOST ?? 'the uptime checker'} at ${new Date().toISOString()}.`;
  const sent: string[] = [];
  const errors: string[] = [];
  if (env.WC_ALERT_EMAIL && env.RESEND_API_KEY) {
    const res = await fetchImpl(`${(env.RESEND_API_URL ?? 'https://api.resend.com').replace(/\/$/, '')}/emails`, {
      method: 'POST', signal: AbortSignal.timeout(timeoutMs),
      headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: env.MAIL_FROM, to: env.WC_ALERT_EMAIL.split(','), subject, text }),
    }).catch((e) => ({ ok: false, status: 0, text: async () => String(e) }) as Response);
    if (res.ok) sent.push('email'); else errors.push(`email: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
  }
  if (env.WC_ALERT_WEBHOOK) {
    const slack = /hooks\.slack\.com/.test(env.WC_ALERT_WEBHOOK);
    const res = await fetchImpl(env.WC_ALERT_WEBHOOK, {
      method: 'POST', signal: AbortSignal.timeout(timeoutMs),
      headers: slack ? { 'Content-Type': 'application/json' } : { Title: subject, Priority: down.length ? 'high' : 'default', 'Content-Type': 'text/plain' },
      body: slack ? JSON.stringify({ text: `${subject}\n${text}` }) : text,
    }).catch((e) => ({ ok: false, status: 0, text: async () => String(e) }) as Response);
    if (res.ok) sent.push('webhook'); else errors.push(`webhook: HTTP ${res.status}`);
  }
  if (!sent.length) throw new Error(`no alert delivered (${errors.join('; ') || 'set WC_ALERT_EMAIL + RESEND_API_KEY or WC_ALERT_WEBHOOK'})`);
  if (errors.length) console.error('alert partly failed:', errors.join('; '));
  return sent;
}

// ---------- run once ----------

export async function runOnce(env: Env = process.env, now = Date.now()) {
  const file = env.WC_UPTIME_STATE ?? '/var/lib/wc-uptime/state.json';
  let prev: Record<string, CheckState> = {};
  try { prev = JSON.parse(readFileSync(file, 'utf8')); } catch { /* first run */ }
  const results = await probes(env);
  const { state, alerts } = step(prev, results, now, Number(env.WC_UPTIME_FAIL_AFTER) || 2);
  let delivered: string[] = [];
  try {
    delivered = await notify(alerts, env);
  } catch (e) {
    // Not delivered: undo, so the next run sends it again (a recovery keeps the old "down, alerted" state until then).
    for (const a of alerts) {
      if (a.kind === 'recovered') state[a.name] = prev[a.name]!;
      else state[a.name] = { ...state[a.name]!, alerted: false, lastAlertAt: prev[a.name]?.lastAlertAt };
    }
    console.error(String((e as Error).message));
  }
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(`${file}.tmp`, JSON.stringify(state, null, 1));
  renameSync(`${file}.tmp`, file);
  for (const r of results) console.log(`${r.ok ? 'ok  ' : 'FAIL'} ${r.name}: ${r.detail}`);
  for (const a of alerts) console.log(`alert ${a.kind} ${a.name} -> ${delivered.join('+') || 'NOT DELIVERED'}`);
  return { results, alerts, delivered, state };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  // Failing checks are this script's normal job (it alerts), so only a crash of the script itself exits non-zero.
  runOnce().catch((e) => { console.error(e); process.exitCode = 2; });
}
