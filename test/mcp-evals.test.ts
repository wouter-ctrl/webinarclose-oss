// Runs every case of test/mcp-evals.json through a real MCP client (createMcpServer over an in-memory transport, its
// HTTP calls going into the app on PGlite; LiveKit is the recording mock). Each case gets a fresh fixture, so cases
// never depend on each other. The server is not filtered by scope here: a read or write key calling a tool above its
// scope gets the API's own insufficient_scope answer, the check that also guards REST and a stale tool list.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { hashKey, insertKey, mintKey } from '../src/keys.js';
import { ERROR_CODES } from '../src/mcp/tool.js';
import { TOOLS } from '../src/mcp/tools/index.js';
import { ROUTE_SCOPES } from '../src/scopes.js';
import { startMcpApp, type ToolOut } from './helpers/mcp.js';

type Step = {
  tool: string; args?: Record<string, unknown>; result: 'ok' | 'error'; error_code?: string;
  expect?: Record<string, unknown>; // partial match on the structured output ({result, data, dry_run, changes, ...})
  save?: Record<string, string>; // NAME -> dotted path in the output; later steps use {NAME}
  key?: 'read' | 'write' | 'admin';
};
type Case = Partial<Step> & { name: string; task?: string; key?: Step['key']; steps?: Step[] };
const FILE = JSON.parse(readFileSync('test/mcp-evals.json', 'utf8')) as { about: string; cases: Case[] };

let env: Awaited<ReturnType<typeof startMcpApp>>;
const keys = { admin: '', write: '', read: '' };
let vars: Record<string, unknown> = {};

beforeAll(async () => { env = await startMcpApp(); });
afterAll(async () => env.stop());

