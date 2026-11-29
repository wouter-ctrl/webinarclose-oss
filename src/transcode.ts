import { spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { Sql } from './db.js';
import type { Storage } from './storage.js';

/**
 * One normalising transcode per recording (egress MP4 or any uploaded file):
 * - MP4 master: H.264 High, CRF 23 capped at 3 Mbit/s, max 1080p (never upscaled), yuv420p, AAC 128k, faststart.
 * - HLS ladder (fMP4 segments, 6 s, keyframes every 2 s aligned across renditions): 1080p / 720p / 480p,
 *   capped CRF so static slides come out far below the cap.
 * - Poster JPG.
 * One decode feeds every encode (split filter), so the source is read once.
 */
export interface Probe { duration: number; width: number; height: number; fps: number; hasAudio: boolean; hasVideo: boolean }
export interface Rendition { name: string; height: number; maxrate: number } // kbit/s
export const LADDER: Rendition[] = [
  { name: '1080p', height: 1080, maxrate: 2500 },
  { name: '720p', height: 720, maxrate: 1400 },
  { name: '480p', height: 480, maxrate: 700 },
];
export const MASTER = { maxHeight: 1080, crf: 23, maxrate: 3000 };
export const SEGMENT_S = 6, GOP_S = 2, MAX_FPS = 30;

export interface TranscodeOptions {
  // Measured (docs/replays.md): slow/medium cost 10 to 35 % more CPU than medium/veryfast for the same size and VMAF.
  preset?: string; // master; WC_TRANSCODE_PRESET, default medium
  ladderPreset?: string; // HLS renditions; WC_TRANSCODE_LADDER_PRESET, default veryfast
  nice?: number; // 10: live egress and the API keep priority
  threads?: number; // 0 = ffmpeg decides
}

const even = (n: number) => Math.max(2, Math.round(n / 2) * 2);

/** Renditions that fit the source: never upscale, at least one. */
export function ladderFor(p: Pick<Probe, 'height'>): Rendition[] {
  const fit = LADDER.filter((r) => r.height <= p.height);
  return fit.length ? fit : [{ name: `${even(p.height)}p`, height: even(p.height), maxrate: 700 }];
}

/**
 * Input hardening for tenant files: the demuxer comes from the file extension we chose (never sniffed from the bytes,
 * which could pick HLS or concat), and only the file protocol is allowed, so a crafted file cannot open other files or URLs.
 */
const DEMUXERS: Record<string, string> = { mp4: 'mov', mov: 'mov', webm: 'matroska' };
export const inputArgs = (file: string) => ['-protocol_whitelist', 'file', '-f', DEMUXERS[file.split('.').pop()?.toLowerCase() ?? ''] ?? 'mov', '-i', file];

/** ffmpeg arguments for master + ladder in one run (pure, unit tested). */
export function ffmpegArgs(input: string, out: string, p: Probe, o: TranscodeOptions = {}): string[] {
  const fps = Math.min(MAX_FPS, p.fps > 0 ? p.fps : 30);
  const gop = Math.max(1, Math.round(fps * GOP_S));
  const masterH = even(Math.min(MASTER.maxHeight, p.height));
  const rungs = ladderFor(p);
  const outs = ['m', ...rungs.map((_, i) => `v${i}`)];
  const fpsFilter = p.fps > MAX_FPS + 0.01 ? `fps=${MAX_FPS},` : '';
  const filter = [`[0:v:0]${fpsFilter}split=${outs.length}${outs.map((x) => `[${x}]`).join('')}`,
    `[m]scale=-2:${masterH}:flags=lanczos,format=yuv420p[mo]`,
    ...rungs.map((r, i) => `[v${i}]scale=-2:${even(r.height)}:flags=lanczos,format=yuv420p[o${i}]`)].join(';');
  const x264 = (preset: string) => ['-c:v', 'libx264', '-profile:v', 'high', '-preset', preset, '-crf', String(MASTER.crf),
    '-g', String(gop), '-keyint_min', String(gop), '-sc_threshold', '0'];
  const aac = ['-c:a', 'aac', '-b:a', '128k', '-ar', '48000', '-ac', '2'];
  const a = p.hasAudio;
  return [
    '-hide_banner', '-nostdin', '-y', '-loglevel', 'error', '-stats_period', '5', '-progress', 'pipe:1',
    ...(o.threads ? ['-threads', String(o.threads)] : []),
    ...inputArgs(input), '-filter_complex', filter,
    // master
    '-map', '[mo]', ...(a ? ['-map', '0:a:0'] : []), ...x264(o.preset ?? 'medium'),
    '-maxrate', `${MASTER.maxrate}k`, '-bufsize', `${MASTER.maxrate * 2}k`, ...(a ? aac : []), '-movflags', '+faststart', join(out, 'master.mp4'),
    // HLS ladder
    ...rungs.flatMap((_, i) => ['-map', `[o${i}]`, ...(a ? ['-map', '0:a:0'] : [])]), ...x264(o.ladderPreset ?? 'veryfast'),
    ...rungs.flatMap((r, i) => [`-maxrate:v:${i}`, `${r.maxrate}k`, `-bufsize:v:${i}`, `${r.maxrate * 2}k`]), ...(a ? aac : []),
    '-f', 'hls', '-hls_time', String(SEGMENT_S), '-hls_playlist_type', 'vod', '-hls_segment_type', 'fmp4', '-hls_flags', 'independent_segments',
    '-hls_fmp4_init_filename', 'init.mp4', '-hls_segment_filename', join(out, 'hls', '%v', 'seg_%04d.m4s'),
    '-master_pl_name', 'master.m3u8', '-var_stream_map', rungs.map((r, i) => `v:${i}${a ? `,a:${i}` : ''},name:${r.name}`).join(' '),
    join(out, 'hls', '%v', 'index.m3u8'),
  ];
}

const run = (cmd: string, args: string[], o: { nice?: number; onStdout?: (s: string) => void } = {}) => new Promise<string>((resolve, reject) => {
  const [bin, argv] = o.nice ? ['nice', ['-n', String(o.nice), cmd, ...args]] : [cmd, args];
  // Minimal environment: ffmpeg parses tenant uploads, so it never sees WC_S3_SECRET, the database URL or any other secret.
  const p = spawn(bin, argv, { stdio: ['ignore', 'pipe', 'pipe'], env: { PATH: process.env.PATH ?? '/usr/bin:/bin' } });
  let out = '', errOut = '';
  p.stdout.on('data', (d) => { out += d; o.onStdout?.(String(d)); if (out.length > 1e6) out = out.slice(-5e5); });
  p.stderr.on('data', (d) => { errOut = (errOut + d).slice(-4000); });
  p.on('error', reject);
  p.on('close', (code) => (code === 0 ? resolve(out) : reject(new Error(`${cmd} exited ${code}: ${errOut.trim().split('\n').slice(-3).join(' | ')}`))));
});

export async function probe(file: string): Promise<Probe> {
  const j = JSON.parse(await run('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', ...inputArgs(file)])) as {
    format?: { duration?: string }; streams?: { codec_type: string; width?: number; height?: number; avg_frame_rate?: string; r_frame_rate?: string; duration?: string }[];
  };
  const v = j.streams?.find((s) => s.codec_type === 'video');
  const rate = (r?: string) => { const [n, d] = (r ?? '0/1').split('/').map(Number); return d ? n! / d : 0; };
  const fps = rate(v?.avg_frame_rate) || rate(v?.r_frame_rate);
  return {
    duration: Number(j.format?.duration ?? v?.duration ?? 0), width: v?.width ?? 0, height: v?.height ?? 0,
    fps: fps > 0 && fps < 240 ? fps : 30, hasAudio: !!j.streams?.some((s) => s.codec_type === 'audio'), hasVideo: !!v,
  };
}

