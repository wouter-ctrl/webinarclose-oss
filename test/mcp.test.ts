import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { serve, type ServerType } from '@hono/node-server';
import { z } from 'zod';
import { createApp } from '../src/app.js';
import { createTenant, hashKey } from '../src/keys.js';
import { apiClient } from '../src/mcp/client.js';
import { ERROR_CODES, createMcpServer } from '../src/mcp/server.js';
import { fieldDiff, inputShape, toolsForScope } from '../src/mcp/tool.js';
import { REST_ONLY, TOOLS } from '../src/mcp/tools/index.js';
import { ROUTE_SCOPES } from '../src/scopes.js';
import { startDb } from './helpers/pglite.js';
import { startMcpApp } from './helpers/mcp.js';
import { documentedRoutes, operationIds } from './helpers/openapi.js';

let db: Awaited<ReturnType<typeof startDb>>;
let app: ReturnType<typeof createApp>;
const deleted: string[] = [];
const outbound: string[] = [];
let keyA: string, keyB: string;

// The MCP server's HTTP calls go straight into the real app, no sockets.
const appFetch: typeof fetch = async (input, init) => {
  outbound.push(String(input));
  return app.fetch(new Request(input, init));
};

async function connect(apiKey: string) {
  const server = createMcpServer(apiClient({ baseUrl: 'http://127.0.0.1:3150', apiKey, fetch: appFetch }));
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(ct);
  return client;
}
type Out = { result: 'ok' | 'error'; error_code?: string; data?: any };
const tool = async (client: Client, name: string, args: Record<string, unknown>) =>
  (await client.callTool({ name, arguments: args })).structuredContent as Out;

beforeAll(async () => {
  db = await startDb();
  app = createApp(db.sql, { livekitUrl: 'ws://127.0.0.1:1', livekitApiKey: 'devkey', livekitApiSecret: 'x'.repeat(32) }, {
    rooms: { deleteRoom: async (room: string) => { deleted.push(room); } },
  });
});
afterAll(async () => db.stop());
beforeEach(async () => {
  await db.sql`truncate tenants cascade`;
  ({ apiKey: keyA } = await createTenant(db.sql, 'A', 'test'));
  ({ apiKey: keyB } = await createTenant(db.sql, 'B', 'test'));
  outbound.length = 0;
  deleted.length = 0;
});