const api = async (method: string, path: string, body?: unknown, key = keys.admin) => {
  const res = await env.app.request(path, {
    method, headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json() as any;
  if (res.status >= 300) throw new Error(`fixture ${method} ${path}: ${res.status} ${JSON.stringify(json)}`);
  return json;
};

/**
 * Fixture (see "about" in the JSON): tenant A with an admin, a write and a read key and an account email; webinar {W}
 * (scheduled) with {REG}; {LIVE} (live, CTA book-demo) with Ann; {ENDED} (45 min, ended) where Ann watched 41 min,
 * clicked book-demo and asked about the price ({ANN}), Bob watched 10 min and Cy did not show; tenant B with {OTHER}
 * and {OTHER_REG}.
 */
beforeEach(async () => {
  await env.reset();
  const a = await env.tenant('Acme');
  keys.admin = a.apiKey;
  await env.sql`update tenants set billing_email = 'owner@acme.example' where id = ${a.tenantId}`;
  for (const scope of ['write', 'read'] as const) {
    keys[scope] = mintKey('test');
    await insertKey(env.sql, a.tenantId, keys[scope], 'test');
    await env.sql`update api_keys set scope = ${scope} where key_hash = ${hashKey(keys[scope])}`;
  }
  const b = await env.tenant('Other');
  const page = { hosts: [{ name: 'Hanna Host' }], ctas: [{ key: 'book-demo', label: 'Book a demo', url: 'https://example.com/demo' }] };
  const mk = (title: string, key = keys.admin, extra: Record<string, unknown> = {}) =>
    api('POST', '/v1/webinars', { title, starts_at: '2030-12-01T15:00:00Z', duration_min: 45, max_viewers: 50, ...extra }, key);
  const reg = (w: string, email: string, name: string, key = keys.admin) => api('POST', `/v1/webinars/${w}/registrations`, { email, name }, key);
  const W = (await mk('W')).id as string;
  const OTHER = (await mk('B only', b.apiKey)).id as string;
  const LIVE = (await mk('Live demo', keys.admin, { page })).id as string;
  const ENDED = (await mk('Close more deals', keys.admin, { page })).id as string;
  const REG = (await reg(W, 'reg@example.com', 'Reg')).id as string;
  const OTHER_REG = (await reg(OTHER, 'reg@example.com', 'Reg', b.apiKey)).id as string;
  const LIVE_ANN = (await reg(LIVE, 'ann@example.com', 'Ann de Vries')).id as string;
  const ann = (await reg(ENDED, 'ann@example.com', 'Ann de Vries')).id as string;
  const bob = (await reg(ENDED, 'bob@example.com', 'Bob Jansen')).id as string;
  await reg(ENDED, 'cy@example.com', 'Cy Peters');
  await env.sql`update webinars set status = 'live' where id = ${LIVE}`;
  const start = new Date(Date.now() - 2 * 3_600_000);
  const at = (min: number) => new Date(start.getTime() + min * 60_000);
  await env.sql`update webinars set starts_at = ${start}, status = 'ended' where id = ${ENDED}`;
  await env.sql`insert into attendance (tenant_id, webinar_id, registration_id, joined_at, left_at) values
    (${a.tenantId}, ${ENDED}, ${ann}, ${at(0)}, ${at(41)}), (${a.tenantId}, ${ENDED}, ${bob}, ${at(0)}, ${at(10)})`;
  await env.sql`insert into funnel_events (tenant_id, webinar_id, registration_id, type, data, created_at)
    values (${a.tenantId}, ${ENDED}, ${ann}, 'cta_click', ${env.sql.json({ cta: 'book-demo' })}, ${at(30)})`;
  await env.sql`insert into live_events (tenant_id, webinar_id, registration_id, type, actor, data, created_at)
    values (${a.tenantId}, ${ENDED}, ${ann}, 'chat.message', 'viewer', ${env.sql.json({ text: 'What does it cost for a team of 10?', name: 'Ann de Vries', role: 'viewer', hidden: false })}, ${at(20)})`;
  vars = { W, OTHER, REG, OTHER_REG, LIVE, LIVE_ANN, ENDED, ANN: ann, BOB: bob };
});

/** "{NAME}" as a whole string keeps the saved value's type (numbers stay numbers); inside a longer string it is text. */
const fill = (v: unknown): unknown => {
  if (typeof v === 'string') {
    const whole = v.match(/^\{([A-Z_]+)\}$/);
    if (whole && whole[1]! in vars) return vars[whole[1]!];
    return v.replace(/\{([A-Z_]+)\}/g, (m, n: string) => (n in vars ? String(vars[n]) : m));
  }
  if (Array.isArray(v)) return v.map(fill);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fill(x)]));
  return v;
};
/**
 * Structured output of a tool call. Arguments that fail the tool's input schema never reach the tool: the MCP SDK
 * answers isError with text "Input validation error: ..." and no structured content; that counts as invalid_request.
 */
const call = async (client: Awaited<ReturnType<typeof env.connect>>, name: string, args: Record<string, unknown>): Promise<ToolOut> => {
  const res = await client.callTool({ name, arguments: args });
  if (res.structuredContent) return res.structuredContent as ToolOut;
  const text = (res.content as { text?: string }[])[0]?.text ?? '';
  expect(text, `${name}: an error without structured content must be the SDK input check`).toMatch(/Input validation error/);
  return { result: 'error', error_code: 'invalid_request', message: text };
};
const pick = (o: unknown, path: string) => path.split('.').reduce<any>((x, k) => (x == null ? x : x[k]), o);

