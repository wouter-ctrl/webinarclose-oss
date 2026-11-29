import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createApp, type Config } from '../src/app.js';
import type { Sql } from '../src/db.js';
import { createTenant } from '../src/keys.js';
import { storageClient } from '../src/storage.js';
import { apiClient } from '../src/mcp/client.js';
import { createMcpServer } from '../src/mcp/server.js';
import { downloadFilename } from '../src/recording-download.js';
import { documentedRoutes } from './helpers/openapi.js';
import { startDb } from './helpers/pglite.js';
import { fakeS3, fakeS3Config } from './helpers/fake-s3.js';

// GET /v1/webinars/:id/recordings/:rid/download and the MCP tool get_recording_download.
// PGlite and the in-memory S3 that checks SigV4 (expiry, signed query): no Docker, no network.
const s3cfg = fakeS3Config();
const s3 = fakeS3(s3cfg);
const storage = storageClient(s3cfg, s3.fetch);
const cfg: Config = { livekitUrl: 'ws://127.0.0.1:1', livekitApiKey: 'devkey', livekitApiSecret: 'x'.repeat(32), publicUrl: 'https://wc.example', storage: s3cfg };
const NOW = new Date('2026-12-01T12:00:00Z');
const MP4 = Buffer.from('ftypisom-fake-mp4-bytes');
let db: Awaited<ReturnType<typeof startDb>>;
let sql: Sql;
let app: ReturnType<typeof createApp>;
let noStorageApp: ReturnType<typeof createApp>;
let keyA: string, keyB: string, tenantA: string, tenantB: string;

const call = (path: string, key = keyA, a = app) =>
  a.request(path, { headers: key ? { Authorization: `Bearer ${key}` } : {} });
const webinar = async (key = keyA, title = 'Close more deals') => {
  const r = await app.request('/v1/webinars', {
    method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ title, starts_at: '2026-11-20T15:00:00Z', duration_min: 60, max_viewers: 20 }),
  });
  expect(r.status).toBe(201);
  return (await r.json()) as { id: string; slug: string; tenant_id: string };
};
let seq = 0;
/** A recording row; ready ones get a master MP4 in the fake bucket. */
const rec = async (w: { id: string; tenant_id: string }, o: { status?: string; expires_at?: Date | null; ready_at?: Date } = {}) => {
  const status = o.status ?? 'ready';
  const key = `t/${w.tenant_id}/w/${w.id}/r/${++seq}/master.mp4`;
  if (status === 'ready') await storage.put(key, MP4, 'video/mp4');
  const [r] = await sql<{ id: string }[]>`insert into recordings (tenant_id, webinar_id, source, status, master_key, master_bytes, ready_at, expires_at)
    values (${w.tenant_id}, ${w.id}, 'upload', ${status}, ${status === 'ready' ? key : null}, ${status === 'ready' ? MP4.length : null},
      ${status === 'ready' ? o.ready_at ?? NOW : null}, ${o.expires_at ?? null}) returning id`;
  return r!.id;
};
const path = (w: { id: string }, rid: string) => `/v1/webinars/${w.id}/recordings/${rid}/download`;

beforeAll(async () => {
  db = await startDb();
  sql = db.sql;
  app = createApp(sql, cfg, { now: () => NOW, storage, rooms: { deleteRoom: async () => {} } });
  noStorageApp = createApp(sql, { ...cfg, storage: undefined }, { now: () => NOW, rooms: { deleteRoom: async () => {} } });
  await storage.ensureBucket();
});
beforeEach(async () => {
  await sql`truncate tenants cascade`;
  s3.objects.clear();
  ({ apiKey: keyA, tenantId: tenantA } = await createTenant(sql, 'Acme', 'live'));
  ({ apiKey: keyB, tenantId: tenantB } = await createTenant(sql, 'Tenant B', 'test'));
});
afterEach(() => { vi.useRealTimers(); });
afterAll(async () => { await db.stop(); });

