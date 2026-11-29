// Dry runs (?dry_run=true) and Idempotency-Key (src/safety.ts, src/dryrun.ts) on single-connection PGlite.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { dryRunFetch, dryRunRooms, dryRunSql, inDryRun, isDryRun } from '../src/dryrun.js';
import { startMcpApp, TEST_CFG } from './helpers/mcp.js';

let t: Awaited<ReturnType<typeof startMcpApp>>;
let key: string, tenantId: string;

beforeAll(async () => { t = await startMcpApp(); });
afterAll(async () => t.stop());
beforeEach(async () => {
  await t.reset();
  ({ apiKey: key, tenantId } = await t.tenant('Acme', 'test'));
});

const call = (method: string, path: string, body?: unknown, auth = key, headers: Record<string, string> = {}, app = t.app) =>
  app.request(path, {
    method, body: body === undefined ? undefined : JSON.stringify(body),
    headers: { Authorization: `Bearer ${auth}`, 'Content-Type': 'application/json', ...headers },
  });
const WEBINAR = { title: 'Close more deals', starts_at: '2026-12-03T15:00:00Z', duration_min: 60, max_viewers: 30 };
const webinar = async (auth = key) => (await (await call('POST', '/v1/webinars', WEBINAR, auth)).json()) as { id: string; title: string };
const count = async (table: string) => (await t.sql.unsafe(`select count(*)::int as n from ${table}`))[0]!.n as number;

