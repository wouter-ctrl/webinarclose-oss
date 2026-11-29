// Audit log of every /v1 write (src/safety.ts), GET /v1/audit (src/audit.ts) and the WP1 MCP tools.
import { createHash } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { INTERNAL_KEY_MODE, INTERNAL_TENANT } from '../src/http.js';
import { hashKey } from '../src/keys.js';
import { startMcpApp } from './helpers/mcp.js';

let t: Awaited<ReturnType<typeof startMcpApp>>;
let key: string, tenantId: string, keyId: string;

beforeAll(async () => { t = await startMcpApp(); });
afterAll(async () => t.stop());
beforeEach(async () => {
  await t.reset();
  ({ apiKey: key, tenantId } = await t.tenant('Acme', 'test'));
  keyId = (await t.sql`select id from api_keys where key_hash = ${hashKey(key)}`)[0]!.id;
});

const call = (method: string, path: string, body?: string, auth = key, headers: Record<string, string> = {}) =>
  t.app.request(path, { method, body, headers: { Authorization: `Bearer ${auth}`, 'Content-Type': 'application/json', ...headers } });
const WEBINAR = JSON.stringify({ title: 'Secret launch plan', starts_at: '2026-12-03T15:00:00Z', duration_min: 60, max_viewers: 30 });
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const rows = () => t.sql`select * from audit_log order by id`;

describe('audit log rows', () => {
  it('REST write: one row with actor, key, method, path without query, args_hash and status; never the body', async () => {
    expect((await call('POST', '/v1/webinars?x=1', WEBINAR)).status).toBe(201);
    await call('GET', '/v1/webinars');
    const r = await rows();
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({
      tenant_id: tenantId, actor: 'key', api_key_id: keyId, oauth_client_id: null, session_via: null, tool: null,
      method: 'POST', path: '/v1/webinars', args_hash: sha(WEBINAR), status: 201, dry_run: false, idempotent_replay: false,
    });
    expect(JSON.stringify(r)).not.toContain('Secret launch plan');
  });

  it('refusals, dry runs and bodiless writes are audited; a malformed tool header is dropped', async () => {
    const w = await (await call('POST', '/v1/webinars', WEBINAR)).json() as { id: string };
    await call('PATCH', `/v1/webinars/${w.id}?dry_run=true`, JSON.stringify({ title: 'x' }), key, { 'X-Webinarclose-Tool': 'Bad Tool!' });
    await call('POST', `/v1/webinars/${w.id}/end`);
    const read = (await (await call('POST', '/v1/keys', JSON.stringify({ scope: 'read' }))).json()).api_key as string;
    await call('POST', '/v1/webinars', WEBINAR, read);
    const r = await rows();
    expect(r.map((x) => [x.method, x.status, x.dry_run, x.tool])).toEqual([
      ['POST', 201, false, null], ['PATCH', 200, true, null], ['POST', 200, false, null], ['POST', 201, false, null], ['POST', 403, false, null],
    ]);
    expect(r[2]!.args_hash).toBeNull();
  });

  it('MCP: the row carries the tool name', async () => {
    const client = await t.connect(key);
    const out = await t.tool(client, 'create_webinar', JSON.parse(WEBINAR));
    expect(out.result).toBe('ok');
    const r = await rows();
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ actor: 'key', api_key_id: keyId, tool: 'create_webinar', method: 'POST', path: '/v1/webinars', status: 201 });
  });

  it('host session: actor session via host_app, no key', async () => {
    const res = await t.app.fetch(new Request('http://in-process/v1/webinars', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: WEBINAR }),
      { [INTERNAL_TENANT]: tenantId, [INTERNAL_KEY_MODE]: 'test' } as never);
    expect(res.status).toBe(201);
    expect((await rows())[0]).toMatchObject({ actor: 'session', session_via: 'host_app', api_key_id: null, args_hash: sha(WEBINAR) });
  });
});