export interface TranscodeResult { probe: Probe; renditions: { name: string; height: number; bandwidth: number; bytes: number }[]; masterBytes: number; seconds: number }

/** Transcodes input into out/{master.mp4, poster.jpg, hls/...}. */
export async function transcodeFile(input: string, out: string, o: TranscodeOptions = {}): Promise<TranscodeResult> {
  const t0 = Date.now();
  const p = await probe(input);
  if (!p.hasVideo || !(p.duration > 0) || !p.height) throw new Error('no playable video stream in this file');
  for (const r of ladderFor(p)) await mkdir(join(out, 'hls', r.name), { recursive: true });
  await run('ffmpeg', ffmpegArgs(input, out, p, o), { nice: o.nice ?? 10 });
  await run('ffmpeg', ['-hide_banner', '-nostdin', '-y', '-loglevel', 'error', '-ss', String(Math.min(10, p.duration / 3)), ...inputArgs(join(out, 'master.mp4')),
    '-frames:v', '1', '-vf', 'scale=-2:min(720\\,ih)', '-q:v', '3', join(out, 'poster.jpg')], { nice: o.nice ?? 10 });
  const master = await readFile(join(out, 'hls', 'master.m3u8'), 'utf8');
  const renditions = await Promise.all(ladderFor(p).map(async (r) => {
    const bw = new RegExp(`BANDWIDTH=(\\d+)[^\\n]*\\n${r.name}/index\\.m3u8`).exec(master)?.[1];
    return { name: r.name, height: r.height, bandwidth: Number(bw ?? r.maxrate * 1000), bytes: await dirBytes(join(out, 'hls', r.name)) };
  }));
  return { probe: p, renditions, masterBytes: (await stat(join(out, 'master.mp4'))).size, seconds: (Date.now() - t0) / 1000 };
}
const dirBytes = async (d: string) => (await Promise.all((await readdir(d)).map(async (f) => (await stat(join(d, f))).size))).reduce((a, b) => a + b, 0);
const walk = async (d: string): Promise<string[]> => (await Promise.all((await readdir(d, { withFileTypes: true }))
  .map((e) => (e.isDirectory() ? walk(join(d, e.name)) : [join(d, e.name)])))).flat();