describe('MCP eval set (test/mcp-evals.json)', () => {
  it('is well formed: unique names, known tools and error codes, every tool covered', () => {
    expect(FILE.cases.length).toBeGreaterThanOrEqual(40);
    expect(new Set(FILE.cases.map((c) => c.name)).size).toBe(FILE.cases.length);
    const names = new Set(TOOLS.map((t) => t.name));
    const used = new Set<string>();
    for (const c of FILE.cases) {
      for (const s of c.steps ?? [c as Step]) {
        expect(names.has(s.tool!), `${c.name}: unknown tool ${s.tool}`).toBe(true);
        used.add(s.tool!);
        expect(['ok', 'error'], c.name).toContain(s.result);
        if (s.error_code) expect(ERROR_CODES, c.name).toContain(s.error_code);
        expect(s.result === 'error', `${c.name}: error steps need an error_code`).toBe(Boolean(s.error_code));
      }
    }
    expect([...names].filter((n) => !used.has(n)), 'tools without an eval case').toEqual([]);
  });

  for (const c of FILE.cases) {
    it(c.name, async () => {
      const clients: Record<string, Awaited<ReturnType<typeof env.connect>>> = {};
      const client = async (k: keyof typeof keys) => (clients[k] ??= await env.connect(keys[k]));
      const steps = c.steps ?? [c as Step];
      for (const [i, s] of steps.entries()) {
        const label = steps.length > 1 ? `${c.name} [step ${i + 1}: ${s.tool}]` : c.name;
        const out = await call(await client(s.key ?? c.key ?? 'admin'), s.tool, fill(s.args ?? {}) as Record<string, unknown>);
        expect(out.result, `${label}: ${JSON.stringify(out).slice(0, 400)}`).toBe(s.result);
        if (s.error_code) expect(out.error_code, `${label}: ${out.message}`).toBe(s.error_code);
        if (s.expect) expect(out, label).toMatchObject(fill(s.expect) as object);
        for (const [name, path] of Object.entries(s.save ?? {})) {
          const v = pick(out, path);
          expect(v, `${label}: nothing at ${path}`).toBeDefined();
          vars[name] = v;
        }
      }
    });
  }
});

