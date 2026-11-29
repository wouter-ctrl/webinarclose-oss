// Key scopes (read < write < admin) and expiry on /v1 (src/safety.ts, src/scopes.ts, src/api-keys.ts).
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { INTERNAL_KEY_MODE, INTERNAL_TENANT } from '../src/http.js';
import { hashKey, mintKey } from '../src/keys.js';
import type { Scope } from '../src/scopes.js';
import { startMcpApp } from './helpers/mcp.js';

let t: Awaited<ReturnType<typeof startMcpApp>>;
let admin: string, tenantId: string;

beforeAll(async () => { t = await startMcpApp(); });
afterAll(async () => t.stop());
beforeEach(async () => {
  await t.reset();
  ({ apiKey: admin, tenantId } = await t.tenant('Acme', 'test'));
});

const call = (method: string, path: string, body?: unknown, auth = admin) =>
  t.app.request(path, {
    method, body: body === undefined ? undefined : JSON.stringify(body),
    headers: { Authorization: `Bearer ${auth}`, 'Content-Type': 'application/json' },
  });
/** A key of this tenant with the given scope, inserted directly. */
const keyWith = async (scope: Scope, expiresAt: string | null = null) => {
  const k = mintKey('test');
  await t.sql`insert into api_keys (tenant_id, mode, scope, key_hash, key_hint, expires_at)
              values (${tenantId}, 'test', ${scope}, ${hashKey(k)}, ${k.slice(-4)}, ${expiresAt})`;
  return k;
};
const WEBINAR = { title: 'Close more deals', starts_at: '2026-12-03T15:00:00Z', duration_min: 60, max_viewers: 30 };
const session = (method: string, path: string, body?: unknown) =>
  t.app.fetch(new Request(`http://in-process${path}`, {
    method, headers: body === undefined ? {} : { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
  }), { [INTERNAL_TENANT]: tenantId, [INTERNAL_KEY_MODE]: 'test' } as never);

describe('scopes', () => {
  it('a read key reads but gets 403 insufficient_scope (details.required) on a write', async () => {
    const read = await keyWith('read');
    expect((await call('GET', '/v1/webinars', undefined, read)).status).toBe(200);
    expect((await call('GET', '/v1/audit', undefined, read)).status).toBe(200);
    const res = await call('POST', '/v1/webinars', WEBINAR, read);
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: { code: 'insufficient_scope', details: { required: 'write', scope: 'read' } } });
    expect((await t.sql`select count(*)::int as n from webinars`)[0]!.n).toBe(0);
  });

  it('a write key changes webinars but gets 403 on keys, webhooks, embed and unknown write routes', async () => {
    const write = await keyWith('write');
    const w = await call('POST', '/v1/webinars', WEBINAR, write);
    expect(w.status).toBe(201);
    for (const [method, path] of [['POST', '/v1/keys'], ['POST', '/v1/webhooks'], ['PUT', '/v1/embed'], ['POST', '/v1/not-a-route'],
      ['DELETE', '/v1/keys/00000000-0000-4000-8000-000000000000']] as const) {
      const res = await call(method, path, method === 'DELETE' ? undefined : {}, write);
      expect(res.status, `${method} ${path}`).toBe(403);
      expect((await res.json()).error, `${method} ${path}`).toMatchObject({ code: 'insufficient_scope', details: { required: 'admin' } });
    }
    expect((await call('GET', '/v1/keys', undefined, write)).status).toBe(200);
  });

  it('an admin key passes everywhere; existing keys are admin after the migration', async () => {
    expect((await call('POST', '/v1/webinars', WEBINAR)).status).toBe(201);
    expect((await call('POST', '/v1/keys', { label: 'CI' })).status).toBe(201);
    expect((await call('PUT', '/v1/embed', { allowed_origins: ['https://www.client.example'] })).status).toBe(200);
    // A key inserted without a scope (as every key before migration 013) is admin.
    const old = mintKey('test');
    await t.sql`insert into api_keys (tenant_id, mode, key_hash, key_hint) values (${tenantId}, 'test', ${hashKey(old)}, ${old.slice(-4)})`;
    expect((await t.sql`select scope from api_keys where key_hash = ${hashKey(old)}`)[0]).toEqual({ scope: 'admin' });
    expect((await call('POST', '/v1/keys', {}, old)).status).toBe(201);
  });

  it('expired keys answer 401; keys expiring later still work', async () => {
    const expired = await keyWith('admin', new Date(Date.now() - 1000).toISOString());
    const res = await call('GET', '/v1/webinars', undefined, expired);
    expect(res.status).toBe(401);
    expect((await res.json()).error.code).toBe('unauthorized');
    const later = await keyWith('read', new Date(Date.now() + 3_600_000).toISOString());
    expect((await call('GET', '/v1/webinars', undefined, later)).status).toBe(200);
  });

  it('MCP: a read key calling a write tool gets insufficient_scope, and its tool list hides write tools', async () => {
    const read = await keyWith('read');
    const client = await t.connect(read);
    const out = await t.tool(client, 'create_webinar', WEBINAR);
    expect(out).toMatchObject({ result: 'error', error_code: 'insufficient_scope' });
    const names = (await (await t.connect(read, { scope: 'read' })).listTools()).tools.map((x) => x.name);
    expect(names).toEqual(expect.arrayContaining(['list_keys', 'get_audit_log', 'list_webinars']));
    expect(names).not.toContain('create_key');
    expect(names).not.toContain('create_webinar');
  });
});

describe('POST /v1/keys scope', () => {
  it('defaults to the caller scope, takes a lower one, lists scope and expires_at', async () => {
    const def = await (await call('POST', '/v1/keys', {})).json();
    expect(def).toMatchObject({ scope: 'admin', expires_at: null });
    const read = await call('POST', '/v1/keys', { label: 'Reporting', scope: 'read' });
    expect(read.status).toBe(201);
    const r = await read.json() as { api_key: string; scope: string };
    expect(r.scope).toBe('read');
    // The new read key works for reads and is refused for writes.
    expect((await call('GET', '/v1/webinars', undefined, r.api_key)).status).toBe(200);
    expect((await call('POST', '/v1/keys', { scope: 'read' }, r.api_key)).status).toBe(403);
    const list = (await (await call('GET', '/v1/keys')).json()).data as { label: string | null; scope: string; expires_at: null }[];
    expect(list.find((k) => k.label === 'Reporting')).toMatchObject({ scope: 'read', expires_at: null });
    expect((await call('POST', '/v1/keys', { scope: 'owner' })).status).toBe(400);
  });

  it('a write key cannot mint an admin key (or any key); a host session is admin', async () => {
    const write = await keyWith('write');
    const res = await call('POST', '/v1/keys', { scope: 'admin' }, write);
    expect(res.status).toBe(403);
    expect((await res.json()).error.code).toBe('insufficient_scope');
    const s = await session('POST', '/v1/keys', { label: 'From app' });
    expect(s.status).toBe(201);
    expect((await s.json()).scope).toBe('admin');
    const s2 = await session('POST', '/v1/keys', { scope: 'write' });
    expect((await s2.json()).scope).toBe('write');
  });
});
