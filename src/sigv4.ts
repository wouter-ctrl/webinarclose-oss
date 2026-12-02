import { createHash, createHmac } from 'node:crypto';

/**
 * AWS Signature Version 4 for one request (header auth), so the platform agent can call Amazon Bedrock with plain fetch
 * and no AWS SDK. Signs host, x-amz-date, x-amz-security-token (when given) and every header passed in.
 * Canonical URI: each path segment is encoded once more (all AWS services except S3), so a model id like
 * eu.anthropic.claude-sonnet-5-5:0, sent as ...%3A0, is signed as ...%253A0.
 */
export interface SigV4Input {
  method: string; url: URL; body: string; region: string; service: string;
  accessKeyId: string; secretAccessKey: string; sessionToken?: string; now: Date; headers?: Record<string, string>;
}

const sha256 = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');
const hmac = (k: Buffer | string, s: string) => createHmac('sha256', k).update(s, 'utf8').digest();
const rfc3986 = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

export function signV4(o: SigV4Input): Record<string, string> {
  const amzDate = o.now.toISOString().replace(/[:-]|\.\d{3}/g, ''); // 20150830T123600Z
  const day = amzDate.slice(0, 8);
  const headers: Record<string, string> = {
    ...Object.fromEntries(Object.entries(o.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v.trim()])),
    host: o.url.host, 'x-amz-date': amzDate,
    ...(o.sessionToken ? { 'x-amz-security-token': o.sessionToken } : {}),
  };
  const names = Object.keys(headers).sort();
  const signed = names.join(';');
  const canonicalUri = o.url.pathname.split('/').map(rfc3986).join('/') || '/';
  const query = [...o.url.searchParams].map(([k, v]) => [rfc3986(k), rfc3986(v)]).sort(([a, x], [b, y]) => (a! < b! ? -1 : a! > b! ? 1 : x! < y! ? -1 : 1))
    .map(([k, v]) => `${k}=${v}`).join('&');
  const canonical = [o.method.toUpperCase(), canonicalUri, query, ...names.map((n) => `${n}:${headers[n]}`), '', signed, sha256(o.body)].join('\n');
  const scope = `${day}/${o.region}/${o.service}/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256(canonical)].join('\n');
  const key = hmac(hmac(hmac(hmac(`AWS4${o.secretAccessKey}`, day), o.region), o.service), 'aws4_request');
  const signature = createHmac('sha256', key).update(toSign, 'utf8').digest('hex');
  const { host: _host, ...send } = headers; // fetch sets Host itself
  return { ...send, authorization: `AWS4-HMAC-SHA256 Credential=${o.accessKeyId}/${scope}, SignedHeaders=${signed}, Signature=${signature}` };
}
