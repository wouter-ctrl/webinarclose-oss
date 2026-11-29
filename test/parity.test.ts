// REST parity (PLAN.md section 0.1): every served /v1 route is the `rest` of an MCP tool or in REST_ONLY with a reason,
// and the OpenAPI operationId of a mapped route is the tool's name. Routes whose tool another work package still has to
// build are in PENDING; each merge that adds those tools must delete their PENDING lines (the test says so).
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { REST_ONLY, TOOLS } from '../src/mcp/tools/index.js';
import { ROUTE_SCOPES } from '../src/scopes.js';
import { operationIds, servedRoutes } from './helpers/openapi.js';
import { startMcpApp } from './helpers/mcp.js';

/** Route -> the tool (and package) that will map it. Shrinks with every merge; empty when PLAN.md section 3 is done. */
const PENDING: Record<string, string> = {};

let env: Awaited<ReturnType<typeof startMcpApp>>;
beforeAll(async () => { env = await startMcpApp(); });
afterAll(async () => env.stop());

describe('REST parity', () => {
  const mapped = () => new Map(TOOLS.map((t) => [t.rest as string, TOOLS.filter((x) => x.rest === t.rest).map((x) => x.name)]));
  const served = () => servedRoutes(env.app.routes).filter((r) => r.split(' ')[1]!.startsWith('/v1/'));

  it('every served /v1 route is a tool route, REST_ONLY with a reason, or PENDING (tool in another package)', () => {
    const tools = mapped();
    const missing = served().filter((r) => !tools.has(r) && !(r in REST_ONLY) && !(r in PENDING));
    expect(missing, 'add a tool (rest) or a REST_ONLY reason in src/mcp/tools/index.ts').toEqual([]);
    for (const r of served()) expect(ROUTE_SCOPES[r], `${r} missing in src/scopes.ts ROUTE_SCOPES`).toBeDefined();
  });

  it('every route of the scope table (PLAN.md section 2) is accounted for', () => {
    const tools = mapped();
    expect(Object.keys(ROUTE_SCOPES).filter((r) => !tools.has(r) && !(r in REST_ONLY) && !(r in PENDING))).toEqual([]);
  });

  it('PENDING only holds routes without a tool; REST_ONLY reasons are real', () => {
    const tools = mapped();
    const landed = Object.keys(PENDING).filter((r) => tools.has(r));
    expect(landed, 'these tools exist now: delete their lines from PENDING in test/parity.test.ts').toEqual([]);
    for (const r of Object.keys(PENDING)) {
      expect(ROUTE_SCOPES[r], r).toBeDefined();
      expect(REST_ONLY[r], r).toBeUndefined();
    }
    for (const [r, why] of Object.entries(REST_ONLY)) {
      expect(ROUTE_SCOPES[r], r).toBeDefined();
      expect(tools.has(r), `${r} is REST_ONLY and mapped by a tool`).toBe(false);
      expect(why.length, r).toBeGreaterThan(8);
    }
  });

  it('every tool route is served, documented, and its operationId is the tool name', async () => {
    const ids = await operationIds();
    const s = new Set(served());
    for (const [route, names] of mapped()) {
      expect(s.has(route), `${names.join(', ')}: ${route} is not served`).toBe(true);
      // Two tools may share a route (update_webinar, reschedule_webinar): the operationId is one of them.
      expect(names, `${route} operationId ${ids[route]}`).toContain(ids[route]);
    }
  });

  it('WPB tools: exactly the PLAN.md section 3 rows with their route, scope and kind', () => {
    const by = Object.fromEntries(TOOLS.map((t) => [t.name, t]));
    const rows: [string, string, string, string, boolean?][] = [
      ['list_webinars', 'GET /v1/webinars', 'read', 'read'],
      ['get_webinar', 'GET /v1/webinars/:id', 'read', 'read'],
      ['create_webinar', 'POST /v1/webinars', 'write', 'write'],
      ['update_webinar', 'PATCH /v1/webinars/:id', 'write', 'write'],
      ['reschedule_webinar', 'PATCH /v1/webinars/:id', 'write', 'write'],
      ['end_webinar', 'POST /v1/webinars/:id/end', 'write', 'write', true],
      ['delete_webinar', 'DELETE /v1/webinars/:id', 'write', 'write', true],
      ['get_page', 'GET /v1/webinars/:id/page', 'read', 'read'],
      ['update_page', 'PATCH /v1/webinars/:id/page', 'write', 'write'],
      ['list_registrants', 'GET /v1/webinars/:id/registrations', 'read', 'read'],
      ['register_attendee', 'POST /v1/webinars/:id/registrations', 'write', 'write'],
      ['import_registrants', 'POST /v1/webinars/:id/registrations/import', 'write', 'write'],
      ['export_registrants', 'GET /v1/webinars/:id/registrations/export', 'read', 'read'],
      ['delete_registration', 'DELETE /v1/registrations/:id', 'write', 'write', true],
      ['erase_contact', 'POST /v1/contacts/erase', 'write', 'write', true],
      ['get_report', 'GET /v1/webinars/:id/report', 'read', 'read'],
      ['get_funnel', 'GET /v1/webinars/:id/funnel', 'read', 'read'],
      ['get_account', 'GET /v1/tenant', 'read', 'read'],
      ['update_account', 'PATCH /v1/tenant', 'admin', 'write'],
      ['get_billing_portal_link', 'POST /v1/billing/portal', 'admin', 'write'],
      ['get_health', 'GET /v1/health', 'read', 'read'],
    ];
    for (const [name, rest, scope, kind, destructive] of rows) {
      expect(by[name], name).toMatchObject({ rest, scope, kind });
      expect(Boolean(by[name]!.destructive), name).toBe(Boolean(destructive));
      expect(ROUTE_SCOPES[rest], name).toBe(scope === 'admin' ? 'admin' : scope);
    }
  });
});

