import { createHash, createHmac } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { Readable } from 'node:stream';

/**
 * S3-compatible object storage (Cloudflare R2, Hetzner Object Storage, MinIO, AWS) through presigned URLs only.
 * A small SigV4 query signer instead of @aws-sdk/client-s3 + s3-request-presigner (about 3 MB of deps for
 * the six calls used here). The bucket stays private: browsers only ever get short-lived presigned URLs.
 */
export interface StorageConfig {
  endpoint: string; // https://<account>.r2.cloudflarestorage.com, https://fsn1.your-objectstorage.com, http://127.0.0.1:9000
  bucket: string;
  accessKey: string;
  secret: string;
  region: string; // 'auto' on R2, 'fsn1' / 'nbg1' / 'hel1' on Hetzner, 'us-east-1' on MinIO
  publicBase?: string; // optional other origin for browser URLs (a signature-checking proxy, see .env.example); signing still uses endpoint
  // Optional key for LiveKit egress uploads (scope it to PutObject on t/*); without it egress gets accessKey/secret.
  egressKey?: string;
  egressSecret?: string;
}

export function storageFromEnv(env = process.env): StorageConfig | undefined {
  if (!env.WC_S3_ENDPOINT) return undefined;
  const need = (k: string) => { const v = env[k]; if (!v) throw new Error(`${k} is not set (WC_S3_ENDPOINT is)`); return v; };
  return {
    endpoint: env.WC_S3_ENDPOINT.replace(/\/$/, ''), bucket: need('WC_S3_BUCKET'), accessKey: need('WC_S3_KEY'), secret: need('WC_S3_SECRET'),
    region: env.WC_S3_REGION || 'auto', publicBase: env.WC_S3_PUBLIC_BASE?.replace(/\/$/, '') || undefined,
    ...(env.WC_S3_EGRESS_KEY || env.WC_S3_EGRESS_SECRET ? { egressKey: need('WC_S3_EGRESS_KEY'), egressSecret: need('WC_S3_EGRESS_SECRET') } : {}),
  };
}

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
const hmac = (k: Buffer | string, s: string) => createHmac('sha256', k).update(s).digest();
// RFC 3986: everything but unreserved is escaped; '/' stays in paths.
const enc = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
const encPath = (key: string) => key.split('/').map(enc).join('/');
const stamp = (d: Date) => d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');

export interface PresignOptions {
  expiresIn?: number; // seconds, max 7 days (SigV4)
  headers?: Record<string, string>; // signed headers the client must send exactly (Content-Type, Content-Length)
  query?: Record<string, string>; // e.g. response-content-disposition
  now?: Date;
  publicUrl?: boolean; // use publicBase as the origin (browser playback through a custom domain)
}

/** Path-style URL (bucket in the path): works on R2, Hetzner, MinIO and AWS alike. */
export function presign(cfg: StorageConfig, method: 'GET' | 'PUT' | 'HEAD' | 'DELETE', key: string, o: PresignOptions = {}): string {
  const now = o.now ?? new Date();
  const amzDate = stamp(now), day = amzDate.slice(0, 8);
  const u = new URL(cfg.endpoint);
  const path = `${u.pathname.replace(/\/$/, '')}/${enc(cfg.bucket)}${key ? `/${encPath(key)}` : ''}`;
  const headers = Object.fromEntries(Object.entries({ host: u.host, ...o.headers }).map(([k, v]) => [k.toLowerCase(), String(v).trim()]));
  const signedHeaders = Object.keys(headers).sort().join(';');
  const scope = `${day}/${cfg.region}/s3/aws4_request`;
  const q: Record<string, string> = {
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256', 'X-Amz-Credential': `${cfg.accessKey}/${scope}`, 'X-Amz-Date': amzDate,
    'X-Amz-Expires': String(Math.min(o.expiresIn ?? 300, 604_800)), 'X-Amz-SignedHeaders': signedHeaders, ...o.query,
  };
  const qs = Object.keys(q).sort().map((k) => `${enc(k)}=${enc(q[k]!)}`).join('&');
  const canonical = [method, path, qs, ...Object.keys(headers).sort().map((k) => `${k}:${headers[k]}`), '', signedHeaders, 'UNSIGNED-PAYLOAD'].join('\n');
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256(canonical)].join('\n');
  const kSign = ['aws4_request', 's3', cfg.region, day].reduceRight<Buffer | string>((k, part) => hmac(k, part), `AWS4${cfg.secret}`);
  const sig = createHmac('sha256', kSign).update(toSign).digest('hex');
  const origin = o.publicUrl && cfg.publicBase ? cfg.publicBase : `${u.protocol}//${u.host}`;
  return `${origin}${path}?${qs}&X-Amz-Signature=${sig}`;
}

