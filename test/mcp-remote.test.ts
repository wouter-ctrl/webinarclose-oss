import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createApp } from '../src/app.js';
import { createTenant, hashKey, mintKey } from '../src/keys.js';
import { startDb } from './helpers/pglite.js';

// Remote MCP (POST /mcp): a real MCP client over Streamable HTTP, its fetch wired into the app. No sockets.
let db: Awaited<ReturnType<typeof startDb>>;
let app: ReturnType<typeof createApp>;
let keyA: string, keyB: string;
const cfg = { livekitUrl: 'ws://127.0.0.1:1', livekitApiKey: 'devkey', livekitApiSecret: 'x'.repeat(32) };
const deps = { rooms: { deleteRoom: async () => {} } };
const appFetch: typeof fetch = async (input, init) => app.fetch(new Request(input, init));

async function connect(apiKey: string) {
  const transport = new StreamableHTTPClientTransport(new URL('http://wc.test/mcp'), {
    fetch: appFetch, requestInit: { headers: { Authorization: `Bearer ${apiKey}` } },
  });
  const client = new Client({ name: 'remote-test', version: '0' });
  await client.connect(transport);
  return client;
}
type Out = { result: 'ok' | 'error'; error_code?: string; data?: any };
const tool = async (c: Client, name: string, args: Record<string, unknown>) =>
  (await c.callTool({ name, arguments: args })).structuredContent as Out;

beforeAll(async () => {
  db = await startDb();
  app = createApp(db.sql, { ...cfg, remoteMcp: true }, deps);
});
afterAll(async () => db.stop());
beforeEach(async () => {
  await db.sql`truncate tenants cascade`;
  ({ apiKey: keyA } = await createTenant(db.sql, 'A', 'test'));
  ({ apiKey: keyB } = await createTenant(db.sql, 'B', 'test'));
});

describe('remote MCP over Streamable HTTP', () => {
  it('is off unless the flag is set', async () => {
    const off = createApp(db.sql, cfg, deps);
    const res = await off.fetch(new Request('http://wc.test/mcp', { method: 'POST', headers: { Authorization: `Bearer ${keyA}` } }));
    expect(res.status).toBe(404);
  });

  it('refuses a missing or unknown key with 401 + WWW-Authenticate, before any MCP handling', async () => {
    for (const h of [{}, { Authorization: 'Bearer wc_test_nope' }, { Authorization: 'Basic abc' }] as Record<string, string>[]) {
      const res = await app.fetch(new Request('http://wc.test/mcp', {
        method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...h },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      }));
      expect(res.status).toBe(401);
      expect(res.headers.get('WWW-Authenticate')).toMatch(/^Bearer/);
    }
  });

  it('GET and DELETE are 405 (stateless, no SSE stream)', async () => {
    for (const method of ['GET', 'DELETE']) {
      const res = await app.fetch(new Request('http://wc.test/mcp', { method, headers: { Authorization: `Bearer ${keyA}` } }));
      expect(res.status).toBe(405);
    }
  });

  it('lists the first 6 tools and the recording download like stdio and runs a full create -> register -> report flow', async () => {
    const c = await connect(keyA);
    const { tools } = await c.listTools();
    expect(tools.map((t) => t.name)).toEqual(expect.arrayContaining(['create_webinar', 'delete_registration', 'end_webinar', 'get_recording_download', 'get_report', 'list_webinars', 'register_attendee']));

    const created = await tool(c, 'create_webinar', { title: 'Agent made this', starts_at: '2026-12-18T15:00:00Z', duration_min: 45, max_viewers: 50 });
    expect(created.result).toBe('ok');
    const id = created.data.id as string;
    const reg = await tool(c, 'register_attendee', { webinar_id: id, email: 'ann@example.com', name: 'Ann' });
    expect(reg.result).toBe('ok');
    const again = await tool(c, 'register_attendee', { webinar_id: id, email: 'ann@example.com', name: 'Ann' });
    expect(again.data.registration_id).toBe(reg.data.registration_id);
    const report = await tool(c, 'get_report', { webinar_id: id });
    expect(report).toMatchObject({ result: 'ok', data: { registered: 1, attended: 0, attendance_rate: 0 } });
    await c.close();
  });

  it('keeps tenants apart: B cannot see or touch A\'s webinar', async () => {
    const a = await connect(keyA);
    const id = (await tool(a, 'create_webinar', { title: 'A only', starts_at: '2026-12-18T15:00:00Z', duration_min: 30, max_viewers: 10 })).data.id;
    const b = await connect(keyB);
    expect((await tool(b, 'list_webinars', {})).data).toEqual([]);
    expect(await tool(b, 'get_report', { webinar_id: id })).toMatchObject({ result: 'error', error_code: 'not_found' });
    expect(await tool(b, 'end_webinar', { webinar_id: id, confirm: true })).toMatchObject({ result: 'error', error_code: 'not_found' });
  });

  it('a key revoked mid-session stops working on the next request', async () => {
    const c = await connect(keyA);
    await db.sql`update api_keys set revoked_at = now()`;
    await expect(c.listTools()).rejects.toThrow();
  });

  it('keeps the realm header when no public URL is configured (OAuth off)', async () => {
    const res = await app.fetch(new Request('http://wc.test/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }));
    expect(res.headers.get('WWW-Authenticate')).toBe('Bearer realm="webinarclose"');
  });

  it('filters tools/list by the key scope; an admin (pre-existing) key sees everything', async () => {
    const scoped = async (scope: 'read' | 'write') => {
      const key = mintKey('test');
      await db.sql`insert into api_keys (tenant_id, mode, key_hash, key_hint, scope)
                   select tenant_id, 'test', ${hashKey(key)}, ${key.slice(-4)}, ${scope} from api_keys where key_hash = ${hashKey(keyA)}`;
      return key;
    };
    const names = async (key: string) => {
      const c = await connect(key);
      const out = (await c.listTools()).tools;
      await c.close();
      return out;
    };
    const read = await names(await scoped('read'));
    expect(read.length).toBeGreaterThan(0);
    expect(read.every((t) => t.annotations?.readOnlyHint === true)).toBe(true);
    expect(read.map((t) => t.name)).not.toContain('create_webinar');
    const write = (await names(await scoped('write'))).map((t) => t.name);
    expect(write).toContain('create_webinar');
    const admin = (await names(keyA)).map((t) => t.name);
    expect(admin.length).toBeGreaterThanOrEqual(write.length);
  });

  it('an expired key is refused with 401 before any MCP handling', async () => {
    await db.sql`update api_keys set expires_at = now() - interval '1 minute' where key_hash = ${hashKey(keyA)}`;
    const res = await app.fetch(new Request('http://wc.test/mcp', {
      method: 'POST', headers: { Authorization: `Bearer ${keyA}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    }));
    expect(res.status).toBe(401);
    expect(((await res.json()) as { error: { message: string } }).error.message).toMatch(/expired/);
  });
});