export const TYPES: Record<string, string> = { m3u8: 'application/vnd.apple.mpegurl', m4s: 'video/iso.segment', mp4: 'video/mp4', jpg: 'image/jpeg' };

async function uploadDir(storage: Storage, dir: string, prefix: string, concurrency = 8) {
  const files = await walk(dir);
  let i = 0;
  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (i < files.length) {
      const f = files[i++]!;
      await storage.putFile(`${prefix}${relative(dir, f).split('\\').join('/')}`, f, TYPES[f.split('.').pop()!] ?? 'application/octet-stream');
    }
  }));
  return files.length;
}

// ---------- queue ----------

/** Object key prefixes: everything of a tenant lives under tenantPrefix, of a webinar under webinarPrefix (GDPR deletes use these). */
export const tenantPrefix = (tenantId: string) => `t/${tenantId}/`;
export const webinarPrefix = (tenantId: string, webinarId: string) => `${tenantPrefix(tenantId)}w/${webinarId}/`;
export const recordingPrefix = (r: { tenant_id: string; webinar_id: string; id: string }) => `${webinarPrefix(r.tenant_id, r.webinar_id)}r/${r.id}/`;
const LEASE_MS = 30 * 60_000; // extended every minute while ffmpeg runs
export const TRANSCODE_MAX_ATTEMPTS = 3;
type Rec = { id: string; tenant_id: string; webinar_id: string; original_key: string; attempts: number };

export interface TranscoderOptions extends TranscodeOptions {
  storage: Storage; keepOriginals?: boolean; workDir?: string; now?: () => Date;
  onReady?: (recordingId: string) => Promise<void>; // queue replay mails
}