describe('GET /v1/audit', () => {
  it('pages newest first with a cursor and filters by key_id, tool and since; tenant isolated', async () => {
    for (let i = 0; i < 5; i++) await call('POST', '/v1/webinars', WEBINAR);
    const second = (await (await call('POST', '/v1/keys', JSON.stringify({ label: 'two' }))).json()) as { id: string; api_key: string };
    await call('POST', '/v1/webinars', WEBINAR, second.api_key, { 'X-Webinarclose-Tool': 'create_webinar' });
    const other = await t.tenant('Beta', 'test');
    await call('POST', '/v1/webinars', WEBINAR, other.apiKey);

    const p1 = await (await call('GET', '/v1/audit?limit=4')).json() as { data: { id: string; key_id: string; tool: string | null; path: string }[]; next_cursor: string };
    expect(p1.data).toHaveLength(4);
    expect(p1.data[0]!.key_id).toBe(second.id);
    expect(Number(p1.data[0]!.id)).toBeGreaterThan(Number(p1.data[1]!.id));
    const p2 = await (await call('GET', `/v1/audit?limit=4&cursor=${p1.next_cursor}`)).json() as typeof p1;
    expect(p2.data).toHaveLength(3); // 7 rows of this tenant: 5 webinars, 1 key, 1 webinar by the second key
    expect(p2.next_cursor).toBeNull();
    expect(new Set([...p1.data, ...p2.data].map((x) => x.id)).size).toBe(7);

    const byKey = await (await call('GET', `/v1/audit?key_id=${second.id}`)).json() as typeof p1;
    expect(byKey.data).toHaveLength(1);
    const byTool = await (await call('GET', '/v1/audit?tool=create_webinar')).json() as typeof p1;
    expect(byTool.data.map((x) => x.key_id)).toEqual([second.id]);
    const future = await (await call('GET', `/v1/audit?since=${encodeURIComponent(new Date(Date.now() + 60_000).toISOString())}`)).json() as typeof p1;
    expect(future.data).toEqual([]);

    const beta = await (await call('GET', '/v1/audit', undefined, other.apiKey)).json() as typeof p1;
    expect(beta.data).toHaveLength(1);
    expect((await call('GET', `/v1/audit?key_id=${second.id}`, undefined, other.apiKey)).status).toBe(200);
    expect((await (await call('GET', `/v1/audit?key_id=${second.id}`, undefined, other.apiKey)).json()).data).toEqual([]);
  });

  it('400 for limit above 200, a bad cursor or an unknown parameter', async () => {
    for (const q of ['limit=201', 'limit=0', 'cursor=abc', 'key=1', 'since=yesterday']) {
      const res = await call('GET', `/v1/audit?${q}`);
      expect(res.status, q).toBe(400);
      expect((await res.json()).error.code, q).toBe('invalid_request');
    }
  });
});

describe('MCP tools list_keys, create_key, revoke_key, get_audit_log', () => {
  it('create a read key, list it, revoke it with confirm, read the audit log by tool', async () => {
    const client = await t.connect(key);
    const created = await t.tool(client, 'create_key', { label: 'Reporting bot', scope: 'read' });
    expect(created).toMatchObject({ result: 'ok', data: { label: 'Reporting bot', scope: 'read', mode: 'test' } });
    expect(created.data.api_key).toMatch(/^wc_test_/);

    const listed = await t.tool(client, 'list_keys');
    expect(listed.result).toBe('ok');
    expect(listed.data.map((k: { label: string | null }) => k.label)).toContain('Reporting bot');
    expect(JSON.stringify(listed.data)).not.toContain(created.data.api_key);

    expect(await t.tool(client, 'revoke_key', { key_id: created.data.id, confirm: false })).toMatchObject({ result: 'error', error_code: 'not_confirmed' });
    const dry = await t.tool(client, 'revoke_key', { key_id: created.data.id, dry_run: true, confirm: false });
    expect(dry).toMatchObject({ result: 'ok', dry_run: true, status: 200 });
    expect((await t.sql`select revoked_at from api_keys where id = ${created.data.id}`)[0]!.revoked_at).toBeNull();
    const revoked = await t.tool(client, 'revoke_key', { key_id: created.data.id, confirm: true });
    expect(revoked.result).toBe('ok');
    expect(revoked.data.revoked_at).toBeTruthy();
    expect((await call('GET', '/v1/webinars', undefined, created.data.api_key)).status).toBe(401);

    const log = await t.tool(client, 'get_audit_log', { tool: 'revoke_key' });
    expect(log.result).toBe('ok');
    expect(log.data.data.map((e: { dry_run: boolean; status: number }) => [e.dry_run, e.status])).toEqual([[false, 200], [true, 200]]);
    expect(log.data.data.every((e: { tool: string }) => e.tool === 'revoke_key')).toBe(true);
  });

  it('a read key cannot create keys through MCP', async () => {
    const read = (await (await call('POST', '/v1/keys', JSON.stringify({ scope: 'read' }))).json()).api_key as string;
    const out = await t.tool(await t.connect(read), 'create_key', { scope: 'read' });
    expect(out).toMatchObject({ result: 'error', error_code: 'insufficient_scope' });
  });
});
