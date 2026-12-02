// Review fixes, group A (code-review.md, security-review.md): idempotency (security H1, code M2, M9, L10), dry-run
// credentials (security L2), registrant tokens for read keys (code M5) and the MCP error code enum (code L9).
// OAuth items (security M1, L3, L4, L6, code L11) are in test/oauth.test.ts.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { hashKey, mintKey } from '../src/keys.js';
import { ERROR_CODES } from '../src/mcp/tool.js';
import type { Scope } from '../src/scopes.js';
import { startMcpApp } from './helpers/mcp.js';

let onDeleteRoom: (() => Promise<void>) | undefined;
let t: Awaited<ReturnType<typeof startMcpApp>>;
let admin: string, tenantId: string;

beforeAll(async () => {
  t = await startMcpApp({ deps: { rooms: { deleteRoom: async () => { await onDeleteRoom?.(); } } } });
});
afterAll(async () => t.stop());
beforeEach(async () => {
  await t.reset();
  onDeleteRoom = undefined;
  ({ apiKey: admin, tenantId } = await t.tenant('Acme', 'live'));
});

const call = (method: string, path: string, body?: unknown, auth = admin, headers: Record<string, string> = {}) =>
  t.app.request(path, {
    method, body: body === undefined ? undefined : JSON.stringify(body),
    headers: { Authorization: `Bearer ${auth}`, 'Content-Type': 'application/json', ...headers },
  });
const keyWith = async (scope: Scope, mode: 'live' | 'test' = 'live') => {
  const k = mintKey(mode);
  await t.sql`insert into api_keys (tenant_id, mode, scope, key_hash, key_hint) values (${tenantId}, ${mode}, ${scope}, ${hashKey(k)}, ${k.slice(-4)})`;
  return k;
};
const WEBINAR = { title: 'Close more deals', starts_at: '2026-12-03T15:00:00Z', duration_min: 60, max_viewers: 30 };
const idem = (key: string) => ({ 'Idempotency-Key': key });