/** Origin browsers load media from (for the CSP). */
export const mediaOrigin = (cfg: StorageConfig) => new URL(cfg.publicBase ?? cfg.endpoint).origin;

export class StorageError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

const check = async (res: Response, what: string) => {
  if (res.ok) return res;
  const body = await res.text().catch(() => '');
  throw new StorageError(res.status, `${what}: ${res.status} ${body.match(/<Code>([^<]+)<\/Code>/)?.[1] ?? body.slice(0, 200)}`);
};

/** Server-side calls (the API process). fetch is injectable so unit tests never reach the network. */
export const storageClient = (cfg: StorageConfig, fetchImpl: typeof fetch = fetch) => ({
  cfg,
  presign: (method: 'GET' | 'PUT' | 'HEAD' | 'DELETE', key: string, o?: PresignOptions) => presign(cfg, method, key, o),
  /** Size and type, or undefined when the object does not exist. */
  async head(key: string): Promise<{ size: number; contentType: string } | undefined> {
    const res = await fetchImpl(presign(cfg, 'HEAD', key), { method: 'HEAD' });
    if (res.status === 404) return undefined;
    await check(res, `HEAD ${key}`);
    return { size: Number(res.headers.get('content-length') ?? 0), contentType: res.headers.get('content-type') ?? '' };
  },
  async getText(key: string): Promise<string> {
    return (await check(await fetchImpl(presign(cfg, 'GET', key)), `GET ${key}`)).text();
  },
  async getStream(key: string): Promise<Readable> {
    const res = await check(await fetchImpl(presign(cfg, 'GET', key)), `GET ${key}`);
    return Readable.fromWeb(res.body as never);
  },
  async put(key: string, body: string | Buffer, contentType: string): Promise<void> {
    const headers = { 'content-type': contentType };
    await check(await fetchImpl(presign(cfg, 'PUT', key, { headers }), { method: 'PUT', headers, body: body as BodyInit }), `PUT ${key}`);
  },
  /** Streams a local file up (single PUT, up to 5 GB). */
  async putFile(key: string, file: string, contentType: string): Promise<void> {
    const { size } = await stat(file);
    const headers = { 'content-type': contentType, 'content-length': String(size) };
    await check(await fetchImpl(presign(cfg, 'PUT', key, { headers, expiresIn: 3600 }), {
      method: 'PUT', headers, body: Readable.toWeb(createReadStream(file)) as never, duplex: 'half',
    } as RequestInit), `PUT ${key}`);
  },
  async delete(key: string): Promise<void> {
    const res = await fetchImpl(presign(cfg, 'DELETE', key), { method: 'DELETE' });
    if (res.status !== 404) await check(res, `DELETE ${key}`);
  },
  /** Keys under a prefix (ListObjectsV2, all pages). Server side only: the bucket has no public listing. */
  async list(prefix: string): Promise<string[]> {
    const keys: string[] = [];
    let token: string | undefined;
    do {
      const query: Record<string, string> = { 'list-type': '2', prefix, ...(token ? { 'continuation-token': token } : {}) };
      const xml = await (await check(await fetchImpl(presign(cfg, 'GET', '', { query })), `LIST ${prefix}`)).text();
      for (const m of xml.matchAll(/<Key>([^<]+)<\/Key>/g)) keys.push(m[1]!.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'"));
      token = /<IsTruncated>true<\/IsTruncated>/.test(xml) ? xml.match(/<NextContinuationToken>([^<]+)<\/NextContinuationToken>/)?.[1] : undefined;
    } while (token);
    return keys;
  },
  async deletePrefix(prefix: string): Promise<number> {
    const keys = await this.list(prefix);
    for (const k of keys) await this.delete(k);
    return keys.length;
  },
  /** Dev and test only: creates the bucket when missing. */
  async ensureBucket(): Promise<void> {
    const res = await fetchImpl(presign(cfg, 'PUT', ''), { method: 'PUT' });
    if (!res.ok && res.status !== 409) await check(res, `create bucket ${cfg.bucket}`);
  },
});
export type Storage = ReturnType<typeof storageClient>;
