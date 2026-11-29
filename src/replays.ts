import type { Context, Hono } from 'hono';
import { z } from 'zod';
import type { TransactionSql } from 'postgres';
import {
  AudioCodec, EgressStatus, EncodedFileOutput, EncodedFileType, EncodingOptions, S3Upload, VideoCodec, type EgressClient, type EgressInfo,
} from 'livekit-server-sdk';
import type { Sql } from './db.js';
import { err, parseBody, type Env } from './http.js';
import { isUniqueViolation, roomName, UUID, type Config } from './app.js';
import { billingOk, recordingExpiresAt, type Plan } from './plans.js';
import { replaySettings, replayUntil, type WebinarRow } from './page.js';
import { queueReplayMails, type ReplaySegment, type SendMail } from './mail.js';
import { renderMail } from './mail-templates.js';
import { recordingPrefix } from './transcode.js';
import type { Storage } from './storage.js';
import { clientIpOf, limiter } from './embed.js';
import { trackReg } from './funnel.js';

type Q = Sql | TransactionSql;

// Pinned hls.js with subresource integrity; the replay page CSP allows exactly this file.
export const HLS_SRC = 'https://cdnjs.cloudflare.com/ajax/libs/hls.js/1.6.15/hls.min.js';
export const HLS_SCRIPT = `<script src="${HLS_SRC}" integrity="sha384-iZBI1/lW9u8FcBjxuQ8nPTsU7TXhZNtzkV8H3gQHSTgz+VYQoKWqGlBHqhO84alJ" crossorigin="anonymous" defer></script>`;

export const UPLOAD_MAX_BYTES = 4 * 1024 ** 3; // 4 GB, under the 5 GB single-PUT limit of S3/R2
export const UPLOAD_TYPES: Record<string, string> = { 'video/mp4': 'mp4', 'video/quicktime': 'mov', 'video/webm': 'webm' };
const UPLOAD_URL_TTL = 3600;
const SEGMENT_URL_TTL = 600; // each HLS segment request gets a fresh one through our redirect
const ACCESS_CACHE_MS = 60_000;
const MP4_MIN_TTL = 60; // seconds: enough to start playback right before the deadline or expiry

/** Room composite at 1080p30, H.264 High + AAC 48 kHz, capped near 3 Mbit/s instead of the 4.5 Mbit/s preset. */
export const recordingEncoding = () => new EncodingOptions({
  width: 1920, height: 1080, framerate: 30, videoCodec: VideoCodec.H264_HIGH, videoBitrate: 3000,
  audioCodec: AudioCodec.AAC, audioBitrate: 128, audioFrequency: 48000, keyFrameInterval: 2,
});

export type Egress = Pick<EgressClient, 'startRoomCompositeEgress' | 'stopEgress'>;

export interface RecordingRow {
  id: string; tenant_id: string; webinar_id: string; source: 'egress' | 'upload'; status: string; egress_id: string | null;
  original_key: string | null; content_type: string | null; size_bytes: string | null; duration_s: string | null;
  master_key: string | null; hls_prefix: string | null; poster_key: string | null; renditions: unknown; error: string | null;
  created_at: Date; ready_at: Date | null; expires_at: Date | null; expiry_warned_at: Date | null; next_attempt_at: Date | null;
}

/** A transcoder holds the lease: it uploads under the recording's prefix, so the files cannot be deleted under it. */
export const isLeased = (r: Pick<RecordingRow, 'status' | 'next_attempt_at'>, now: Date) =>
  r.status === 'processing' && r.next_attempt_at !== null && r.next_attempt_at.getTime() > now.getTime();

/** An expired recording is gone at once, also before the daily purge deleted its files. */
export const isExpired = (r: Pick<RecordingRow, 'expires_at'>, now: Date) => r.expires_at !== null && r.expires_at.getTime() <= now.getTime();

/** The newest ready recording that has not expired. */
export const readyRecording = async (sql: Q, tenantId: string, webinarId: string, now = new Date()) => {
  const [r] = await sql<RecordingRow[]>`select * from recordings where webinar_id = ${webinarId} and tenant_id = ${tenantId} and status = 'ready'
    and (expires_at is null or expires_at > ${now}) order by ready_at desc limit 1`;
  return r;
};

