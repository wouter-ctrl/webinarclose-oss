// In-memory S3 for tests: no Docker, no network. Pass `fetch` to storageClient (and use it for the presigned
// URLs a browser would load). Every request must carry a valid SigV4 query signature, made the same way
// src/storage.ts presign() makes it: an unsigned, expired, re-typed or re-sized request answers 403, like R2 or MinIO.
import { presign, type StorageConfig } from '../../src/storage.js';

type Obj = { body: Buffer; contentType: string };
const xml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
const parseStamp = (s: string) => new Date(`${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}T${s.slice(9, 11)}:${s.slice(11, 13)}:${s.slice(13, 15)}Z`);
const SIGNING = new Set(['X-Amz-Algorithm', 'X-Amz-Credential', 'X-Amz-Date', 'X-Amz-Expires', 'X-Amz-SignedHeaders', 'X-Amz-Signature']);

export const fakeS3Config = (): StorageConfig => ({
  endpoint: 'http://127.0.0.1:59000', bucket: 'wc-test', accessKey: 'test-access', secret: 'test-secret', region: 'auto',
});

export function fakeS3(cfg: StorageConfig) {
  const objects = new Map<string, Obj>();
  const origin = new URL(cfg.endpoint).origin;
  const fetchImpl = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    const method = (init.method ?? 'GET').toUpperCase() as 'GET' | 'PUT' | 'HEAD' | 'DELETE';
    if (url.origin !== origin) throw new Error(`fake S3: unexpected host ${url.origin}`);
    const [, bucket, ...rest] = url.pathname.split('/');
    if (decodeURIComponent(bucket ?? '') !== cfg.bucket) return new Response('<Code>NoSuchBucket</Code>', { status: 404 });
    const key = rest.map(decodeURIComponent).join('/');
    const q = url.searchParams;
    const body = init.body == null ? Buffer.alloc(0) : Buffer.from(await new Response(init.body as BodyInit).arrayBuffer());

    // Verify the presigned query: recompute it from the same inputs and compare.
    const sig = q.get('X-Amz-Signature'), date = q.get('X-Amz-Date'), expires = Number(q.get('X-Amz-Expires'));
    if (!sig || !date) return new Response('<Code>AccessDenied</Code>', { status: 403 });
    const now = parseStamp(date);
    if (Date.now() > now.getTime() + expires * 1000) return new Response('<Code>AccessDenied</Code><Message>Request has expired</Message>', { status: 403 });
    const sent = new Headers(init.headers);
    const headers: Record<string, string> = {};
    for (const h of (q.get('X-Amz-SignedHeaders') ?? '').split(';')) {
      if (!h || h === 'host') continue;
      headers[h] = h === 'content-length' ? String(body.length) : sent.get(h) ?? '';
    }
    const query = Object.fromEntries([...q].filter(([k]) => !SIGNING.has(k)));
    const expected = new URL(presign(cfg, method, key, { now, expiresIn: expires, headers, query: Object.keys(query).length ? query : undefined })).searchParams.get('X-Amz-Signature');
    if (expected !== sig) return new Response('<Code>SignatureDoesNotMatch</Code>', { status: 403 });

    if (!key) {
      if (method === 'PUT') return new Response(null, { status: 200 }); // create bucket
      if (method === 'GET' && q.get('list-type') === '2') {
        const prefix = q.get('prefix') ?? '';
        const keys = [...objects.keys()].filter((k) => k.startsWith(prefix)).sort();
        return new Response(`<?xml version="1.0"?><ListBucketResult><IsTruncated>false</IsTruncated>${keys.map((k) => `<Contents><Key>${xml(k)}</Key></Contents>`).join('')}</ListBucketResult>`, { status: 200 });
      }
      return new Response('<Code>NotImplemented</Code>', { status: 501 });
    }
    const o = objects.get(key);
    switch (method) {
      case 'PUT':
        objects.set(key, { body, contentType: sent.get('content-type') ?? 'application/octet-stream' });
        return new Response(null, { status: 200 });
      case 'HEAD':
        return o ? new Response(null, { status: 200, headers: { 'content-length': String(o.body.length), 'content-type': o.contentType } }) : new Response(null, { status: 404 });
      case 'GET':
        return o ? new Response(new Uint8Array(o.body), { status: 200, headers: { 'content-type': o.contentType } }) : new Response('<Code>NoSuchKey</Code>', { status: 404 });
      case 'DELETE':
        objects.delete(key);
        return new Response(null, { status: 204 });
    }
    return new Response('<Code>MethodNotAllowed</Code>', { status: 405 });
  };
  return { fetch: fetchImpl as typeof fetch, objects };
}