describe('Idempotency-Key store (security H1, code M2, M9)', () => {
  it('never stores a created API key; a replay answers it as null and names the redacted field', async () => {
    const first = await call('POST', '/v1/keys', { label: 'bot', scope: 'read' }, admin, idem('mint-1'));
    expect(first.status).toBe(201);
    const key = ((await first.json()) as { api_key: string }).api_key;
    expect(key).toMatch(/^wc_live_/);
    const [row] = await t.sql<{ body: unknown; redacted: string[] }[]>`select body, redacted from idempotency_keys where key = 'mint-1'`;
    expect(JSON.stringify(row!.body)).not.toContain(key);
    expect(row!.redacted).toEqual(['api_key']);
    const again = await call('POST', '/v1/keys', { label: 'bot', scope: 'read' }, admin, idem('mint-1'));
    expect(again.status).toBe(201);
    expect(again.headers.get('Idempotent-Replayed')).toBe('true');
    expect(await again.json()).toMatchObject({ api_key: null, redacted_on_replay: ['api_key'], scope: 'read' });
    expect((await t.sql`select count(*)::int as n from api_keys where label = 'bot'`)[0]!.n).toBe(1);
  });

  it('never stores a webhook secret', async () => {
    const res = await call('POST', '/v1/webhooks', { url: 'https://hook.example/x', events: ['registration.created'] }, admin, idem('hook-1'));
    expect(res.status).toBe(201);
    const secret = ((await res.json()) as { secret: string }).secret;
    expect(secret.length).toBeGreaterThan(10);
    const [row] = await t.sql<{ body: unknown }[]>`select body from idempotency_keys where key = 'hook-1'`;
    expect(JSON.stringify(row!.body)).not.toContain(secret);
  });

  it('a replay is bound to the calling key: another key of the same tenant (a test key here) gets 409, not the answer', async () => {
    expect((await call('POST', '/v1/keys', { mode: 'live', scope: 'admin' }, admin, idem('create-live-admin'))).status).toBe(201);
    const testAdmin = await keyWith('admin', 'test');
    const other = await call('POST', '/v1/keys', { mode: 'live', scope: 'admin' }, testAdmin, idem('create-live-admin'));
    expect(other.status).toBe(409);
    expect(((await other.json()) as any).error.code).toBe('idempotency_conflict');
    // The same key replays as before.
    expect((await call('POST', '/v1/keys', { mode: 'live', scope: 'admin' }, admin, idem('create-live-admin'))).headers.get('Idempotent-Replayed')).toBe('true');
  });

  it('does not store 409 (or 429): a retry with the same key runs again once the state allows it', async () => {
    const w = (await (await call('POST', '/v1/webinars', WEBINAR)).json()) as { id: string };
    await t.sql`update webinars set status = 'live' where id = ${w.id}`;
    const live = await call('DELETE', `/v1/webinars/${w.id}`, undefined, admin, idem('del-1'));
    expect(live.status).toBe(409);
    expect(await t.sql`select 1 from idempotency_keys where key = 'del-1'`).toHaveLength(0);
    await t.sql`update webinars set status = 'ended' where id = ${w.id}`;
    const ok = await call('DELETE', `/v1/webinars/${w.id}`, undefined, admin, idem('del-1'));
    expect(ok.status).toBe(200);
    expect(ok.headers.get('Idempotent-Replayed')).toBeNull();
  });

  it('still stores a deterministic 4xx (400) and replays it', async () => {
    expect((await call('POST', '/v1/webinars', { title: '' }, admin, idem('bad-1'))).status).toBe(400);
    const again = await call('POST', '/v1/webinars', { title: '' }, admin, idem('bad-1'));
    expect(again.status).toBe(400);
    expect(again.headers.get('Idempotent-Replayed')).toBe('true');
  });

  it('a request whose claim was taken over (after 5 min) neither stores its answer nor deletes the new claim', async () => {
    const w = (await (await call('POST', '/v1/webinars', WEBINAR)).json()) as { id: string };
    // While the first request runs, a retry takes the key over (as after 5 minutes); then the first one fails (5xx).
    onDeleteRoom = async () => {
      await t.sql`update idempotency_keys set claim = gen_random_uuid(), created_at = now() where key = 'end-1'`;
      throw Object.assign(new Error('livekit down'), { status: 503 });
    };
    const res = await call('POST', `/v1/webinars/${w.id}/end`, undefined, admin, idem('end-1'));
    expect(res.status).toBeGreaterThanOrEqual(500);
    const rows = await t.sql<{ status: number | null }[]>`select status from idempotency_keys where key = 'end-1'`;
    expect(rows).toEqual([{ status: null }]); // the taker's claim is still there, untouched

    // Same race, but the first request succeeds: its answer is not written over the taker's claim.
    onDeleteRoom = async () => { await t.sql`update idempotency_keys set claim = gen_random_uuid(), created_at = now() where key = 'end-2'`; };
    expect((await call('POST', `/v1/webinars/${w.id}/end`, undefined, admin, idem('end-2'))).status).toBe(200);
    expect(await t.sql`select status from idempotency_keys where key = 'end-2'`).toEqual([{ status: null }]);
  });
});

describe('dry runs hand out no credential (security L2)', () => {
  it('create_key, create_webhook and a host join answer a placeholder', async () => {
    const k = (await (await call('POST', '/v1/keys?dry_run=true', { label: 'x' })).json()) as any;
    expect(k).toMatchObject({ dry_run: true, status: 201, result: { api_key: 'dry_run_placeholder' } });
    const h = (await (await call('POST', '/v1/webhooks?dry_run=true', { url: 'https://hook.example/x', events: ['registration.created'] })).json()) as any;
    expect(h).toMatchObject({ dry_run: true, status: 201, result: { secret: 'dry_run_placeholder' } });
    const w = (await (await call('POST', '/v1/webinars', WEBINAR)).json()) as { id: string };
    const j = (await (await call('POST', `/v1/webinars/${w.id}/join?dry_run=true`, { role: 'host' })).json()) as any;
    expect(j).toMatchObject({ dry_run: true, result: { token: 'dry_run_placeholder', role: 'host' } });
    // Through MCP too.
    const c = await t.connect(admin);
    expect((await t.tool(c, 'create_key', { label: 'y', dry_run: true })).data).toMatchObject({ api_key: 'dry_run_placeholder' });
  });
});