describe('?dry_run=true', () => {
  it('create webinar: 200 {dry_run, status 201, result} and nothing is stored', async () => {
    const res = await call('POST', '/v1/webinars?dry_run=true', WEBINAR);
    expect(res.status).toBe(200);
    const body = await res.json() as { dry_run: boolean; status: number; result: { id: string; title: string } };
    expect(body).toMatchObject({ dry_run: true, status: 201, result: { title: 'Close more deals' } });
    expect(body.result.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(await count('webinars')).toBe(0);
  });

  it('patch and delete webinar: the would-be result comes back, the row is unchanged', async () => {
    const w = await webinar();
    const patched = await (await call('PATCH', `/v1/webinars/${w.id}?dry_run=true`, { title: 'New title' })).json();
    expect(patched).toMatchObject({ dry_run: true, status: 200, result: { id: w.id, title: 'New title' } });
    const del = await call('DELETE', `/v1/webinars/${w.id}?dry_run=true`);
    expect(del.status).toBe(200);
    expect((await del.json()).dry_run).toBe(true);
    const [row] = await t.sql`select title from webinars where id = ${w.id}`;
    expect(row).toEqual({ title: 'Close more deals' });
  });

  it('end webinar: no deleteRoom call, the nested sql.begin runs as a savepoint, status stays scheduled', async () => {
    const w = await webinar();
    const res = await (await call('POST', `/v1/webinars/${w.id}/end?dry_run=true`)).json();
    expect(res).toMatchObject({ dry_run: true, status: 200, result: { id: w.id, status: 'ended' } });
    expect(t.rooms.calls.deleteRoom).toEqual([]);
    expect((await t.sql`select status from webinars where id = ${w.id}`)[0]).toEqual({ status: 'scheduled' });
    expect(await count('events')).toBe(0);
    // A real end still calls LiveKit.
    expect((await call('POST', `/v1/webinars/${w.id}/end`)).status).toBe(200);
    expect(t.rooms.calls.deleteRoom).toHaveLength(1);
  });

  it('register attendee: no registration and no outbox row; delete registration (gdpr transaction) keeps it', async () => {
    const w = await webinar();
    const dry = await (await call('POST', `/v1/webinars/${w.id}/registrations?dry_run=true`, { email: 'ann@x.example', name: 'Ann' })).json();
    expect(dry).toMatchObject({ dry_run: true, status: 201, result: { email: 'ann@x.example' } });
    expect(await count('registrations')).toBe(0);
    expect(await count('mail_outbox')).toBe(0);
    const reg = await (await call('POST', `/v1/webinars/${w.id}/registrations`, { email: 'ann@x.example', name: 'Ann' })).json() as { id: string };
    const del = await call('DELETE', `/v1/registrations/${reg.id}?dry_run=true`);
    expect(del.status).toBe(200);
    expect(await count('registrations')).toBe(1);
  });

  it('validation errors and 404s come back unchanged', async () => {
    const bad = await call('POST', '/v1/webinars?dry_run=true', { ...WEBINAR, titel: 'typo' });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toMatchObject({ error: { code: 'invalid_request', details: { unknown_fields: ['titel'] } } });
    const missing = await call('PATCH', '/v1/webinars/00000000-0000-4000-8000-000000000000?dry_run=true', { title: 'x' });
    expect(missing.status).toBe(404);
    expect((await missing.json()).error.code).toBe('not_found');
  });

  it('billing writes answer 400 dry_run_unsupported; dry_run must be true or false', async () => {
    const res = await call('POST', '/v1/billing/portal?dry_run=true');
    expect(res.status).toBe(400);
    expect((await res.json()).error.code).toBe('dry_run_unsupported');
    const yes = await call('POST', '/v1/webinars?dry_run=yes', WEBINAR);
    expect(yes.status).toBe(400);
    expect(await count('webinars')).toBe(0);
    expect((await call('POST', '/v1/webinars?dry_run=false', WEBINAR)).status).toBe(201);
  });

  it('runs next to normal requests on the one PGlite connection without a deadlock', async () => {
    const results = await Promise.all([
      call('POST', '/v1/webinars?dry_run=true', WEBINAR),
      call('POST', '/v1/webinars', WEBINAR),
      call('GET', '/v1/webinars'),
      call('POST', '/v1/webinars?dry_run=true', WEBINAR),
    ]);
    expect(results.map((r) => r.status)).toEqual([200, 201, 200, 200]);
    expect(await count('webinars')).toBe(1);
  });
});

describe('dry-run scope (src/dryrun.ts)', () => {
  it('routes sql to one transaction that is always rolled back, also when fn throws', async () => {
    const sql = dryRunSql(t.sql);
    expect(isDryRun()).toBe(false);
    const inside = await inDryRun(sql, async () => {
      expect(isDryRun()).toBe(true);
      await sql`insert into tenants (name) values ('Ghost')`;
      await sql.begin(async (tx) => { await tx`insert into tenants (name) values ('Ghost 2')`; });
      return (await sql`select count(*)::int as n from tenants where name like 'Ghost%'`)[0]!.n;
    });
    expect(inside).toBe(2);
    await expect(inDryRun(sql, async () => { await sql`insert into tenants (name) values ('Ghost 3')`; throw new Error('boom'); })).rejects.toThrow('boom');
    expect((await t.sql`select count(*)::int as n from tenants where name like 'Ghost%'`)[0]!.n).toBe(0);
  });

  it('refuses queries left running after the scope instead of sending them to the pool', async () => {
    const sql = dryRunSql(t.sql);
    let late: Promise<unknown> | undefined;
    await inDryRun(sql, async () => { late = new Promise((r) => setTimeout(r, 10)).then(() => sql`insert into tenants (name) values ('Late')`); });
    await expect(late).rejects.toThrow();
    expect((await t.sql`select count(*)::int as n from tenants where name = 'Late'`)[0]!.n).toBe(0);
  });

  it('rooms: sendData and deleteRoom are no-ops inside, reads still run; fetch answers 204 without a call', async () => {
    const rooms = dryRunRooms(t.rooms.rooms);
    const seen: string[] = [];
    const f = dryRunFetch((async (u: string) => { seen.push(u); return new Response('ok'); }) as unknown as typeof fetch);
    await inDryRun(dryRunSql(t.sql), async () => {
      await rooms.sendData('r1', new TextEncoder().encode('{"x":1}'), 0 as never);
      await rooms.deleteRoom('r1');
      await rooms.listParticipants('r1');
      expect((await f('https://hook.example/x')).status).toBe(204);
    });
    expect(t.rooms.calls.sendData).toEqual([]);
    expect(t.rooms.calls.deleteRoom).toEqual([]);
    expect(t.rooms.calls.listParticipants).toEqual(['r1']);
    expect(seen).toEqual([]);
    await rooms.sendData('r1', new TextEncoder().encode('{"x":1}'), 0 as never);
    expect(t.rooms.calls.sendData).toHaveLength(1);
    expect((await f('https://hook.example/x')).status).toBe(200);
    expect(seen).toEqual(['https://hook.example/x']);
  });
});

describe('Idempotency-Key', () => {
  const idem = (k: string) => ({ 'Idempotency-Key': k });

  it('replays the first status and body for the same key and body; one webinar only', async () => {
    const first = await call('POST', '/v1/webinars', WEBINAR, key, idem('order-1'));
    expect(first.status).toBe(201);
    const body1 = await first.json();
    const again = await call('POST', '/v1/webinars', WEBINAR, key, idem('order-1'));
    expect(again.status).toBe(201);
    expect(again.headers.get('Idempotent-Replayed')).toBe('true');
    expect(await again.json()).toEqual(body1);
    expect(await count('webinars')).toBe(1);
    const audit = await t.sql`select status, idempotent_replay from audit_log order by id`;
    expect(audit).toEqual([{ status: 201, idempotent_replay: false }, { status: 201, idempotent_replay: true }]);
  });

  it('409 idempotency_conflict for another body, 409 idempotency_in_progress while in flight, 400 for a bad key', async () => {
    await call('POST', '/v1/webinars', WEBINAR, key, idem('k1'));
    const other = await call('POST', '/v1/webinars', { ...WEBINAR, title: 'Other' }, key, idem('k1'));
    expect(other.status).toBe(409);
    expect((await other.json()).error.code).toBe('idempotency_conflict');
    const w = await webinar();
    // A row still in flight (status null) with the same fingerprint: a second call waits for it.
    const fp = await call('PATCH', `/v1/webinars/${w.id}`, { title: 'A' }, key, idem('k3'));
    expect(fp.status).toBe(200);
    await t.sql`update idempotency_keys set status = null, body = null where key = 'k3'`;
    const running = await call('PATCH', `/v1/webinars/${w.id}`, { title: 'A' }, key, idem('k3'));
    expect(running.status).toBe(409);
    expect((await running.json()).error.code).toBe('idempotency_in_progress');
    const bad = await call('POST', '/v1/webinars', WEBINAR, key, idem('has space'));
    expect(bad.status).toBe(400);
  });

  it('4xx answers are stored and replayed; 5xx answers and dry runs are not stored', async () => {
    const bad = await call('POST', '/v1/webinars', { ...WEBINAR, titel: 'x' }, key, idem('k400'));
    expect(bad.status).toBe(400);
    expect((await call('POST', '/v1/webinars', { ...WEBINAR, titel: 'x' }, key, idem('k400'))).headers.get('Idempotent-Replayed')).toBe('true');

    const dry = await call('POST', '/v1/webinars?dry_run=true', WEBINAR, key, idem('kdry'));
    expect(dry.status).toBe(200);
    expect(await t.sql`select key from idempotency_keys where key = 'kdry'`).toEqual([]);
    // After the dry run the same key does the real thing.
    expect((await call('POST', '/v1/webinars', WEBINAR, key, idem('kdry'))).status).toBe(201);

    const broken = createApp(t.sql, TEST_CFG, { rooms: { deleteRoom: async () => { throw new Error('livekit down'); } } });
    const w = await webinar();
    const fail = await call('POST', `/v1/webinars/${w.id}/end`, undefined, key, idem('k500'), broken);
    expect(fail.status).toBe(500);
    expect(await t.sql`select key from idempotency_keys where key = 'k500'`).toEqual([]);
    expect((await call('POST', `/v1/webinars/${w.id}/end`, undefined, key, idem('k500'))).status).toBe(200);
  });

  it('keys are per tenant and expire after 24 h', async () => {
    const b = await t.tenant('Beta', 'test');
    expect((await call('POST', '/v1/webinars', WEBINAR, key, idem('same'))).status).toBe(201);
    const other = await call('POST', '/v1/webinars', { ...WEBINAR, title: 'Beta webinar' }, b.apiKey, idem('same'));
    expect(other.status).toBe(201);
    expect(other.headers.get('Idempotent-Replayed')).toBeNull();
    expect((await other.json()).title).toBe('Beta webinar');

    await t.sql`update idempotency_keys set created_at = now() - interval '25 hours' where tenant_id = ${tenantId}`;
    const later = await call('POST', '/v1/webinars', WEBINAR, key, idem('same'));
    expect(later.status).toBe(201);
    expect(later.headers.get('Idempotent-Replayed')).toBeNull();
    expect((await t.sql`select count(*)::int as n from webinars where tenant_id = ${tenantId}`)[0]!.n).toBe(2);
  });
});