describe('MCP tools: webinars and page', () => {
  let c: Client, key: string;
  beforeEach(async () => {
    await env.reset();
    ({ apiKey: key } = await env.tenant('A'));
    c = await env.connect(key);
  });
  const create = async (title = 'W', starts_at = '2030-12-01T15:00:00Z') =>
    (await env.tool(c, 'create_webinar', { title, starts_at, duration_min: 45, max_viewers: 20 })).data.id as string;

  it('list_webinars keeps the array without paging and pages with limit/cursor', async () => {
    const ids = [await create('a', '2030-12-01T15:00:00Z'), await create('b', '2030-12-02T15:00:00Z'), await create('c', '2030-12-03T15:00:00Z')];
    const plain = await env.tool(c, 'list_webinars', {});
    expect(Array.isArray(plain.data)).toBe(true);
    expect(plain.data.map((w: { id: string }) => w.id)).toEqual([...ids].reverse());
    const p1 = await env.tool(c, 'list_webinars', { limit: 2 });
    expect(p1.data.webinars).toHaveLength(2);
    const p2 = await env.tool(c, 'list_webinars', { limit: 2, cursor: p1.data.next_cursor });
    expect(p2.data).toMatchObject({ webinars: [{ id: ids[0] }], next_cursor: null });
    expect((await env.tool(c, 'list_webinars', { from: '2030-12-02T00:00:00Z', to: '2030-12-03T00:00:00Z' })).data.map((w: { id: string }) => w.id)).toEqual([ids[1]]);
  });

  it('get_webinar, update_webinar and reschedule_webinar report changes; reminders move', async () => {
    const id = await create();
    expect((await env.tool(c, 'get_webinar', { webinar_id: id })).data).toMatchObject({ id, title: 'W', emails_enabled: true });
    const upd = await env.tool(c, 'update_webinar', { webinar_id: id, title: 'Better', emails_enabled: false });
    expect(upd).toMatchObject({ result: 'ok', data: { title: 'Better', emails_enabled: false } });
    expect(upd.changes).toEqual([{ field: 'title', from: 'W', to: 'Better' }, { field: 'emails_enabled', from: true, to: false }]);
    await env.tool(c, 'update_webinar', { webinar_id: id, emails_enabled: true });
    const reg = (await env.tool(c, 'register_attendee', { webinar_id: id, email: 'ann@example.com', name: 'Ann' })).data.registration_id;
    const res = await env.tool(c, 'reschedule_webinar', { webinar_id: id, starts_at: '2030-12-08T15:00:00Z' });
    expect(res.changes).toEqual([{ field: 'starts_at', from: '2030-12-01T15:00:00.000Z', to: '2030-12-08T15:00:00Z' }]);
    const [m] = await env.sql<{ send_at: Date }[]>`select send_at from mail_outbox where registration_id = ${reg} and kind = 'reminder_1h'`;
    expect(m!.send_at.toISOString()).toBe('2030-12-08T14:00:00.000Z');
  });

  it('delete_webinar needs confirm, refuses a live webinar, deletes otherwise', async () => {
    const id = await create();
    expect(await env.tool(c, 'delete_webinar', { webinar_id: id, confirm: false })).toMatchObject({ result: 'error', error_code: 'not_confirmed' });
    await env.sql`update webinars set status = 'live' where id = ${id}`;
    expect(await env.tool(c, 'delete_webinar', { webinar_id: id, confirm: true })).toMatchObject({ result: 'error', error_code: 'webinar_live' });
    await env.sql`update webinars set status = 'ended' where id = ${id}`;
    expect((await env.tool(c, 'delete_webinar', { webinar_id: id, confirm: true })).data).toEqual({ webinar_id: id, deleted: true });
    expect(await env.tool(c, 'get_webinar', { webinar_id: id })).toMatchObject({ result: 'error', error_code: 'not_found' });
  });

  it('get_page resolves defaults; update_page sets every kind of field incl. ctas, removes with null, reports changes', async () => {
    const id = await create('Close more deals');
    const before = (await env.tool(c, 'get_page', { webinar_id: id })).data;
    expect(before.page).toEqual({});
    expect(before.resolved).toMatchObject({ title: 'Close more deals', language: 'en', timezone: 'UTC', brand_color: '#111827', ctas: [], fields: [] });
    const upd = await env.tool(c, 'update_page', {
      webinar_id: id, language: 'nl', title: 'Meer deals', brand_color: '#1a73e8', fields: [{ key: 'company', required: true }],
      ctas: [{ key: 'book-demo', label: 'Plan een demo', url: 'https://example.com/demo' }], share: true,
      thank_you_title: 'Tot dan, {first_name|daar}!', mail: { confirmation: { subject: 'Je plek voor {webinar_title}' } },
    });
    expect(upd.result).toBe('ok');
    expect(upd.data.page_url).toMatch(/\/w\/close-more-deals-/);
    expect(upd.data.changes.map((x: { field: string }) => x.field).sort()).toEqual(['brand_color', 'ctas', 'fields', 'language', 'mail', 'share', 'thank_you_title', 'title']);
    const after = (await env.tool(c, 'get_page', { webinar_id: id })).data;
    expect(after.resolved).toMatchObject({
      title: 'Meer deals', language: 'nl', fields: [{ key: 'company', type: 'text', required: true }],
      ctas: [{ key: 'book-demo', click_url: expect.stringContaining(`/c/${id}/book-demo`) }],
    });
    const rm = await env.tool(c, 'update_page', { webinar_id: id, title: null });
    expect(rm.data.changes).toEqual([{ field: 'title', from: 'Meer deals', to: null }]);
    expect((await env.tool(c, 'get_page', { webinar_id: id })).data.resolved.title).toBe('Close more deals');
    expect(await env.tool(c, 'update_page', { webinar_id: id, thank_you_title: 'Hi {shoe}' })).toMatchObject({ result: 'error', error_code: 'invalid_request' });
  });

  it('a read key sees the read tools only', async () => {
    const r = await env.tenant('R', 'test', 'read');
    const { tools } = await (await env.connect(r.apiKey, { scope: 'read' })).listTools();
    const names = tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(['list_webinars', 'get_webinar', 'get_page', 'list_registrants', 'export_registrants', 'get_report', 'get_funnel', 'get_account', 'get_health']));
    expect(names).not.toContain('update_page');
    expect(names).not.toContain('import_registrants');
  });
});