/**
 * When the replay of a webinar without a playable recording stopped being available: the purge tombstone
 * (webinars.replay_expired_at) or the expiry of a ready recording the purge has not deleted yet. undefined = never had one.
 */
export const replayGoneAt = async (sql: Q, w: Pick<WebinarRow, 'id' | 'tenant_id'> & { replay_expired_at?: Date | null }, now: Date): Promise<Date | undefined> => {
  const [r] = await sql<{ at: Date | null }[]>`select max(expires_at) as at from recordings
    where webinar_id = ${w.id} and tenant_id = ${w.tenant_id} and status in ('ready', 'purging') and expires_at <= ${now}`;
  return r?.at ?? w.replay_expired_at ?? undefined;
};

/**
 * Select-list column `replay_gone` for a query over `webinars w`: the same rule as replayGoneAt, as SQL (no ready
 * recording, and a tombstone or an expired one). replayOpen then closes replay registration on such a webinar.
 */
export const replayGoneSql = (sql: Sql, now: Date) => sql`(not exists (select 1 from recordings rg where rg.webinar_id = w.id and rg.tenant_id = w.tenant_id
    and rg.status = 'ready' and (rg.expires_at is null or rg.expires_at > ${now}))
  and (w.replay_expired_at is not null or exists (select 1 from recordings rg where rg.webinar_id = w.id and rg.tenant_id = w.tenant_id
    and rg.status in ('ready', 'purging') and rg.expires_at <= ${now}))) as replay_gone`;

/** Expiry for a recording a tenant makes now: from its plan at recording time (src/plans.ts). */
const expiryFor = async (sql: Q, tenantId: string, at: Date) => {
  const [t] = await sql<{ plan: Plan | null }[]>`select plan from tenants where id = ${tenantId}`;
  return recordingExpiresAt(t?.plan, at);
};

const view = (r: RecordingRow) => ({
  id: r.id, webinar_id: r.webinar_id, source: r.source, status: r.status, size_bytes: r.size_bytes === null ? null : Number(r.size_bytes),
  duration_s: r.duration_s === null ? null : Number(r.duration_s), renditions: r.renditions, error: r.error, created_at: r.created_at, ready_at: r.ready_at,
  expires_at: r.expires_at,
});

// ---------- recording (LiveKit egress) ----------

/** Starts a room composite egress to {prefix}original.mp4. At most one per webinar (unique index). */
export async function startRecording(sql: Sql, egress: Egress, storage: Storage, w: Pick<WebinarRow, 'id' | 'tenant_id'>, now = new Date()) {
  let rec: { id: string; tenant_id: string; webinar_id: string };
  try {
    const expires = await expiryFor(sql, w.tenant_id, now);
    const rows = await sql<{ id: string; tenant_id: string; webinar_id: string }[]>`
      insert into recordings (tenant_id, webinar_id, source, status, created_at, expires_at)
      values (${w.tenant_id}, ${w.id}, 'egress', 'starting', ${now}, ${expires})
      returning id, tenant_id, webinar_id`;
    rec = rows[0]!;
  } catch (e) {
    if (isUniqueViolation(e)) return { already: true as const };
    throw e;
  }
  await sql`update webinars set replay_expired_at = null where id = ${w.id} and tenant_id = ${w.tenant_id} and replay_expired_at is not null`;
  const key = `${recordingPrefix(rec)}original.mp4`;
  const s = storage.cfg;
  try {
    const info = await egress.startRoomCompositeEgress(roomName(w.tenant_id, w.id), new EncodedFileOutput({
      fileType: EncodedFileType.MP4, filepath: key,
      output: { case: 's3', value: new S3Upload({ accessKey: s.egressKey ?? s.accessKey, secret: s.egressSecret ?? s.secret, region: s.region, endpoint: s.endpoint, bucket: s.bucket, forcePathStyle: true }) },
    }), { layout: 'speaker', encodingOptions: recordingEncoding() });
    await sql`update recordings set egress_id = ${info.egressId}, status = 'recording', original_key = ${key}, content_type = 'video/mp4' where id = ${rec.id}`;
    return { id: rec.id, egress_id: info.egressId };
  } catch (e) {
    await sql`update recordings set status = 'failed', error = ${String((e as Error).message).slice(0, 500)} where id = ${rec.id}`;
    console.error(`egress start for webinar ${w.id} failed`, (e as Error).message);
    return { id: rec.id, error: (e as Error).message };
  }
}