/** Claims one due recording and processes it. Returns its id, or undefined when nothing was due. */
export async function transcodeNext(sql: Sql, o: TranscoderOptions): Promise<string | undefined> {
  const now = (o.now ?? (() => new Date()))();
  const [rec] = await sql<Rec[]>`
    update recordings set attempts = attempts + 1, next_attempt_at = ${new Date(now.getTime() + LEASE_MS)}
    where id = (select id from recordings where status = 'processing' and next_attempt_at <= ${now}
                and tenant_id not in (select id from tenants where deletion_requested_at is not null) -- no new files for an account being erased
                order by next_attempt_at limit 1 for update skip locked)
    returning id, tenant_id, webinar_id, original_key, attempts`;
  if (!rec) return undefined;
  const lease = setInterval(() => {
    sql`update recordings set next_attempt_at = ${new Date(Date.now() + LEASE_MS)} where id = ${rec.id} and status = 'processing'`.catch(() => {});
  }, 60_000);
  const dir = await mkdtemp(join(o.workDir ?? tmpdir(), 'wc-transcode-'));
  try {
    const ext = rec.original_key.split('.').pop() ?? 'bin';
    const input = join(dir, `original.${ext}`);
    await pipeline(await o.storage.getStream(rec.original_key), createWriteStream(input));
    const out = join(dir, 'out');
    const r = await transcodeFile(input, out, o);
    const prefix = recordingPrefix(rec);
    await uploadDir(o.storage, join(out, 'hls'), `${prefix}hls/`);
    await o.storage.putFile(`${prefix}poster.jpg`, join(out, 'poster.jpg'), 'image/jpeg');
    await o.storage.putFile(`${prefix}master.mp4`, join(out, 'master.mp4'), 'video/mp4');
    const done = await sql`update recordings set status = 'ready', ready_at = ${new Date()}, error = null, next_attempt_at = null,
      duration_s = ${r.probe.duration}, width = ${r.probe.width}, height = ${r.probe.height},
      master_key = ${`${prefix}master.mp4`}, master_bytes = ${r.masterBytes}, hls_prefix = ${`${prefix}hls/`}, poster_key = ${`${prefix}poster.jpg`},
      renditions = ${sql.json(r.renditions as never)} where id = ${rec.id} and status = 'processing'`;
    if (!done.count) {
      // Deleted (or claimed by the purge) while ffmpeg ran: the files just uploaded have no row, so remove them.
      await o.storage.deletePrefix(prefix);
      console.log(`recording ${rec.id} was deleted during its transcode; its files are removed`);
      return rec.id;
    }
    console.log(`recording ${rec.id} ready: ${r.probe.duration.toFixed(0)} s of video in ${r.seconds.toFixed(0)} s, master ${(r.masterBytes / 1e6).toFixed(1)} MB`);
    if (!o.keepOriginals && rec.original_key !== `${prefix}master.mp4`) {
      await o.storage.delete(rec.original_key);
      await sql`update recordings set original_deleted_at = now() where id = ${rec.id}`;
    }
    await o.onReady?.(rec.id).catch((e) => console.error(`replay mails for ${rec.id} not queued`, e));
  } catch (e) {
    const dead = rec.attempts >= TRANSCODE_MAX_ATTEMPTS || /no playable video/.test(String(e));
    console.error(`transcode ${rec.id} attempt ${rec.attempts} failed`, (e as Error).message);
    await sql`update recordings set status = ${dead ? 'failed' : 'processing'}, error = ${String((e as Error).message).slice(0, 500)},
      next_attempt_at = ${dead ? null : new Date(Date.now() + 5 * 60_000 * rec.attempts)} where id = ${rec.id} and status = 'processing'`;
  } finally {
    clearInterval(lease);
    await rm(dir, { recursive: true, force: true });
  }
  return rec.id;
}

/** Worker loop in the API process: one job at a time, nice'd ffmpeg. */
export function startTranscoder(sql: Sql, o: TranscoderOptions, everyMs = 10_000): () => void {
  let busy = false;
  const timer = setInterval(async () => {
    if (busy) return;
    busy = true;
    try { while (await transcodeNext(sql, o)); } catch (e) { console.error('transcode tick failed', e); } finally { busy = false; }
  }, everyMs);
  timer.unref();
  return () => clearInterval(timer);
}
