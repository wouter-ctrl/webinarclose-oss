// Cross-cutting guards for every MCP tool (TASK.md items 1-2): scope enforcement at the API (not only the hidden tool
// list), tenant isolation for every tool that takes an id, and dry_run leaving the database and LiveKit untouched.
// The lists come from TOOLS, so a new tool is covered (or fails here) without editing this file.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { insertKey, mintKey } from '../src/keys.js';
import { TOOLS } from '../src/mcp/tools/index.js';
import { ROUTE_SCOPES, type Scope } from '../src/scopes.js';
import { startMcpApp } from './helpers/mcp.js';

let h: Awaited<ReturnType<typeof startMcpApp>>;
let A: { tenantId: string; apiKey: string }, B: { tenantId: string; apiKey: string };
let fx: Fixture;

type Fixture = { w: string; w2: string; w3: string; w4: string; reg: string; reg2: string; email: string; event: number; poll: string; hook: string; key: string };

beforeAll(async () => { h = await startMcpApp(); });
afterAll(async () => h.stop());
beforeEach(async () => {
  await h.reset();
  A = await h.tenant('Acme');
  B = await h.tenant('Other');
  await h.sql`update tenants set billing_email = 'owner@acme.example' where id = ${A.tenantId}`;
  fx = await fixture();
  h.rooms.calls.sendData.length = 0;
  h.rooms.calls.deleteRoom.length = 0;
});