export async function stopRecordings(sql: Sql, egress: Egress, tenantId: string, webinarId: string) {
  const live = await sql<{ id: string; egress_id: string }[]>`
    select id, egress_id from recordings where webinar_id = ${webinarId} and tenant_id = ${tenantId} and status = 'recording' and egress_id is not null`;
  for (const r of live) {
    try { await egress.stopEgress(r.egress_id); } catch (e) { console.error(`egress stop ${r.egress_id}`, (e as Error).message); } // already ended: egress_ended webhook settles it
  }
  return live.length;
}

/** egress_started / egress_updated / egress_ended webhook. Returns the recording id when it moved to processing. */
export async function applyEgressInfo(tx: Q, info: EgressInfo, now: Date): Promise<string | undefined> {
  const [rec] = await tx<{ id: string; status: string }[]>`select id, status from recordings where egress_id = ${info.egressId} for update`;
  if (!rec || ['processing', 'ready', 'failed'].includes(rec.status)) return undefined;
  const st = info.status;
  if (st === EgressStatus.EGRESS_STARTING || st === EgressStatus.EGRESS_ACTIVE || st === EgressStatus.EGRESS_ENDING) {
    if (rec.status === 'starting') await tx`update recordings set status = 'recording' where id = ${rec.id}`;
    return undefined;
  }
  const file = info.fileResults[0];
  const done = (st === EgressStatus.EGRESS_COMPLETE || st === EgressStatus.EGRESS_LIMIT_REACHED) && file && file.size > 0n;
  if (!done) {
    await tx`update recordings set status = 'failed', error = ${(info.error || EgressStatus[st] || 'egress ended without a file').slice(0, 500)} where id = ${rec.id}`;
    return undefined;
  }
  await tx`update recordings set status = 'processing', next_attempt_at = ${now}, size_bytes = ${Number(file.size)},
    duration_s = ${Number(file.duration) / 1e9} where id = ${rec.id}`;
  return rec.id;
}

/** Recording is ready: on-demand webinars take its duration; replay mails go out when replays are on. */
export async function onRecordingReady(sql: Sql, recordingId: string, now = new Date()) {
  const [w] = await sql<(WebinarRow & { rec_duration: string })[]>`
    select w.*, r.duration_s as rec_duration from recordings r join webinars w on w.id = r.webinar_id and w.tenant_id = r.tenant_id where r.id = ${recordingId}`;
  if (!w) return { queued: 0 };
  if (w.kind === 'on_demand') {
    await sql`update webinars set duration_min = ${Math.max(1, Math.ceil(Number(w.rec_duration) / 60))} where id = ${w.id} and tenant_id = ${w.tenant_id}`;
  }
  if (!replaySettings(w).enabled) return { queued: 0, reason: 'replay_off' };
  return queueReplayMails(sql, w, 'all', now);
}

// ---------- routes ----------

const uploadBody = z.object({
  content_type: z.enum(Object.keys(UPLOAD_TYPES) as [string, ...string[]]),
  size_bytes: z.number().int().min(1).max(UPLOAD_MAX_BYTES),
  filename: z.string().max(300).optional(),
}).strict();
const sendBody = z.object({ segment: z.enum(['all', 'attended', 'noshow']).default('all'), test_to: z.email().max(320).optional() }).strict();

export interface ReplayDeps { egress?: Egress; storage?: Storage; send?: SendMail; now?: () => Date }