describe('MCP server', () => {
  it('exposes the 6 first tools and the recording download, each with input and output schema; no join-token tool', async () => {
    const { tools } = await (await connect(keyA)).listTools();
    expect(tools.map((t) => t.name)).toEqual(expect.arrayContaining(['create_webinar', 'delete_registration', 'end_webinar', 'get_recording_download', 'get_report', 'list_webinars', 'register_attendee']));
    expect(tools.map((t) => t.name)).not.toContain('join_webinar');
    for (const t of tools) {
      expect(t.description, t.name).toBeTruthy();
      expect(t.outputSchema?.properties?.result, t.name).toMatchObject({ enum: ['ok', 'error'] });
    }
    expect(tools.find((t) => t.name === 'end_webinar')!.annotations?.destructiveHint).toBe(true);
    expect(tools.find((t) => t.name === 'delete_registration')!.annotations?.destructiveHint).toBe(true);
    expect(tools.find((t) => t.name === 'get_recording_download')!.annotations?.readOnlyHint).toBe(true);
  });

  it('every tool carries all five annotations; list_/get_ tools are read only, destructive ones need confirm', async () => {
    const { tools } = await (await connect(keyA)).listTools();
    expect(tools).toHaveLength(TOOLS.length);
    for (const t of tools) {
      const a = t.annotations!;
      expect(a?.title, t.name).toBeTruthy();
      for (const h of ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint'] as const) expect(typeof a[h], `${t.name} ${h}`).toBe('boolean');
      if (/^(list|get)_/.test(t.name)) expect(a.readOnlyHint, t.name).toBe(true);
      if (a.readOnlyHint) expect(a.destructiveHint, t.name).toBe(false);
      if (a.destructiveHint) expect(t.inputSchema.properties, t.name).toHaveProperty('confirm');
    }
    for (const n of ['send_followup', 'register_attendee', 'send_test_email']) expect(tools.find((t) => t.name === n)!.annotations?.openWorldHint, n).toBe(true);
  });

  it('agent flow: create -> list -> register -> report -> end, with math done in code', async () => {
    const c = await connect(keyA);
    const created = await tool(c, 'create_webinar', { title: 'Close more deals', starts_at: '2026-12-01T15:00:00Z', duration_min: 60, max_viewers: 80 });
    expect(created).toMatchObject({ result: 'ok', data: { title: 'Close more deals', status: 'scheduled' } });
    const id = created.data.id as string;
    expect((await tool(c, 'list_webinars', { status: 'scheduled' })).data.map((w: { id: string }) => w.id)).toEqual([id]);
    expect((await tool(c, 'list_webinars', { status: 'ended' })).data).toEqual([]);

    const ann = await tool(c, 'register_attendee', { webinar_id: id, email: 'ann@example.com', name: 'Ann' });
    await tool(c, 'register_attendee', { webinar_id: id, email: 'bob@example.com', name: 'Bob' });
    await tool(c, 'register_attendee', { webinar_id: id, email: 'cy@example.com', name: 'Cy' });
    expect(ann.data).toMatchObject({ email: 'ann@example.com', join_token: expect.stringMatching(/^[0-9a-f-]{36}$/) });
    // Ann watched 25.5 minutes.
    await db.sql`insert into attendance (tenant_id, webinar_id, registration_id, joined_at, left_at)
                 select tenant_id, webinar_id, id, '2026-12-01T15:00:00Z', '2026-12-01T15:25:30Z' from registrations where email = 'ann@example.com'`;
    const rep = await tool(c, 'get_report', { webinar_id: id });
    expect(rep.data).toMatchObject({ registered: 3, attended: 1, attendance_rate: 0.333 });
    expect(rep.data.attendees[0]).toEqual({ email: 'ann@example.com', name: 'Ann', sessions: 1, minutes_watched: 25.5 });

    expect((await tool(c, 'end_webinar', { webinar_id: id, confirm: true })).data).toMatchObject({ id, status: 'ended' });
    expect(deleted).toHaveLength(1);
  });

  it('end_webinar without confirm does nothing', async () => {
    const c = await connect(keyA);
    const id = (await tool(c, 'create_webinar', { title: 'X', starts_at: '2026-12-01T15:00:00Z', duration_min: 60, max_viewers: 5 })).data.id;
    expect(await tool(c, 'end_webinar', { webinar_id: id, confirm: false })).toMatchObject({ result: 'error', error_code: 'not_confirmed' });
    expect(deleted).toEqual([]);
    expect((await tool(c, 'list_webinars', {})).data[0].status).toBe('scheduled');
  });

  it('delete_registration: without confirm nothing happens; with confirm the registration and its data are gone', async () => {
    const c = await connect(keyA);
    const id = (await tool(c, 'create_webinar', { title: 'X', starts_at: '2026-12-01T15:00:00Z', duration_min: 60, max_viewers: 5 })).data.id;
    const ann = (await tool(c, 'register_attendee', { webinar_id: id, email: 'ann@example.com', name: 'Ann' })).data.registration_id as string;
    await tool(c, 'register_attendee', { webinar_id: id, email: 'bob@example.com', name: 'Bob' });
    await db.sql`insert into attendance (tenant_id, webinar_id, registration_id, joined_at, left_at)
                 select tenant_id, webinar_id, id, '2026-12-01T15:00:00Z', '2026-12-01T15:10:00Z' from registrations where id = ${ann}`;

    expect(await tool(c, 'delete_registration', { registration_id: ann, confirm: false })).toMatchObject({ result: 'error', error_code: 'not_confirmed' });
    expect((await tool(c, 'get_report', { webinar_id: id })).data).toMatchObject({ registered: 2, attended: 1 });

    expect(await tool(c, 'delete_registration', { registration_id: ann, confirm: true }))
      .toEqual({ result: 'ok', data: { registration_id: ann, deleted: true } });
    const rep = (await tool(c, 'get_report', { webinar_id: id })).data;
    expect(rep).toMatchObject({ registered: 1, attended: 0 });
    expect(rep.attendees.map((x: { email: string }) => x.email)).toEqual(['bob@example.com']);
    expect(await db.sql`select 1 from attendance where registration_id = ${ann}`).toHaveLength(0);
    expect(await tool(c, 'delete_registration', { registration_id: ann, confirm: true })).toMatchObject({ result: 'error', error_code: 'not_found' });
  });

  it('a revoked key yields error_code unauthorized', async () => {
    const c = await connect(keyA);
    await db.sql`update api_keys set revoked_at = now()`;
    expect(await tool(c, 'list_webinars', {})).toMatchObject({ result: 'error', error_code: 'unauthorized' });
  });

  // Not in mcp-evals.json: the eval set runs every case as one active tenant, and a deleted tenant would freeze it.
  it('an account marked for deletion yields error_code tenant_deleted on every tool', async () => {
    const c = await connect(keyA);
    const w = (await tool(c, 'create_webinar', { title: 'W', starts_at: '2026-12-01T15:00:00Z', duration_min: 30, max_viewers: 10 })).data.id;
    await db.sql`update tenants set deletion_requested_at = now() where id = (select tenant_id from api_keys where key_hash = ${hashKey(keyA)})`;
    for (const [name, args] of [
      ['list_webinars', {}], ['get_report', { webinar_id: w }], ['register_attendee', { webinar_id: w, email: 'ann@example.com', name: 'Ann' }],
      ['create_webinar', { title: 'X', starts_at: '2026-12-01T15:00:00Z', duration_min: 30, max_viewers: 10 }],
    ] as [string, Record<string, unknown>][]) {
      expect(await tool(c, name, args), name).toMatchObject({ result: 'error', error_code: 'tenant_deleted' });
    }
    expect(await tool(await connect(keyB), 'list_webinars', {})).toMatchObject({ result: 'ok' }); // B is not affected
  });

  it('maps any 410 (even without a body) to tenant_deleted', async () => {
    const gone: typeof fetch = async () => new Response('{}', { status: 410 });
    const server = createMcpServer(apiClient({ baseUrl: 'http://127.0.0.1:3150', apiKey: keyA, fetch: gone }));
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    const client = new Client({ name: 'test', version: '0' });
    await client.connect(ct);
    expect(await tool(client, 'list_webinars', {})).toMatchObject({ result: 'error', error_code: 'tenant_deleted' });
  });

  it('error codes cover the /v1 answers an agent can get', () => {
    expect([...ERROR_CODES]).toEqual([
      'invalid_request', 'not_found', 'webinar_ended', 'unauthorized', 'not_confirmed', 'tenant_deleted',
      'billing_inactive', 'max_viewers_too_high', 'tenant_daily_cap', 'rate_limited', 'upstream_error',
      'insufficient_scope', 'idempotency_conflict', 'idempotency_in_progress', 'dry_run_unsupported', 'not_live',
      'poll_open', 'already_sent', 'no_account_email', 'conflict', 'limit_reached',
      'oauth_not_allowed', 'live_key_required', 'webinar_live', 'webinar_full', 'server_full', 'poll_closed',
      'payload_too_large', 'livekit_unavailable', 'registration_not_found', 'slug_taken', 'plan_required',
      'export_in_progress', 'not_stripe_tenant', 'refund_needs_review', 'billing_not_configured', 'stripe_error', 'addon_unavailable', 'billing_not_active', 'payment_failed',
      'internal_error', 'not_ended', 'webinar_started', 'presenter_limit',
      'not_ready', 'recording_expired', 'storage_not_configured', 'storage_error', 'egress_failed', 'processing', 'recording',
      'already_recording', 'no_recording', 'upload_missing', 'upload_mismatch', 'suppressed', 'mail_not_configured',
    ]);
  });

  it('a gated tenant gets billing_inactive on writes; reads still work', async () => {
    const c = await connect(keyA);
    const w = (await tool(c, 'create_webinar', { title: 'W', starts_at: '2026-12-01T15:00:00Z', duration_min: 30, max_viewers: 10 })).data.id;
    await db.sql`update tenants set billing_status = 'canceled' where id = (select tenant_id from api_keys where key_hash = ${hashKey(keyA)})`;
    expect(await tool(c, 'create_webinar', { title: 'X', starts_at: '2026-12-01T15:00:00Z', duration_min: 30, max_viewers: 10 }))
      .toMatchObject({ result: 'error', error_code: 'billing_inactive' });
    expect(await tool(c, 'register_attendee', { webinar_id: w, email: 'ann@example.com', name: 'Ann' })).toMatchObject({ result: 'error', error_code: 'billing_inactive' });
    expect(await tool(c, 'list_webinars', {})).toMatchObject({ result: 'ok' });
  });

  it('an over-cap create gives max_viewers_too_high', async () => {
    const c = await connect(keyA);
    await db.sql`update tenants set plan = 'starter' where id = (select tenant_id from api_keys where key_hash = ${hashKey(keyA)})`;
    const out = await tool(c, 'create_webinar', { title: 'Big', starts_at: '2026-12-01T15:00:00Z', duration_min: 30, max_viewers: 21 });
    expect(out).toMatchObject({ result: 'error', error_code: 'max_viewers_too_high' });
    expect((out as { message?: string }).message).toContain('starter plan allows 20');
  });

  it('maps a 402 without a body to billing_inactive, a 429 to its code or rate_limited', async () => {
    const via = async (res: () => Response) => {
      const server = createMcpServer(apiClient({ baseUrl: 'http://127.0.0.1:3150', apiKey: keyA, fetch: async () => res() }));
      const [ct, st] = InMemoryTransport.createLinkedPair();
      await server.connect(st);
      const client = new Client({ name: 'test', version: '0' });
      await client.connect(ct);
      return tool(client, 'list_webinars', {});
    };
    expect(await via(() => new Response('{}', { status: 402 }))).toMatchObject({ error_code: 'billing_inactive' });
    expect(await via(() => new Response('{"error":{"code":"tenant_daily_cap","message":"cap"}}', { status: 429 }))).toMatchObject({ error_code: 'tenant_daily_cap' });
    expect(await via(() => new Response('', { status: 429 }))).toMatchObject({ error_code: 'rate_limited' });
  });

  // The eval set (test/mcp-evals.json) runs in test/mcp-evals.test.ts.

  it('outbound guard: the key only goes to the configured origin, /v1 paths, https or localhost', async () => {
    const c = await connect(keyA);
    await tool(c, 'list_webinars', {});
    expect(outbound.every((u) => u.startsWith('http://127.0.0.1:3150/v1/'))).toBe(true);
    expect(() => apiClient({ baseUrl: 'http://api.example.com', apiKey: keyA })).toThrow(/https/);
    expect(() => apiClient({ baseUrl: 'https://api.example.com', apiKey: 'sk_live_x' })).toThrow(/wc_live/);
    const api = apiClient({ baseUrl: 'https://api.example.com', apiKey: keyA, fetch: appFetch });
    outbound.length = 0;
    await expect(api.report('../../evil')).rejects.toThrow(/UUID/);
    await expect(api.deleteRegistration('../../evil')).rejects.toThrow(/UUID/);
    expect(outbound).toEqual([]);
  });

  it('tool contract: every ToolDef has group, scope, kind, a /v1 rest route in the scope table and the runtime inputs', async () => {
    const names = TOOLS.map((t) => t.name);
    expect(new Set(names).size).toBe(names.length);
    for (const t of TOOLS) {
      expect(t.name, t.name).toMatch(/^[a-z]+(_[a-z]+)+$/);
      expect(t.title && t.description && t.group, t.name).toBeTruthy();
      expect(ROUTE_SCOPES[t.rest], `${t.name} ${t.rest}`).toBeDefined();
      expect(REST_ONLY[t.rest], t.name).toBeUndefined();
      const shape = inputShape(t);
      expect('dry_run' in shape && 'idempotency_key' in shape, t.name).toBe(t.kind === 'write');
      if (t.destructive) {
        expect('confirm' in shape, t.name).toBe(true);
        // optional in the schema: dry runs need none, a missing confirm answers not_confirmed (runTool)
        expect((shape.confirm as z.ZodType).safeParse(undefined).success, t.name).toBe(true);
      }
    }
    const byName = Object.fromEntries(TOOLS.map((t) => [t.name, t]));
    expect(byName.list_webinars).toMatchObject({ rest: 'GET /v1/webinars', scope: 'read', kind: 'read', group: 'Webinars' });
    expect(byName.end_webinar).toMatchObject({ rest: 'POST /v1/webinars/:id/end', scope: 'write', destructive: true });
    expect(byName.delete_registration).toMatchObject({ rest: 'DELETE /v1/registrations/:id', destructive: true });
    expect(byName.get_report).toMatchObject({ rest: 'GET /v1/webinars/:id/report', group: 'Results' });
    const { tools } = await (await connect(keyA)).listTools();
    const create = tools.find((t) => t.name === 'create_webinar')!;
    expect(Object.keys(create.inputSchema.properties ?? {})).toEqual(expect.arrayContaining(['dry_run', 'idempotency_key']));
    expect(create._meta).toMatchObject({ group: 'Webinars', scope: 'write', rest: 'POST /v1/webinars' });
  });

  it('scope filter: a read key sees only read tools, write sees read + write', async () => {
    const reads = toolsForScope(TOOLS, 'read').map((t) => t.name);
    expect(reads).toEqual(expect.arrayContaining(['list_webinars', 'get_report']));
    expect(reads).not.toContain('create_webinar');
    expect(toolsForScope(TOOLS, 'write').every((t) => t.scope !== 'admin')).toBe(true);
    expect(toolsForScope(TOOLS).length).toBe(TOOLS.length);
    const server = createMcpServer(apiClient({ baseUrl: 'http://127.0.0.1:3150', apiKey: keyA, fetch: appFetch }), { scope: 'read' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    const client = new Client({ name: 'test', version: '0' });
    await client.connect(ct);
    expect((await client.listTools()).tools.map((t) => t.name).sort()).toEqual([...reads].sort());
  });

  it('fieldDiff reports only sent fields that change', () => {
    expect(fieldDiff({ title: 'A', duration_min: 30, starts_at: new Date('2026-12-01T15:00:00Z') },
      { title: 'B', duration_min: 30, starts_at: '2026-12-01T15:00:00.000Z', max_viewers: undefined }))
      .toEqual([{ field: 'title', from: 'A', to: 'B' }]);
  });

  it('client.request: every method refuses non-UUID path params and foreign origins; sends tool, idempotency and dry_run', async () => {
    const seen: { url: string; method?: string; headers: Record<string, string>; body?: unknown }[] = [];
    const rec: typeof fetch = async (input, init) => {
      seen.push({ url: String(input), method: init?.method, headers: init?.headers as Record<string, string>, body: init?.body });
      return new Response('{"ok":true}', { status: 200 });
    };
    const api = apiClient({ baseUrl: 'https://api.example.com', apiKey: keyA, fetch: rec });
    for (const m of ['GET', 'POST', 'PATCH', 'PUT', 'DELETE'] as const) {
      await expect(api.request(m, '/v1/webinars/:id', { id: '../../evil' })).rejects.toThrow(/id must be a UUID/);
      await expect(api.request(m, '/v1/webinars/:id', {})).rejects.toThrow(/UUID/);
      await expect(api.request(m, '//evil.example/v1/x')).rejects.toThrow(/refusing/);
      await expect(api.request(m, 'https://evil.example/v1/x')).rejects.toThrow(/refusing/);
      await expect(api.request(m, '/v2/x')).rejects.toThrow(/refusing/);
    }
    expect(seen).toEqual([]);
    const id = '6f1c2a9e-3b4d-4e5f-8a7b-9c0d1e2f3a4b';
    await api.request('PATCH', '/v1/webinars/:id', { id }, { body: { title: 'X' }, query: { types: ['a', 'b'], limit: 5, skip: undefined }, dryRun: true, idempotencyKey: 'k-1', tool: 'update_webinar' });
    expect(seen[0]).toMatchObject({ method: 'PATCH', body: '{"title":"X"}', headers: { 'Idempotency-Key': 'k-1', 'X-Webinarclose-Tool': 'update_webinar', 'Content-Type': 'application/json' } });
    expect(seen[0]!.url).toBe(`https://api.example.com/v1/webinars/${id}?types=a&types=b&limit=5&dry_run=true`);
    await api.request('PUT', '/v1/webinars/:id', { id }, { tool: 'Bad Name!' });
    expect(seen[1]!.headers['X-Webinarclose-Tool']).toBeUndefined();
  });

  it('a write tool forwards dry_run and idempotency_key; a dry run of a destructive tool needs no confirm', async () => {
    const seen: string[] = [];
    const headers: Record<string, string>[] = [];
    const fake: typeof fetch = async (input, init) => {
      seen.push(String(input));
      headers.push(init?.headers as Record<string, string>);
      return new Response(JSON.stringify({ dry_run: true, status: 200, result: { id: '6f1c2a9e-3b4d-4e5f-8a7b-9c0d1e2f3a4b', title: 'T', starts_at: 's', duration_min: 1, status: 'ended', max_viewers: 1, extra: 1 } }));
    };
    const server = createMcpServer(apiClient({ baseUrl: 'http://127.0.0.1:3150', apiKey: keyA, fetch: fake }));
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    const client = new Client({ name: 'test', version: '0' });
    await client.connect(ct);
    const out = await tool(client, 'end_webinar', { webinar_id: '6f1c2a9e-3b4d-4e5f-8a7b-9c0d1e2f3a4b', confirm: false, dry_run: true, idempotency_key: 'abc' });
    expect(out).toMatchObject({ result: 'ok', dry_run: true, status: 200, data: { status: 'ended' } });
    expect(out.data.extra).toBeUndefined(); // the tool's own output shaping still applies
    expect(seen[0]).toMatch(/\/end\?dry_run=true$/);
    expect(headers[0]).toMatchObject({ 'Idempotency-Key': 'abc', 'X-Webinarclose-Tool': 'end_webinar' });
  });

  it('full surface: 35-50 tools, each with title, group, a precise description, outputSchema, scope and a documented rest route', async () => {
    expect(TOOLS.length).toBeGreaterThanOrEqual(35);
    expect(TOOLS.length).toBeLessThanOrEqual(50);
    const ids = await operationIds();
    const documented = new Set(await documentedRoutes());
    for (const t of TOOLS) {
      expect(t.rest, t.name).toMatch(/^(GET|POST|PATCH|PUT|DELETE) \/v1\//);
      expect(documented.has(t.rest), `${t.name}: ${t.rest} is not in openapi.yaml`).toBe(true);
      // Two tools may share a route (update_webinar, reschedule_webinar): the operationId is one of them, the others say so.
      const sharing = TOOLS.filter((x) => x.rest === t.rest).map((x) => x.name);
      expect(sharing, `${t.rest} operationId ${ids[t.rest]}`).toContain(ids[t.rest]);
      if (sharing.length === 1) expect(ids[t.rest], t.rest).toBe(t.name);
      expect(['read', 'write', 'admin'], t.name).toContain(t.scope);
      expect(ROUTE_SCOPES[t.rest], `${t.name}: scope differs from the route's`).toBe(t.scope);
      expect(t.kind === 'read', `${t.name}: read tools are GET`).toBe(t.rest.startsWith('GET '));
      if (t.kind === 'read') expect(t.scope, t.name).toBe('read');
    }
    const { tools } = await (await connect(keyA)).listTools();
    expect(tools.map((t) => t.name)).toEqual(TOOLS.map((t) => t.name));
    for (const t of tools) {
      expect(t.title, t.name).toBeTruthy();
      expect(t.description!.length, `${t.name}: description too thin for an agent`).toBeGreaterThanOrEqual(80);
      expect(t.description, t.name).not.toMatch(/\u2014/); // no em-dashes
      expect(t.outputSchema?.properties?.error_code, t.name).toMatchObject({ enum: [...ERROR_CODES] });
      expect(t._meta, t.name).toMatchObject({ group: expect.any(String), scope: expect.any(String), rest: expect.any(String) });
      // Every input says what it takes: enums carry their values in the schema, the rest a description.
      for (const [k, v] of Object.entries((t.inputSchema.properties ?? {}) as Record<string, { description?: string; enum?: unknown[] }>)) {
        expect(v.description, `${t.name}.${k} has no description`).toBeTruthy();
      }
    }
    // every group has a tool, every tool a known group
    expect([...new Set(TOOLS.map((t) => t.group))].sort()).toEqual(['Account', 'Emails', 'Follow-up', 'Live', 'Page', 'Registrants', 'Results', 'Webhooks', 'Webinars']);
  });

  it('scope filtering end to end: a read key sees and may call no write tool; write sees no admin tool', async () => {
    const forScope = async (scope: 'read' | 'write') => {
      await db.sql`update api_keys set scope = ${scope} where key_hash = ${hashKey(keyA)}`;
      const server = createMcpServer(apiClient({ baseUrl: 'http://127.0.0.1:3150', apiKey: keyA, fetch: appFetch }), { scope });
      const [ct, st] = InMemoryTransport.createLinkedPair();
      await server.connect(st);
      const client = new Client({ name: 'test', version: '0' });
      await client.connect(ct);
      return client;
    };
    const r = await forScope('read');
    const readNames = (await r.listTools()).tools.map((t) => t.name);
    expect(readNames.length).toBeGreaterThan(10);
    for (const n of readNames) expect(TOOLS.find((t) => t.name === n)!.kind, n).toBe('read');
    // Even an unfiltered server (all tools listed) cannot write with a read key: the API refuses with insufficient_scope.
    expect(await tool(await connect(keyA), 'create_webinar', { title: 'X', starts_at: '2026-12-01T15:00:00Z', duration_min: 30, max_viewers: 5 }))
      .toMatchObject({ result: 'error', error_code: 'insufficient_scope' });
    const w = await forScope('write');
    const writeNames = (await w.listTools()).tools.map((t) => t.name);
    expect(writeNames).toContain('create_webinar');
    expect(writeNames).not.toContain('create_webhook');
    expect(writeNames).not.toContain('approve_followup');
    expect(await tool(await connect(keyA), 'create_webhook', { url: 'https://hooks.example.com/x', events: ['cta.clicked'] }))
      .toMatchObject({ result: 'error', error_code: 'insufficient_scope' });
  });
});

describe('test/helpers/mcp.ts', () => {
  let h: Awaited<ReturnType<typeof startMcpApp>>;
  beforeAll(async () => { h = await startMcpApp(); });
  afterAll(async () => h.stop());

  it('connects an MCP client to the app and records LiveKit calls', async () => {
    await h.reset();
    const { apiKey } = await h.tenant('H');
    const c = await h.connect(apiKey);
    const w = (await h.tool(c, 'create_webinar', { title: 'H', starts_at: '2026-12-01T15:00:00Z', duration_min: 30, max_viewers: 10 })).data.id;
    expect(await h.tool(c, 'end_webinar', { webinar_id: w, confirm: true })).toMatchObject({ result: 'ok', data: { status: 'ended' } });
    expect(h.rooms.calls.deleteRoom).toEqual([expect.stringMatching(new RegExp(`:${w}$`))]);
    await h.rooms.rooms.sendData('r1', new TextEncoder().encode('{"t":"msg"}'), 0 as never, { topic: 'chat' } as never);
    h.rooms.participants.set('r1', [{ identity: 'host:1' }]);
    expect((await h.rooms.rooms.listParticipants('r1')).map((p) => p.identity)).toEqual(['host:1']);
    expect(h.rooms.calls.sendData[0]).toMatchObject({ room: 'r1', data: { t: 'msg' }, options: { topic: 'chat' } });
    expect(h.rooms.calls.listParticipants).toEqual(['r1']);
    const { apiKey: readKey } = await h.tenant('R', 'test', 'read');
    expect((await h.tool(await h.connect(readKey), 'list_webinars')).result).toBe('ok');
    expect(h.outbound.every((u) => u.startsWith('http://127.0.0.1:3150/v1/'))).toBe(true);
  });
});

// The real stdio entry point (src/mcp/stdio.ts as a child process, like `npm run mcp`) against the app served on a
// loopback port, next to remote /mcp of the same app: both must list exactly the same tools for a key of every scope.
describe('stdio and remote /mcp serve the same surface', () => {
  let h: Awaited<ReturnType<typeof startMcpApp>>;
  let server: ServerType, port: number;
  beforeAll(async () => {
    h = await startMcpApp({ cfg: { remoteMcp: true } });
    await new Promise<void>((resolve) => {
      server = serve({ fetch: h.app.fetch, hostname: '127.0.0.1', port: 0 }, (info) => { port = info.port; resolve(); });
    });
  });
  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
    await h.stop();
  });
  const stdioClient = async (apiKey: string) => {
    const transport = new StdioClientTransport({
      command: process.execPath, args: ['--import', 'tsx', 'src/mcp/stdio.ts'], cwd: process.cwd(), stderr: 'pipe',
      // Only what the server needs: never the test process environment (database URLs, keys).
      env: { PATH: process.env.PATH ?? '', WEBINARCLOSE_API_URL: `http://127.0.0.1:${port}`, WEBINARCLOSE_API_KEY: apiKey },
    });
    const client = new Client({ name: 'stdio-test', version: '0' });
    await client.connect(transport);
    return client;
  };
  const remoteClient = async (apiKey: string) => {
    const transport = new StreamableHTTPClientTransport(new URL('http://wc.test/mcp'), {
      fetch: async (input, init) => h.app.fetch(new Request(input, init)), requestInit: { headers: { Authorization: `Bearer ${apiKey}` } },
    });
    const client = new Client({ name: 'remote-test', version: '0' });
    await client.connect(transport);
    return client;
  };

  it('same tools (names, schemas, annotations, meta) per scope; calls work on both', async () => {
    await h.reset();
    const sizes: Record<string, number> = {};
    for (const scope of ['read', 'write', 'admin'] as const) {
      const { apiKey } = await h.tenant(`S-${scope}`, 'test', scope);
      const stdio = await stdioClient(apiKey);
      const remote = await remoteClient(apiKey);
      try {
        const a = (await stdio.listTools()).tools, b = (await remote.listTools()).tools;
        expect(a.map((t) => t.name), scope).toEqual(toolsForScope(TOOLS, scope).map((t) => t.name));
        expect(a, scope).toEqual(b);
        sizes[scope] = a.length;
        expect((await stdio.callTool({ name: 'list_webinars', arguments: {} })).structuredContent, scope).toMatchObject({ result: 'ok', data: [] });
        expect((await remote.callTool({ name: 'get_account', arguments: {} })).structuredContent, scope).toMatchObject({ result: 'ok', data: { key: { scope } } });
      } finally {
        await stdio.close();
        await remote.close();
      }
    }
    expect(sizes.admin).toBe(TOOLS.length);
    expect(sizes.read).toBeLessThan(sizes.write!);
    expect(sizes.write).toBeLessThan(sizes.admin!);
  }, 60_000);
});
