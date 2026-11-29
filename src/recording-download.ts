import type { Hono } from 'hono';
import type { Sql } from './db.js';
import { err, type Env } from './http.js';
import { UUID, type Config } from './app.js';
import type { Storage } from './storage.js';

export const DOWNLOAD_URL_TTL = 300; // seconds; every click asks for a fresh link

/** "{slug}-{YYYY-MM-DD}.mp4", ASCII only so the quoted Content-Disposition filename needs no escaping. */
export const downloadFilename = (slug: string, startsAt: Date) =>
  `${slug.replace(/[^a-z0-9-]/gi, '').slice(0, 64) || 'webinar'}-${startsAt.toISOString().slice(0, 10)}.mp4`;

/**
 * GET /v1/webinars/:id/recordings/:rid/download: a short-lived presigned GET of the recording's MP4 master that the
 * browser saves as a file (signed response-content-disposition attachment). Every plan; as a GET it passes the billing
 * gate, so a canceled tenant can still take its videos out. Unknown id, other tenant and other webinar answer the same 404.
 */
export function registerRecordingDownload(app: Hono<Env>, sql: Sql, _cfg: Config, deps: { storage?: Storage; now?: () => Date }) {
  const now = deps.now ?? (() => new Date());
  app.get('/v1/webinars/:id/recordings/:rid/download', async (c) => {
    c.header('Cache-Control', 'no-store');
    const id = c.req.param('id'), rid = c.req.param('rid');
    const [r] = UUID.test(id) && UUID.test(rid) ? await sql<{
      status: string; master_key: string | null; master_bytes: string | null; slug: string; starts_at: Date; expired: boolean;
    }[]>`
      select r.status, r.master_key, r.master_bytes, w.slug, w.starts_at, coalesce(r.expires_at <= ${now()}, false) as expired
      from recordings r join webinars w on w.id = r.webinar_id and w.tenant_id = r.tenant_id
      where r.id = ${rid} and r.webinar_id = ${id} and r.tenant_id = ${c.var.tenantId} and w.tenant_id = ${c.var.tenantId}` : [];
    if (!r) return err(c, 404, 'not_found', 'Recording not found');
    if (r.expired) return err(c, 410, 'recording_expired', 'This recording has expired and is no longer available');
    if (r.status !== 'ready' || !r.master_key) return err(c, 409, 'not_ready', 'This recording is not ready yet; try again when its status is ready');
    if (!deps.storage) return err(c, 503, 'storage_not_configured', 'Recording storage is not configured on this server (WC_S3_*)');
    const filename = downloadFilename(r.slug, r.starts_at);
    // Signatures use the real clock (never deps.now): storage refuses a request dated in the future.
    const url = deps.storage.presign('GET', r.master_key, {
      expiresIn: DOWNLOAD_URL_TTL, publicUrl: true,
      query: { 'response-content-disposition': `attachment; filename="${filename}"`, 'response-content-type': 'video/mp4' },
    });
    return c.json({
      url, expires_at: new Date(Date.now() + DOWNLOAD_URL_TTL * 1000), filename, content_type: 'video/mp4',
      size_bytes: r.master_bytes === null ? null : Number(r.master_bytes),
    });
  });
}