export function registerReplays(app: Hono<Env>, sql: Sql, cfg: Config, deps: ReplayDeps) {
  const now = deps.now ?? (() => new Date());
  const storage = deps.storage;
  const noStorage = (c: Context) => err(c, 503, 'storage_not_configured', 'Recording storage is not configured on this server (WC_S3_*)');
  const owned = async (c: Context<Env>) => {
    const id = c.req.param('id') ?? '';
    if (!UUID.test(id)) return undefined;
    const [w] = await sql<WebinarRow[]>`select * from webinars where id = ${id} and tenant_id = ${c.var.tenantId}`;
    return w;
  };
  const ownedRec = async (c: Context<Env>, w: WebinarRow) => {
    const rid = c.req.param('rid') ?? '';
    if (!UUID.test(rid)) return undefined;
    const [r] = await sql<RecordingRow[]>`select * from recordings where id = ${rid} and webinar_id = ${w.id} and tenant_id = ${c.var.tenantId}`;
    return r;
  };
  const base = (c: Context) => cfg.publicUrl ?? new URL(c.req.url).origin;

  app.get('/v1/webinars/:id/recordings', async (c) => {
    const w = await owned(c);
    if (!w) return err(c, 404, 'not_found', 'Webinar not found');
    const rows = await sql<RecordingRow[]>`select * from recordings where webinar_id = ${w.id} and tenant_id = ${c.var.tenantId} order by created_at desc`;
    return c.json({ data: rows.map(view), replay_url: `${base(c)}/w/${w.slug}/replay` });
  });

  app.post('/v1/webinars/:id/recording/start', async (c) => {
    const w = await owned(c);
    if (!w) return err(c, 404, 'not_found', 'Webinar not found');
    if (!storage || !deps.egress) return noStorage(c);
    if (w.status !== 'live') return err(c, 409, 'not_live', 'Recording starts once the webinar is live');
    const r = await startRecording(sql, deps.egress, storage, w);
    if ('already' in r) return err(c, 409, 'already_recording', 'This webinar is already being recorded');
    if ('error' in r) return err(c, 502, 'egress_failed', `Recording could not start: ${r.error}`);
    return c.json({ recording_id: r.id, status: 'recording' }, 201);
  });

  app.post('/v1/webinars/:id/recording/stop', async (c) => {
    const w = await owned(c);
    if (!w) return err(c, 404, 'not_found', 'Webinar not found');
    if (!deps.egress) return noStorage(c);
    return c.json({ stopped: await stopRecordings(sql, deps.egress, c.var.tenantId, w.id) });
  });

  // Upload an old webinar: presigned PUT straight to the bucket, then /complete registers it.
  app.post('/v1/webinars/:id/recordings/upload', async (c) => {
    const w = await owned(c);
    if (!w) return err(c, 404, 'not_found', 'Webinar not found');
    if (!storage) return noStorage(c);
    const body = await parseBody(c, uploadBody);
    if (!body.ok) return body.res;
    const b = body.data;
    const at = now();
    const expires = await expiryFor(sql, w.tenant_id, at);
    const [rec] = await sql<{ id: string; tenant_id: string; webinar_id: string }[]>`
      insert into recordings (tenant_id, webinar_id, source, status, content_type, size_bytes, created_at, expires_at)
      values (${w.tenant_id}, ${w.id}, 'upload', 'uploading', ${b.content_type}, ${b.size_bytes}, ${at}, ${expires}) returning id, tenant_id, webinar_id`;
    await sql`update webinars set replay_expired_at = null where id = ${w.id} and tenant_id = ${w.tenant_id} and replay_expired_at is not null`;
    const key = `${recordingPrefix(rec!)}original.${UPLOAD_TYPES[b.content_type]}`;
    await sql`update recordings set original_key = ${key} where id = ${rec!.id} and tenant_id = ${w.tenant_id}`;
    // Content-Type and Content-Length are signed: the bucket refuses any other type or size.
    const headers = { 'Content-Type': b.content_type, 'Content-Length': String(b.size_bytes) };
    // Signatures use the real clock (never deps.now): storage refuses a request dated in the future.
    const url = storage.presign('PUT', key, { expiresIn: UPLOAD_URL_TTL, headers, publicUrl: true });
    return c.json({
      recording_id: rec!.id, status: 'uploading',
      upload: { method: 'PUT', url, headers, expires_at: new Date(Date.now() + UPLOAD_URL_TTL * 1000) },
      complete_url: `${base(c)}/v1/webinars/${w.id}/recordings/${rec!.id}/complete`,
    }, 201);
  });

  app.post('/v1/webinars/:id/recordings/:rid/complete', async (c) => {
    const w = await owned(c);
    if (!w) return err(c, 404, 'not_found', 'Webinar not found');
    if (!storage) return noStorage(c);
    const rec = await ownedRec(c, w);
    if (!rec) return err(c, 404, 'not_found', 'Recording not found');
    if (rec.status !== 'uploading') return c.json(view(rec)); // idempotent: a second complete changes nothing
    const head = await storage.head(rec.original_key!);
    if (!head) return err(c, 409, 'upload_missing', 'The file is not in storage yet: PUT it to the upload URL first');
    if (head.size !== Number(rec.size_bytes) || head.size > UPLOAD_MAX_BYTES || head.contentType.split(';')[0] !== rec.content_type) {
      await storage.delete(rec.original_key!);
      await sql`update recordings set status = 'failed', error = 'uploaded file does not match the declared size or type' where id = ${rec.id} and tenant_id = ${c.var.tenantId}`;
      return err(c, 400, 'upload_mismatch', 'The uploaded file does not match the declared size or content type');
    }
    const [u] = await sql<RecordingRow[]>`update recordings set status = 'processing', next_attempt_at = ${now()}
      where id = ${rec.id} and tenant_id = ${c.var.tenantId} and status = 'uploading' returning *`;
    return c.json(view(u ?? rec), 202);
  });

  app.delete('/v1/webinars/:id/recordings/:rid', async (c) => {
    const w = await owned(c);
    if (!w) return err(c, 404, 'not_found', 'Webinar not found');
    const rec = await ownedRec(c, w);
    if (!rec) return err(c, 404, 'not_found', 'Recording not found');
    if (rec.status === 'recording' || rec.status === 'starting') return err(c, 409, 'recording', 'Stop the recording first');
    if (isLeased(rec, now())) return err(c, 409, 'processing', 'The recording is being processed; try again in a few minutes');
    if (storage) await storage.deletePrefix(recordingPrefix(rec));
    await sql`delete from recordings where id = ${rec.id} and tenant_id = ${c.var.tenantId}`;
    access.clear();
    return c.body(null, 204);
  });

  // (Re)send replay mails. Idempotent per registration: who already has a replay mail gets none.
  const tests = limiter(10, 60 * 60_000);
  app.post('/v1/webinars/:id/replay/send', async (c) => {
    const w = await owned(c);
    if (!w) return err(c, 404, 'not_found', 'Webinar not found');
    const body = await parseBody(c, sendBody);
    if (!body.ok) return body.res;
    const ready = await readyRecording(sql, c.var.tenantId, w.id, now());
    if (!ready) return err(c, 409, 'no_recording', 'This webinar has no ready recording yet');
    if (body.data.test_to) {
      if (!deps.send || !cfg.mail) return err(c, 503, 'mail_not_configured', 'Mail is not configured on this server');
      if (tests.over(c.var.tenantId)) return err(c, 429, 'rate_limited', 'At most 10 test mails per hour');
      // Same rule as the outbox: never mail an address that hard bounced or complained about this account.
      const [sup] = await sql`select 1 from mail_suppressions where email = ${body.data.test_to.toLowerCase()} and (tenant_id is null or tenant_id = ${c.var.tenantId}) limit 1`;
      if (sup) return err(c, 409, 'suppressed', 'This address bounced or complained before, so Webinarclose does not mail it');
      tests.hit(c.var.tenantId);
      const kind = w.kind === 'on_demand' ? 'replay_access' : body.data.segment === 'attended' ? 'replay_attended' : 'replay_noshow';
      const [t] = await sql<{ name: string; billing_email: string | null }[]>`select name, billing_email from tenants where id = ${c.var.tenantId}`;
      const link = `${base(c)}/w/${w.slug}/replay`;
      const m = renderMail({ kind, w, name: 'Test', host: t!.name, links: { join: link, ics: link, gcal: link, unsubscribe: link }, until: replayUntil(replaySettings(w).deadline, ready.expires_at) });
      const sent = await deps.send({ to: body.data.test_to, from: cfg.mail.from, replyTo: t!.billing_email ?? undefined, subject: `[Test] ${m.subject}`, html: m.html, text: m.text, idempotencyKey: `test:${w.id}:${Date.now()}` });
      return c.json({ test_sent: true, kind, provider_id: sent.id });
    }
    const r = await queueReplayMails(sql, w, body.data.segment as ReplaySegment, now());
    if (r.reason) return err(c, 409, r.reason, r.reason === 'emails_disabled' ? 'This webinar has emails_enabled false'
      : r.reason === 'not_ended' ? 'The webinar has not ended yet' : 'Replays are off (page.replay.enabled) or past page.replay.deadline_at');
    return c.json({ queued: r.queued, segment: body.data.segment });
  });

  // ---------- media (public, capability = recording id + registration token) ----------

  type Access = { rec: RecordingRow; w: WebinarRow; reg?: { id: string; tenant_id: string; webinar_id: string; utm: Record<string, string>; ref: string | null } };
  // shortcut: per-process cache of access checks (each HLS segment request would otherwise hit the DB); a
  // revoked replay keeps playing for up to a minute. Fine for one API process.
  const access = new Map<string, { at: number; a: Access | string }>();
  const check = async (rid: string, token: string | undefined): Promise<Access | string> => {
    const k = `${rid}|${token ?? ''}`, hit = access.get(k);
    let a: Access | string;
    if (hit && Date.now() - hit.at < ACCESS_CACHE_MS) a = hit.a;
    else {
      a = await resolve(rid, token);
      if (access.size > 20_000) access.clear();
      access.set(k, { at: Date.now(), a });
    }
    if (typeof a === 'string') return a;
    // Never cached: the replay deadline and the recording expiry are checked on every request.
    const deadline = replaySettings(a.w).deadline;
    return (deadline && deadline <= now()) || isExpired(a.rec, now()) ? 'expired' : a;
  };
  const resolve = async (rid: string, token: string | undefined): Promise<Access | string> => {
    if (!UUID.test(rid)) return 'not_found';
    const [rec] = await sql<RecordingRow[]>`select * from recordings where id = ${rid} and status = 'ready'`;
    if (!rec) return 'not_found';
    // Same gates as the public pages (embed.ts): a tenant marked for deletion is gone, one without billing answers 410.
    const [w] = await sql<(WebinarRow & { billing_status: string; past_due_since: Date | null })[]>`
      select w.*, t.billing_status, t.past_due_since from webinars w join tenants t on t.id = w.tenant_id
      where w.id = ${rec.webinar_id} and w.tenant_id = ${rec.tenant_id} and t.deletion_requested_at is null`;
    const r = w && replaySettings(w);
    if (!w || !r!.enabled) return 'not_found';
    if (!billingOk(w, now())) return 'unavailable';
    if (!token) return r!.gated ? 'token_required' : { rec, w };
    const [reg] = UUID.test(token) ? await sql<NonNullable<Access['reg']>[]>`
      select id, tenant_id, webinar_id, utm, ref from registrations where join_token = ${token} and webinar_id = ${w.id} and tenant_id = ${w.tenant_id}` : [];
    return reg ? { rec, w, reg } : 'not_found';
  };
  const denied = (c: Context, why: string) => (why === 'expired' ? c.text('Replay expired', 410) : why === 'unavailable' ? c.text('Replay unavailable', 410) : why === 'token_required' ? c.text('Registration required', 403) : c.text('Not found', 404));
  const tokenOf = (c: Context) => c.req.query('r') || undefined;
  const media = async (c: Context, key: (a: Access) => string | null, ttl: (a: Access) => number) => {
    if (!storage) return c.text('Not found', 404);
    const a = await check(c.req.param('rid') ?? '', tokenOf(c));
    if (typeof a === 'string') return denied(c, a);
    const k = key(a);
    if (!k) return c.text('Not found', 404);
    c.header('Cache-Control', 'no-store'); // a cached redirect would outlive a delete, the deadline or the expiry
    c.header('Referrer-Policy', 'no-referrer');
    return c.redirect(storage.presign('GET', k, { expiresIn: ttl(a), publicUrl: true }), 302);
  };
  // Playlists are tiny and immutable: cache them, append the token to every URI so each segment goes through media().
  const playlists = new Map<string, string>();
  const playlist = async (c: Context, rel: string) => {
    if (!storage) return c.text('Not found', 404);
    const token = tokenOf(c);
    const a = await check(c.req.param('rid') ?? '', token);
    if (typeof a === 'string') return denied(c, a);
    const key = `${a.rec.hls_prefix}${rel}`;
    let text = playlists.get(key);
    if (text === undefined) {
      text = await storage.getText(key).catch(() => '');
      if (!text) return c.text('Not found', 404);
      if (playlists.size > 5_000) playlists.clear();
      playlists.set(key, text);
    }
    const q = token ? `?r=${encodeURIComponent(token)}` : '';
    const out = text.split('\n').map((l) => (l && !l.startsWith('#') ? `${l.trim()}${q}` : l.replace(/URI="([^"]+)"/, (_m, u: string) => `URI="${u}${q}"`))).join('\n');
    c.header('Content-Type', 'application/vnd.apple.mpegurl');
    c.header('Cache-Control', 'private, max-age=60');
    c.header('Referrer-Policy', 'no-referrer');
    return c.body(out);
  };
  const SEG = /^(?:seg_\d{4,6}\.m4s|init(?:_\d+)?\.mp4)$/;
  const NAME = /^\d{3,4}p$/;
  app.get('/replay/:rid/hls/master.m3u8', (c) => playlist(c, 'master.m3u8'));
  app.get('/replay/:rid/hls/:name/index.m3u8', async (c) => {
    const name = c.req.param('name');
    if (!NAME.test(name)) return c.text('Not found', 404);
    return playlist(c, `${name}/index.m3u8`);
  });
  app.get('/replay/:rid/hls/:name/:file', async (c) => {
    const { name, file } = c.req.param();
    if (!NAME.test(name) || !SEG.test(file)) return c.text('Not found', 404);
    return media(c, (a) => `${a.rec.hls_prefix}${name}/${file}`, () => SEGMENT_URL_TTL);
  });
  // MP4 fallback: one URL for the whole playback, so it lives as long as the video plus an hour, but never past the
  // replay deadline or the recording expiry (at least MP4_MIN_TTL); the player asks again on an error.
  app.get('/replay/:rid/video.mp4', (c) => media(c, (a) => a.rec.master_key, (a) => {
    const end = replayUntil(replaySettings(a.w).deadline, a.rec.expires_at);
    const full = Math.ceil(Number(a.rec.duration_s ?? 0)) + 3600;
    return end ? Math.max(MP4_MIN_TTL, Math.min(full, Math.ceil((end.getTime() - now().getTime()) / 1000))) : full;
  }));
  app.get('/replay/:rid/poster.jpg', (c) => media(c, (a) => a.rec.poster_key, () => 3600));

  // Beacons from replay.js: play -> replay_view, progress -> replay_watched (25/50/75/100 % actually played).
  const beacons = limiter(60, 10 * 60_000);
  const clientIp = (c: Context) => clientIpOf(c, cfg.trustProxy);
  const beaconBody = z.object({ r: z.string().max(64).optional(), event: z.enum(['play', 'progress']), pct: z.union([z.literal(25), z.literal(50), z.literal(75), z.literal(100)]).optional() }).strict();
  app.post('/replay/:rid/beacon', async (c) => {
    const b = beaconBody.safeParse(await c.req.json().catch(() => undefined));
    if (!b.success) return c.body(null, 400);
    const k = `${clientIp(c)}|${c.req.param('rid')}`;
    if (beacons.over(k)) return c.body(null, 429);
    beacons.hit(k);
    const a = await check(c.req.param('rid'), b.data.r || undefined);
    if (typeof a === 'string') return c.body(null, 404);
    if (b.data.event === 'play') {
      if (a.reg) await trackReg(sql, a.reg, 'replay_view', { recording_id: a.rec.id });
      else await sql`insert into funnel_events (tenant_id, webinar_id, type, data) values (${a.w.tenant_id}, ${a.w.id}, 'replay_view', ${sql.json({ recording_id: a.rec.id } as never)})`;
    } else if (b.data.pct && a.reg) {
      await sql`insert into funnel_events (tenant_id, webinar_id, registration_id, type, data)
        values (${a.reg.tenant_id}, ${a.reg.webinar_id}, ${a.reg.id}, 'replay_watched',
                ${sql.json({ pct: b.data.pct, recording_id: a.rec.id, utm_source: a.reg.utm?.source ?? null, ref: a.reg.ref ?? null } as never)})
        on conflict do nothing`;
    }
    return c.body(null, 204);
  });
}