describe('registrant tokens (code M5)', () => {
  it('a read key lists registrants without join_token and unsub_token; write and admin keep them', async () => {
    const w = (await (await call('POST', '/v1/webinars', WEBINAR)).json()) as { id: string };
    expect((await call('POST', `/v1/webinars/${w.id}/registrations`, { email: 'ann@x.example', name: 'Ann' })).status).toBe(201);
    const list = async (key: string) => ((await (await call('GET', `/v1/webinars/${w.id}/registrations`, undefined, key)).json()) as any).data[0];
    const read = await list(await keyWith('read'));
    expect(read).toMatchObject({ email: 'ann@x.example' });
    expect(read).not.toHaveProperty('join_token');
    expect(read).not.toHaveProperty('unsub_token');
    for (const key of [await keyWith('write'), admin]) {
      const r = await list(key);
      expect(r.join_token).toMatch(/^[0-9a-f-]{36}$/);
      expect(r).toHaveProperty('unsub_token');
    }
  });
});

describe('MCP error codes (code L9)', () => {
  // Codes only answered outside /v1 (host app pages, public pages and embed, the viewer's live endpoints, inbound
  // webhooks and the checkout claim), so no tool can get them.
  const NOT_V1 = new Set([
    'already_answered', 'host_only', 'viewer_only', 'already_claimed', 'claim_expired', 'csrf_failed',
    'daily_cap', 'plan_unavailable', 'origin_not_allowed', 'webinar_unavailable', 'invalid_signature', 'webhook_not_configured',
    'receiving_not_configured', 'fetch_failed',
  ]);
  const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true })
    .flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : e.name.endsWith('.ts') ? [join(dir, e.name)] : []));

  it('every error code in src/ is in ERROR_CODES or answered only outside /v1', () => {
    const codes = new Set<string>();
    for (const f of walk('src')) {
      for (const m of readFileSync(f, 'utf8').matchAll(/\berr\(c, \d{3}, '([a-z_]+)'/g)) codes.add(m[1]!);
    }
    expect(codes.size).toBeGreaterThan(30);
    const missing = [...codes].filter((c) => !(ERROR_CODES as readonly string[]).includes(c) && !NOT_V1.has(c));
    expect(missing).toEqual([]);
    // The exclusions are real codes, not stale entries.
    expect([...NOT_V1].filter((c) => !codes.has(c))).toEqual([]);
  });
});

describe('erasure of stored Idempotency-Key answers (code L10)', () => {
  it('matches the email or id as a JSON value, not as a substring of the raw body', async () => {
    const w = (await (await call('POST', '/v1/webinars', WEBINAR)).json()) as { id: string };
    const reg = (await (await call('POST', `/v1/webinars/${w.id}/registrations`, { email: 'ann@x.example', name: 'Ann' }, admin, idem('reg-ann'))).json()) as { id: string };
    // Another body that merely contains the address as part of a longer string stays.
    await t.sql`insert into idempotency_keys (tenant_id, key, fingerprint, status, body)
                values (${tenantId}, 'other', 'f', 201, ${t.sql.json({ note: 'joann@x.example.org' })})`;
    const res = await call('POST', '/v1/contacts/erase', { email: 'ann@x.example' });
    expect(res.status).toBe(200);
    expect(reg.id).toBeTruthy();
    expect((await t.sql<{ key: string }[]>`select key from idempotency_keys where tenant_id = ${tenantId} order by key`).map((r) => r.key))
      .not.toContain('reg-ann');
    expect(await t.sql`select 1 from idempotency_keys where key = 'other'`).toHaveLength(1);
  });
});