// PLAN.md section 2: every /v1 write takes ?dry_run=true and Idempotency-Key and is audited. A dry run of every write
// tool (with an Idempotency-Key) must leave every table as it was, store no idempotency key, call no LiveKit API and
// write exactly one audit row marked dry_run. The REST-only writes are walked the same way over HTTP.
describe('dry run of every write changes nothing', () => {
  const TABLES = ['tenants', 'api_keys', 'webinars', 'registrations', 'attendance', 'funnel_events', 'mail_outbox', 'events',
    'live_events', 'polls', 'poll_answers', 'followup_drafts', 'webhooks', 'webhook_deliveries', 'idempotency_keys',
    'oauth_clients', 'oauth_refresh_tokens', 'app_sessions', 'mail_suppressions', 'recordings'];
  // api_keys.last_used_at moves on use (auth, at most once a minute); everything else must stay byte for byte.
  const snapshot = async () => {
    const out: Record<string, string> = {};
    for (const t of TABLES) {
      const [r] = await env.sql<{ h: string | null; n: number }[]>`
        select md5(string_agg(x::text, '|' order by x::text)) as h, count(*)::int as n
        from (select to_jsonb(t) - 'last_used_at' as x from ${env.sql(t)} t) s`;
      out[t] = `${r!.n}:${r!.h}`;
    }
    return out;
  };
  const audits = async () => env.sql<{ tool: string | null; path: string; dry_run: boolean; status: number }[]>`select tool, path, dry_run, status from audit_log order by id`;
  const livekit = () => JSON.stringify({ s: env.rooms.calls.sendData.length, d: env.rooms.calls.deleteRoom.length });

  it('every MCP write tool', async () => {
    const admin = await env.connect(keys.admin);
    // State some tools need: a chat message to pin, an open poll, a draft to approve, a webhook, a key to revoke.
    const msg = (await env.tool(admin, 'post_chat', { webinar_id: vars.LIVE, text: 'Pin me' })).data.id;
    const poll = (await env.tool(admin, 'start_poll', { webinar_id: vars.LIVE, question: 'Team size?', options: ['1-10', '11+'] })).data.poll_id;
    await env.tool(admin, 'draft_followup', { registration_id: vars.ANN, subject: 'Hi Ann', body: 'Thanks for joining.' });
    const hook = (await env.tool(admin, 'create_webhook', { url: 'https://hooks.example.com/wc', events: ['chat.message'] })).data.id;
    const key = (await env.tool(admin, 'create_key', { label: 'Spare', scope: 'read' })).data.id;
    const args: Record<string, Record<string, unknown>> = {
      create_webinar: { title: 'Dry', starts_at: '2030-12-01T15:00:00Z', duration_min: 30, max_viewers: 10 },
      update_webinar: { webinar_id: vars.W, title: 'Dry title' },
      reschedule_webinar: { webinar_id: vars.W, starts_at: '2030-12-09T15:00:00Z' },
      duplicate_webinar: { webinar_id: vars.W, starts_at: '2031-02-09T15:00:00Z' },
      end_webinar: { webinar_id: vars.LIVE },
      delete_webinar: { webinar_id: vars.W },
      update_page: { webinar_id: vars.W, title: 'Dry page', language: 'nl' },
      register_attendee: { webinar_id: vars.W, email: 'dry@example.com', name: 'Dry' },
      import_registrants: { webinar_id: vars.W, rows: [{ email: 'dry1@example.com', name: 'Dry 1' }, { email: 'reg@example.com', name: 'Reg' }] },
      delete_registration: { registration_id: vars.REG },
      erase_contact: { email: 'ann@example.com' },
      update_email_texts: { webinar_id: vars.W, confirmation: { subject: 'Dry {webinar_title}' } },
      send_test_email: { webinar_id: vars.W, kind: 'reminder_1h' },
      draft_followup: { registration_id: vars.BOB, subject: 'Hi Bob', body: 'Thanks.' },
      approve_followup: { registration_id: vars.ANN },
      send_followup: { webinar_id: vars.ENDED, registration_ids: [vars.ANN] },
      post_chat: { webinar_id: vars.LIVE, text: 'Dry message' },
      show_offer: { webinar_id: vars.LIVE, cta_key: 'book-demo' },
      hide_offer: { webinar_id: vars.LIVE },
      pin_message: { webinar_id: vars.LIVE, event_id: msg },
      start_poll: { webinar_id: vars.ENDED, question: 'Dry?', options: ['a', 'b'] }, // not live: the 409 passes unchanged
      end_poll: { webinar_id: vars.LIVE, poll_id: poll },
      notify_host: { webinar_id: vars.LIVE, text: 'Dry notice' },
      create_webhook: { url: 'https://hooks.example.com/dry', events: ['cta.clicked'] },
      delete_webhook: { webhook_id: hook },
      create_key: { label: 'Dry key', scope: 'read' },
      revoke_key: { key_id: key },
      update_account: { assistant_name: 'Dry' },
      get_billing_portal_link: {},
    };
    const writes = TOOLS.filter((t) => t.kind === 'write').map((t) => t.name);
    expect(Object.keys(args).sort()).toEqual([...writes].sort());
    const refusals: Record<string, string> = { start_poll: 'not_live', get_billing_portal_link: 'dry_run_unsupported' };
    for (const name of writes) {
      const before = await snapshot(), lk = livekit(), auditN = (await audits()).length;
      const out = await call(admin, name, { ...args[name], dry_run: true, idempotency_key: `dry-${name}` });
      if (refusals[name]) expect(out, name).toMatchObject({ result: 'error', error_code: refusals[name] });
      else expect(out, `${name}: ${JSON.stringify(out).slice(0, 300)}`).toMatchObject({ result: 'ok', dry_run: true });
      expect(await snapshot(), `${name} changed the database`).toEqual(before);
      expect(livekit(), `${name} called LiveKit`).toBe(lk);
      const rows = (await audits()).slice(auditN);
      expect(rows.map((r) => [r.tool, r.dry_run]), `${name} audit`).toEqual([[name, refusals[name] !== 'dry_run_unsupported']]);
    }
  });

  it('every write route of the scope table is a tool or walked here over REST', async () => {
    const toolRoutes = new Set(TOOLS.filter((t) => t.kind === 'write').map((t) => t.rest as string));
    const restWrites = Object.keys(ROUTE_SCOPES).filter((r) => !r.startsWith('GET ') && !toolRoutes.has(r)).sort();
    const id = '6f1c2a9e-3b4d-4e5f-8a7b-9c0d1e2f3a4b';
    const calls: Record<string, [string, string, unknown, number, string?]> = {
      'POST /v1/webinars/:id/join': ['POST', `/v1/webinars/${vars.W}/join`, { role: 'host', name: 'Hanna' }, 200],
      'DELETE /v1/tenant': ['DELETE', '/v1/tenant', { confirm: 'DELETE' }, 403, 'live_key_required'], // test key: refused before anything
      'PUT /v1/embed': ['PUT', '/v1/embed', { allowed_origins: ['https://www.example.com'] }, 200],
      'POST /v1/billing/refund': ['POST', '/v1/billing/refund', {}, 400, 'dry_run_unsupported'],
      'POST /v1/billing/agent-addon': ['POST', '/v1/billing/agent-addon', { enabled: true }, 400, 'dry_run_unsupported'],
      'DELETE /v1/oauth/connections/:client_id': ['DELETE', `/v1/oauth/connections/${id}`, undefined, 404, 'not_found'],
      // No bucket in this app: the recording writes answer 503 before anything (test/replays.test.ts dry runs them with one).
      'POST /v1/webinars/:id/recording/start': ['POST', `/v1/webinars/${vars.W}/recording/start`, undefined, 503, 'storage_not_configured'],
      'POST /v1/webinars/:id/recording/stop': ['POST', `/v1/webinars/${vars.W}/recording/stop`, undefined, 503, 'storage_not_configured'],
      'POST /v1/webinars/:id/recordings/upload': ['POST', `/v1/webinars/${vars.W}/recordings/upload`, { content_type: 'video/mp4', size_bytes: 1000 }, 503, 'storage_not_configured'],
      'POST /v1/webinars/:id/recordings/:rid/complete': ['POST', `/v1/webinars/${vars.W}/recordings/${id}/complete`, undefined, 503, 'storage_not_configured'],
      'POST /v1/webinars/:id/presenters': ['POST', `/v1/webinars/${vars.W}/presenters`, { name: 'Sam' }, 200],
      'DELETE /v1/webinars/:id/presenters/:pid': ['DELETE', `/v1/webinars/${vars.W}/presenters/${id}`, undefined, 404, 'not_found'],
      'DELETE /v1/webinars/:id/recordings/:rid': ['DELETE', `/v1/webinars/${vars.W}/recordings/${id}`, undefined, 404, 'not_found'],
      'POST /v1/webinars/:id/replay/send': ['POST', `/v1/webinars/${vars.ENDED}/replay/send`, {}, 409, 'no_recording'],
    };
    expect(restWrites).toEqual(Object.keys(calls).sort());
    for (const [route, [method, path, body, status, code]] of Object.entries(calls)) {
      const before = await snapshot(), auditN = (await audits()).length;
      const res = await env.app.request(`${path}?dry_run=true`, {
        method, headers: { Authorization: `Bearer ${keys.admin}`, 'Content-Type': 'application/json', 'Idempotency-Key': `dry-${method}-${path}` },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const json = await res.json() as any;
      expect(res.status, `${route}: ${JSON.stringify(json)}`).toBe(status);
      if (code) expect(json.error.code, route).toBe(code);
      else expect(json.dry_run, route).toBe(true);
      expect(await snapshot(), `${route} changed the database`).toEqual(before);
      expect((await audits()).slice(auditN).map((r) => r.path), `${route} audit`).toEqual([path]);
    }
  });
});