const api = async (method: string, path: string, body?: unknown, key = A.apiKey) => {
  const res = await h.app.request(path, {
    method, headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json().catch(() => undefined) as any;
  expect(res.status, `${method} ${path} ${JSON.stringify(json)}`).toBeLessThan(300);
  return json;
};

/** Tenant A: a live webinar with an offer shown, an open poll, a chat message, two registrants with drafts (one approved), a webhook and a second key; a second live webinar without a poll and a scheduled one. */
async function fixture(): Promise<Fixture> {
  const page = { hosts: [{ name: 'Hanna Host' }], ctas: [{ key: 'book-demo', label: 'Book a demo', url: 'https://example.com/demo' }] };
  const mk = async () => (await api('POST', '/v1/webinars', { title: 'Guarded', starts_at: '2026-12-20T15:00:00Z', duration_min: 45, max_viewers: 50, emails_enabled: true, page })).id as string;
  const w = await mk(), w2 = await mk(), w3 = await mk();
  await h.sql`update webinars set status = 'live' where id in ${h.sql([w, w2])}`;
  const email = 'ann@x.example';
  const reg = (await api('POST', `/v1/webinars/${w}/registrations`, { email, name: 'Ann' })).id as string;
  const reg2 = (await api('POST', `/v1/webinars/${w}/registrations`, { email: 'bo@x.example', name: 'Bo' })).id as string;
  await api('PUT', `/v1/registrations/${reg}/followup`, { subject: 'Thanks Ann', body: 'Here is the demo link.' });
  await api('POST', `/v1/registrations/${reg}/followup/approve`, {});
  await api('PUT', `/v1/registrations/${reg2}/followup`, { subject: 'Thanks Bo', body: 'Sorry we missed you.' });
  const event = (await api('POST', `/v1/webinars/${w}/live/chat`, { text: 'Welcome everyone' })).id as number;
  await api('POST', `/v1/webinars/${w}/live/offer`, { cta_key: 'book-demo' });
  const poll = (await api('POST', `/v1/webinars/${w}/live/polls`, { question: 'Team size?', options: ['1-5', '6+'] })).poll_id as string;
  const hook = (await api('POST', '/v1/webhooks', { url: 'https://hooks.example.com/wc', events: ['registration.created'] })).id as string;
  const key = (await api('POST', '/v1/keys', { label: 'spare', scope: 'read' })).id as string;
  // An ended webinar with an approved draft: follow-ups can only be sent after the end.
  const w4 = await mk();
  const reg4 = (await api('POST', `/v1/webinars/${w4}/registrations`, { email: 'cy@ended.example', name: 'Cy' })).id as string;
  await api('PUT', `/v1/registrations/${reg4}/followup`, { subject: 'Thanks Cy', body: 'Here is the recording.' });
  await api('POST', `/v1/registrations/${reg4}/followup/approve`, {});
  await h.sql`update webinars set status = 'ended', ended_at = now() where id = ${w4}`;
  h.rooms.participants.set(`${A.tenantId}:${w}`, [{ identity: 'host:1' }]);
  return { w, w2, w3, w4, reg, reg2, email, event, poll, hook, key };
}

/** Valid arguments for every tool against the fixture; a new tool without an entry fails the coverage test below. */
const argsFor = (f: Fixture): Record<string, Record<string, unknown>> => ({
  list_webinars: {},
  get_webinar: { webinar_id: f.w },
  create_webinar: { title: 'New one', starts_at: '2026-12-22T15:00:00Z', duration_min: 30, max_viewers: 10 },
  update_webinar: { webinar_id: f.w, title: 'Renamed' },
  reschedule_webinar: { webinar_id: f.w, starts_at: '2026-12-21T15:00:00Z' },
  duplicate_webinar: { webinar_id: f.w, starts_at: '2026-12-28T15:00:00Z' },
  end_webinar: { webinar_id: f.w },
  delete_webinar: { webinar_id: f.w3 }, // a live webinar must be ended first
  get_page: { webinar_id: f.w },
  update_page: { webinar_id: f.w, subtitle: 'Changed' },
  list_registrants: { webinar_id: f.w },
  register_attendee: { webinar_id: f.w, email: 'cy@x.example', name: 'Cy' },
  import_registrants: { webinar_id: f.w, rows: [{ email: 'dee@x.example', name: 'Dee' }] },
  export_registrants: { webinar_id: f.w },
  delete_registration: { registration_id: f.reg },
  erase_contact: { email: f.email },
  get_report: { webinar_id: f.w },
  get_funnel: { webinar_id: f.w },
  list_recordings: { webinar_id: f.w },
  get_recording_download: { webinar_id: f.w },
  get_email_texts: { webinar_id: f.w },
  update_email_texts: { webinar_id: f.w, confirmation: { subject: 'You are in' } },
  send_test_email: { webinar_id: f.w, kind: 'confirmation' },
  get_call_list: { webinar_id: f.w },
  get_lead_context: { registration_id: f.reg },
  draft_followup: { registration_id: f.reg2, subject: 'New subject', body: 'New body' },
  approve_followup: { registration_id: f.reg2 },
  send_followup: { webinar_id: f.w4 },
  watch_live: { webinar_id: f.w, wait: 0 },
  get_chat_history: { webinar_id: f.w },
  post_chat: { webinar_id: f.w, text: 'Hello from the agent' },
  show_offer: { webinar_id: f.w2, cta_key: 'book-demo' },
  hide_offer: { webinar_id: f.w },
  pin_message: { webinar_id: f.w, event_id: f.event },
  start_poll: { webinar_id: f.w2, question: 'Ready?', options: ['yes', 'no'] },
  end_poll: { webinar_id: f.w, poll_id: f.poll },
  notify_host: { webinar_id: f.w, text: 'Ann asked about pricing' },
  list_webhooks: {},
  create_webhook: { url: 'https://hooks.example.com/other', events: ['webinar.live'] },
  delete_webhook: { webhook_id: f.hook },
  list_keys: {},
  create_key: { label: 'agent', scope: 'read' },
  revoke_key: { key_id: f.key },
  get_audit_log: { key_id: f.key },
  get_account: {},
  update_account: { assistant_name: 'Robo' },
  get_billing_portal_link: {},
  get_health: {},
});

/** Every table as JSON, minus the ones a refused or dry-run call writes on purpose (audit) or that only track key use. */
async function snapshot(): Promise<Record<string, unknown>> {
  const tables = await h.sql<{ name: string }[]>`
    select table_name as name from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE'
    and table_name not in ('audit_log', 'idempotency_keys') order by table_name`;
  const out: Record<string, unknown> = {};
  for (const { name } of tables) {
    const rows = await h.sql.unsafe(`select * from "${name}"`);
    out[name] = rows.map((r) => {
      const { last_used_at: _ignored, ...rest } = r as Record<string, unknown>;
      return JSON.stringify(rest);
    }).sort();
  }
  return out;
}

const keyWith = async (scope: Scope) => {
  const k = mintKey('test');
  await insertKey(h.sql, A.tenantId, k, 'test');
  await h.sql`update api_keys set scope = ${scope} where key_hint = ${k.slice(-4)} and tenant_id = ${A.tenantId}`;
  return k;
};
const lower: Record<Scope, Scope | null> = { read: null, write: 'read', admin: 'write' };
const writeTools = TOOLS.filter((t) => t.kind === 'write');

describe('tool table', () => {
  it('every tool has arguments in this test (new tools must be added to the guards)', () => {
    const args = argsFor(fx);
    expect(TOOLS.map((t) => t.name).filter((n) => !(n in args))).toEqual([]);
  });

  it('each tool scope equals the scope src/scopes.ts enforces on its route, and only write routes are write tools', () => {
    for (const t of TOOLS) {
      expect(ROUTE_SCOPES[t.rest], t.name).toBe(t.scope);
      expect(t.kind === 'write', t.name).toBe(!t.rest.startsWith('GET '));
    }
  });
});

describe('scope enforcement for every write tool', () => {
  it('a key one scope too low gets insufficient_scope from the API even when the tool is listed, and nothing changes', async () => {
    const keys = { read: await keyWith('read'), write: await keyWith('write') };
    // No scope filter on the server: the tool is visible, so the refusal must come from the API itself.
    const clients = { read: await h.connect(keys.read), write: await h.connect(keys.write) };
    const args = argsFor(fx);
    const before = await snapshot();
    for (const t of writeTools) {
      const low = lower[t.scope]!;
      const out = await h.tool(clients[low as 'read' | 'write'], t.name, { ...args[t.name], ...(t.destructive ? { confirm: true } : {}) });
      expect(out, `${t.name} with a ${low} key`).toMatchObject({ result: 'error', error_code: 'insufficient_scope' });
    }
    expect(await snapshot()).toEqual(before);
    expect(h.rooms.calls.sendData).toEqual([]);
    expect(h.rooms.calls.deleteRoom).toEqual([]);
  });

  it('read tools work with a read key', async () => {
    const c = await h.connect(await keyWith('read'));
    const args = argsFor(fx);
    for (const t of TOOLS.filter((x) => x.kind === 'read')) {
      const out = await h.tool(c, t.name, args[t.name]);
      // The fixture has no recording: the read key passed the scope check when the answer is not_found.
      if (t.name === 'get_recording_download') { expect(out.error_code, t.name).toBe('not_found'); continue; }
      expect(out.result, `${t.name}: ${out.error_code} ${out.message}`).toBe('ok');
    }
  });
});

describe('tenant isolation for every tool that takes an id', () => {
  const ID_FIELDS = ['webinar_id', 'registration_id', 'webhook_id', 'key_id', 'poll_id'];
  const withIds = TOOLS.filter((t) => Object.keys(t.inputSchema).some((k) => ID_FIELDS.includes(k)));

  it('covers every live, follow-up, webhook and key tool', () => {
    const names = withIds.map((t) => t.name);
    for (const n of ['watch_live', 'get_chat_history', 'post_chat', 'show_offer', 'hide_offer', 'pin_message', 'start_poll', 'end_poll',
      'notify_host', 'get_call_list', 'get_lead_context', 'draft_followup', 'approve_followup', 'send_followup', 'send_test_email',
      'delete_webhook', 'revoke_key']) expect(names).toContain(n);
  });

  it('tenant B (admin key) gets not_found with tenant A ids and changes nothing of A; no LiveKit call', async () => {
    const b = await h.connect(B.apiKey);
    const args = argsFor(fx);
    const before = await snapshot();
    for (const t of withIds) {
      const out = await h.tool(b, t.name, { ...args[t.name], ...(t.destructive ? { confirm: true } : {}) });
      // get_audit_log takes key_id as a filter: A's key id just matches none of B's rows.
      if (t.name === 'get_audit_log') expect(out.data.data, t.name).toEqual([]);
      else expect(out, t.name).toMatchObject({ result: 'error', error_code: 'not_found' });
    }
    expect(await snapshot()).toEqual(before);
    expect(h.rooms.calls.sendData).toEqual([]);
    expect(h.rooms.calls.deleteRoom).toEqual([]);
    expect(h.rooms.calls.listParticipants).toEqual([]);
  });

  it('tenant B erasing A\'s contact email erases nothing of A', async () => {
    const before = await snapshot();
    const out = await h.tool(await h.connect(B.apiKey), 'erase_contact', { email: fx.email, confirm: true });
    expect(out.result).toBe('ok');
    expect(await snapshot()).toEqual(before);
  });

  it('tenant B lists none of A\'s webhooks, keys, audit rows or webinars', async () => {
    const b = await h.connect(B.apiKey);
    const hooks = (await h.tool(b, 'list_webhooks')).data;
    expect(JSON.stringify(hooks)).not.toContain(fx.hook);
    const keys = (await h.tool(b, 'list_keys')).data;
    expect(JSON.stringify(keys)).not.toContain(fx.key);
    const audit = (await h.tool(b, 'get_audit_log')).data;
    expect(JSON.stringify(audit)).not.toContain(fx.w);
    expect(JSON.stringify((await h.tool(b, 'list_webinars')).data)).not.toContain(fx.w);
  });
});

describe('dry_run on every write tool', () => {
  it('answers dry_run true with the would-be result and leaves every table, LiveKit and the outbox unchanged', async () => {
    const c = await h.connect(A.apiKey);
    const args = argsFor(fx);
    const before = await snapshot();
    for (const t of writeTools) {
      const out = await h.tool(c, t.name, { ...args[t.name], dry_run: true });
      if (t.name === 'get_billing_portal_link') {
        expect(out, t.name).toMatchObject({ result: 'error', error_code: 'dry_run_unsupported' });
        continue;
      }
      expect(out, `${t.name}: ${out.error_code} ${out.message}`).toMatchObject({ result: 'ok', dry_run: true });
      expect(out.status, t.name).toBeGreaterThanOrEqual(200);
      expect(out.status, t.name).toBeLessThan(300);
    }
    expect(await snapshot()).toEqual(before);
    expect(h.rooms.calls.sendData).toEqual([]);
    expect(h.rooms.calls.deleteRoom).toEqual([]);
  });

  it('every dry run is audited as a dry run with the tool name', async () => {
    const c = await h.connect(A.apiKey);
    const args = argsFor(fx);
    await h.sql`delete from audit_log`;
    for (const t of writeTools) await h.tool(c, t.name, { ...args[t.name], dry_run: true });
    const rows = await h.sql<{ tool: string; dry_run: boolean }[]>`select tool, dry_run from audit_log where tenant_id = ${A.tenantId}`;
    const dry = new Set(rows.filter((r) => r.dry_run).map((r) => r.tool));
    for (const t of writeTools.filter((x) => x.name !== 'get_billing_portal_link')) expect(dry.has(t.name), t.name).toBe(true);
  });
});

describe('idempotency_key through MCP', () => {
  it('a retried create_webinar with the same key returns the first answer and stores one webinar', async () => {
    const c = await h.connect(A.apiKey);
    const args = { ...argsFor(fx).create_webinar, idempotency_key: 'retry-1' };
    const first = await h.tool(c, 'create_webinar', args);
    const second = await h.tool(c, 'create_webinar', args);
    expect(first.result).toBe('ok');
    expect(second.data.id).toBe(first.data.id);
    expect((await h.sql`select count(*)::int as n from webinars where title = 'New one'`)[0]!.n).toBe(1);
  });

  it('the same key with other arguments is idempotency_conflict; another tenant may use the same key', async () => {
    const c = await h.connect(A.apiKey);
    await h.tool(c, 'post_chat', { webinar_id: fx.w, text: 'once', idempotency_key: 'k-1' });
    expect(await h.tool(c, 'post_chat', { webinar_id: fx.w, text: 'twice', idempotency_key: 'k-1' }))
      .toMatchObject({ result: 'error', error_code: 'idempotency_conflict' });
    const b = await h.connect(B.apiKey);
    expect((await h.tool(b, 'create_webinar', { ...argsFor(fx).create_webinar, idempotency_key: 'k-1' })).result).toBe('ok');
  });

  it('a replayed post_chat relays to LiveKit only once', async () => {
    const c = await h.connect(A.apiKey);
    const args = { webinar_id: fx.w, text: 'only once', idempotency_key: 'chat-1' };
    await h.tool(c, 'post_chat', args);
    await h.tool(c, 'post_chat', args);
    expect(h.rooms.calls.sendData.filter((s) => (s.data as { text?: string }).text === 'only once')).toHaveLength(1);
  });
});