describe('GET /v1/webinars/:id/recordings/:rid/download', () => {
  it('200: a 300 s presigned URL that fetches the MP4 as an attachment', async () => {
    const w = await webinar();
    const rid = await rec(w);
    const r = await call(path(w, rid));
    expect(r.status).toBe(200);
    expect(r.headers.get('Cache-Control')).toBe('no-store');
    const b = await r.json() as { url: string; expires_at: string; filename: string; content_type: string; size_bytes: number };
    expect(b).toMatchObject({ filename: `${w.slug}-2026-11-20.mp4`, content_type: 'video/mp4', size_bytes: MP4.length });
    expect(Math.abs(new Date(b.expires_at).getTime() - (Date.now() + 300_000))).toBeLessThan(5_000);
    const u = new URL(b.url);
    expect(u.origin).toBe(new URL(s3cfg.endpoint).origin);
    expect(u.searchParams.get('X-Amz-Expires')).toBe('300');
    expect(u.searchParams.get('response-content-disposition')).toBe(`attachment; filename="${w.slug}-2026-11-20.mp4"`);
    expect(u.searchParams.get('response-content-type')).toBe('video/mp4');
    expect(u.searchParams.get('X-Amz-Signature')).toMatch(/^[0-9a-f]{64}$/);
    const file = await s3.fetch(b.url);
    expect(file.status).toBe(200);
    expect(Buffer.from(await file.arrayBuffer())).toEqual(MP4);
  });

  it('filename is ASCII-safe', () => {
    expect(downloadFilename('a"b\\c-d', new Date('2026-01-02T00:00:00Z'))).toBe('abc-d-2026-01-02.mp4');
    expect(downloadFilename('', new Date('2026-01-02T00:00:00Z'))).toBe('webinar-2026-01-02.mp4');
  });

  it('404 with one body for another tenant, another webinar, an unknown id and a bad uuid; 401 without a key', async () => {
    const w = await webinar(), w2 = await webinar(keyA, 'Other one');
    const rid = await rec(w);
    const unknown = await call(path(w, '6f1c2a9e-3b4d-4e5f-8a7b-9c0d1e2f3a4b'));
    expect(unknown.status).toBe(404);
    const body = await unknown.json();
    expect(body).toEqual({ error: { code: 'not_found', message: 'Recording not found' } });
    for (const p of [path(w, rid), path(w2, rid), path(w, 'nope'), `/v1/webinars/nope/recordings/${rid}/download`]) {
      const key = p === path(w, rid) ? keyB : keyA;
      const r = await call(p, key);
      expect(r.status, p).toBe(404);
      expect(await r.json(), p).toEqual(body);
    }
    expect((await call(path(w, rid), '')).status).toBe(401);
  });

  it('409 not_ready while processing, 410 recording_expired after expires_at, 200 before it', async () => {
    const w = await webinar();
    const processing = await rec(w, { status: 'processing' });
    const r1 = await call(path(w, processing));
    expect(r1.status).toBe(409);
    expect((await r1.json() as any).error.code).toBe('not_ready');
    const expired = await rec(w, { expires_at: NOW });
    const r2 = await call(path(w, expired));
    expect(r2.status).toBe(410);
    expect((await r2.json() as any).error.code).toBe('recording_expired');
    expect((await call(path(w, await rec(w, { expires_at: new Date(NOW.getTime() + 60_000) })))).status).toBe(200);
  });

  it('503 storage_not_configured without a bucket', async () => {
    const w = await webinar();
    const r = await call(path(w, await rec(w)), keyA, noStorageApp);
    expect(r.status).toBe(503);
    expect((await r.json() as any).error.code).toBe('storage_not_configured');
  });

  it('the link stops working after 300 s and any edit to key, expiry or disposition breaks it', async () => {
    const w = await webinar();
    const { url } = await (await call(path(w, await rec(w)))).json() as { url: string };
    const edit = (f: (u: URL) => void) => { const u = new URL(url); f(u); return u.href; };
    expect((await s3.fetch(edit((u) => { u.pathname = u.pathname.replace(/\/r\/\d+\//, '/r/999/'); }))).status).toBe(403);
    expect((await s3.fetch(edit((u) => { u.searchParams.set('X-Amz-Expires', '86400'); }))).status).toBe(403);
    expect((await s3.fetch(edit((u) => { u.searchParams.set('response-content-disposition', 'inline'); }))).status).toBe(403);
    expect((await s3.fetch(edit((u) => { u.searchParams.set('X-Amz-Signature', '0'.repeat(64)); }))).status).toBe(403);
    expect((await s3.fetch(url)).status).toBe(200);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 301_000);
    expect((await s3.fetch(url)).status).toBe(403);
  });

  it('a canceled tenant can still download; a tenant marked for deletion gets 410 tenant_deleted', async () => {
    const w = await webinar();
    const rid = await rec(w);
    await sql`update tenants set billing_status = 'canceled' where id = ${tenantA}`;
    expect((await call(path(w, rid))).status).toBe(200);
    await sql`update tenants set deletion_requested_at = ${NOW} where id = ${tenantA}`;
    const r = await call(path(w, rid));
    expect(r.status).toBe(410);
    expect((await r.json() as any).error.code).toBe('tenant_deleted');
  });

  it('is documented in openapi.yaml', async () => {
    expect(await documentedRoutes()).toContain('GET /v1/webinars/:id/recordings/:rid/download');
  });
});

describe('MCP get_recording_download', () => {
  const connect = async (apiKey: string) => {
    const server = createMcpServer(apiClient({ baseUrl: 'http://127.0.0.1:3150', apiKey, fetch: async (i, init) => app.fetch(new Request(i, init)) }));
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    const client = new Client({ name: 'test', version: '0' });
    await client.connect(ct);
    return client;
  };
  const tool = async (c: Client, args: Record<string, unknown>) =>
    (await c.callTool({ name: 'get_recording_download', arguments: args })).structuredContent as { result: string; error_code?: string; data?: any };

  it('is read-only, gives a link for a given recording, refuses another tenant with not_found', async () => {
    const w = await webinar();
    const rid = await rec(w);
    const c = await connect(keyA);
    const t = (await c.listTools()).tools.find((x) => x.name === 'get_recording_download');
    expect(t?.annotations?.readOnlyHint).toBe(true);
    const out = await tool(c, { webinar_id: w.id, recording_id: rid });
    expect(out).toMatchObject({ result: 'ok', data: { filename: `${w.slug}-2026-11-20.mp4`, content_type: 'video/mp4' } });
    expect((await s3.fetch(out.data.url)).status).toBe(200);
    const b = await connect(keyB);
    expect(await tool(b, { webinar_id: w.id, recording_id: rid })).toMatchObject({ result: 'error', error_code: 'not_found' });
    expect(await tool(b, { webinar_id: w.id })).toMatchObject({ result: 'error', error_code: 'not_found' });
  });

  it('without recording_id: the newest ready recording that has not expired', async () => {
    const w = await webinar();
    const c = await connect(keyA);
    expect(await tool(c, { webinar_id: w.id })).toMatchObject({ result: 'error', error_code: 'not_found' });
    await rec(w, { status: 'processing' });
    expect(await tool(c, { webinar_id: w.id })).toMatchObject({ result: 'error', error_code: 'not_ready' });
    await rec(w, { ready_at: new Date(NOW.getTime() - 86_400_000) }); // older
    await rec(w, { ready_at: new Date(NOW.getTime() - 3_600_000) }); // newest unexpired: key /r/{seq - 1}/
    await rec(w, { ready_at: NOW, expires_at: new Date(NOW.getTime() - 1000) }); // newest, but expired
    const pick = await tool(c, { webinar_id: w.id });
    expect(pick.result).toBe('ok');
    expect(pick.data.url).toContain(`/r/${seq - 1}/master.mp4`);
    expect(await tool(c, { webinar_id: w.id, recording_id: (await sql`select id from recordings where expires_at is not null`)[0]!.id }))
      .toMatchObject({ result: 'error', error_code: 'recording_expired' });
    await sql`update recordings set expires_at = ${new Date(NOW.getTime() - 1000)} where webinar_id = ${w.id} and status = 'ready'`;
    expect(await tool(c, { webinar_id: w.id })).toMatchObject({ result: 'error', error_code: 'recording_expired' });
  });
});
