import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTenant } from '../src/keys.js';
import { AGENT_RETENTION, FIRST_PURGE_MS, purge, startRetention } from '../src/retention.js';
import type { Sql } from '../src/db.js';
import { startDb } from './helpers/pglite.js';

let db: Awaited<ReturnType<typeof startDb>>;
const NOW = new Date('2027-03-01T12:00:00Z');
const daysAgo = (d: number) => new Date(NOW.getTime() - d * 86_400_000);
const ZERO_AGENT = Object.fromEntries(Object.keys(AGENT_RETENTION).map((k) => [k, 0]));
const payload = (regId: string) => ({
  event: 'participant_joined',
  room: { name: 'wc-room' },
  participant: { sid: 'PA_1', identity: `viewer:${regId}`, name: 'Ann Example', metadata: '{"email":"ann@example.com"}', attributes: { a: '1' }, state: 'ACTIVE' },
});

let tenant: string, webinar: string, reg: string;
async function seedTenant(name: string) {
  const { tenantId } = await createTenant(db.sql, name, 'test');
  const [w] = await db.sql<{ id: string }[]>`insert into webinars (tenant_id, title, slug, starts_at, duration_min, max_viewers)
    values (${tenantId}, 'W', ${'w-' + name}, ${NOW}, 30, 10) returning id`;
  const [r] = await db.sql<{ id: string }[]>`insert into registrations (tenant_id, webinar_id, email, name)
    values (${tenantId}, ${w!.id}, ${`ann@${name}.example`}, 'Ann') returning id`;
  return { tenantId, webinarId: w!.id, regId: r!.id };
}
async function event(sourceId: string, createdAt: Date, body: object = payload(reg), t = tenant, w = webinar) {
  await db.sql`insert into events (tenant_id, webinar_id, type, source_id, payload, created_at)
    values (${t}, ${w}, 'participant_joined', ${sourceId}, ${db.sql.json(body as never)}, ${createdAt})`;
}
const eventRows = () => db.sql<{ source_id: string; payload: any }[]>`select source_id, payload from events order by source_id`;

beforeAll(async () => { db = await startDb(); });
afterAll(async () => db.stop());
beforeEach(async () => {
  await db.sql`truncate tenants, events cascade`;
  ({ tenantId: tenant, webinarId: webinar, regId: reg } = await seedTenant('a'));
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('purge: events older than 90 days', () => {
  it('deletes 91 d, keeps 89 d and fresh rows', async () => {
    await event('e91', daysAgo(91));
    await event('e89', daysAgo(89));
    await event('e0', daysAgo(0));
    const r = await purge(db.sql, NOW);
    expect(r.events_deleted).toBe(1);
    expect((await eventRows()).map((e) => e.source_id)).toEqual(['e0', 'e89']);
  });

  it('works through a backlog larger than one batch', async () => {
    for (let i = 0; i < 7; i++) await event(`old${i}`, daysAgo(100 + i));
    await event('keep', daysAgo(10));
    expect((await purge(db.sql, NOW, 3)).events_deleted).toBe(7);
    expect((await eventRows()).map((e) => e.source_id)).toEqual(['keep']);
  });

  it('also deletes old events without a tenant (unmatched webhooks)', async () => {
    await db.sql`insert into events (type, source_id, created_at) values ('room_started', 'orphan', ${daysAgo(95)})`;
    expect((await purge(db.sql, NOW)).events_deleted).toBe(1);
  });
});

describe('purge: participant PII in payloads older than 7 days', () => {
  it('strips name, identity, metadata, attributes, sid, tracks at 8 d; keeps other fields; 6 d untouched', async () => {
    const withTracks = payload(reg);
    (withTracks.participant as Record<string, unknown>).tracks = [{ sid: 'TR_1', name: 'Ann camera' }];
    await event('e8', daysAgo(8), withTracks);
    await event('e6', daysAgo(6));
    const r = await purge(db.sql, NOW);
    expect(r).toMatchObject({ events_deleted: 0, payloads_scrubbed: 1, tenants_erased: 0 });
    const [e6, e8] = await eventRows();
    expect(e8!.payload).toEqual({ event: 'participant_joined', room: { name: 'wc-room' }, participant: { state: 'ACTIVE' } });
    expect(JSON.stringify(e8!.payload)).not.toMatch(/Ann|viewer:|example\.com|PA_1|TR_1/);
    expect(e6!.payload).toEqual(payload(reg));
  });

  it('leaves payloads without a participant alone', async () => {
    await event('room', daysAgo(30), { event: 'room_finished', room: { name: 'wc-room' } });
    expect((await purge(db.sql, NOW)).payloads_scrubbed).toBe(0);
    expect((await eventRows())[0]!.payload).toEqual({ event: 'room_finished', room: { name: 'wc-room' } });
  });

  it('skips a participant that is not an object instead of failing the batch', async () => {
    await event('str', daysAgo(10), { event: 'x', participant: 'viewer:someone' });
    await event('arr', daysAgo(10), { event: 'x', participant: ['name', 'identity'] });
    await event('e8', daysAgo(8));
    expect((await purge(db.sql, NOW)).payloads_scrubbed).toBe(1);
    const rows = await eventRows();
    expect(rows.find((e) => e.source_id === 'str')!.payload.participant).toBe('viewer:someone');
    expect(rows.find((e) => e.source_id === 'e8')!.payload.participant).toEqual({ state: 'ACTIVE' });
  });

  it('scrubs a backlog larger than one batch', async () => {
    for (let i = 0; i < 5; i++) await event(`s${i}`, daysAgo(10 + i));
    expect((await purge(db.sql, NOW, 2)).payloads_scrubbed).toBe(5);
    expect((await eventRows()).every((e) => !('identity' in e.payload.participant))).toBe(true);
  });
});

describe('purge: tenants 30 days after a deletion request', () => {
  async function fill(t: { tenantId: string; webinarId: string; regId: string }) {
    await db.sql`insert into attendance (tenant_id, webinar_id, registration_id, joined_at) values (${t.tenantId}, ${t.webinarId}, ${t.regId}, ${NOW})`;
    await db.sql`insert into mail_outbox (tenant_id, registration_id, kind, send_at, next_attempt_at) values (${t.tenantId}, ${t.regId}, 'confirmation', ${NOW}, ${NOW})`;
    await db.sql`insert into funnel_events (tenant_id, webinar_id, registration_id, type) values (${t.tenantId}, ${t.webinarId}, ${t.regId}, 'registered')`;
    await db.sql`insert into key_claims (checkout_hash, tenant_id, sealed, expires_at) values (${'h-' + t.tenantId}, ${t.tenantId}, 'x', ${NOW})`;
    await event(`ev-${t.tenantId}`, daysAgo(1), payload(t.regId), t.tenantId, t.webinarId);
  }
  const TABLES = ['api_keys', 'key_claims', 'webinars', 'registrations', 'attendance', 'events', 'mail_outbox', 'funnel_events'] as const;
  const counts = async (tenantId: string) => {
    const out: Record<string, number> = {};
    for (const t of TABLES) out[t] = (await db.sql<{ n: number }[]>`select count(*)::int as n from ${db.sql(t)} where tenant_id = ${tenantId}`)[0]!.n;
    return out;
  };
  const ones = Object.fromEntries(TABLES.map((t) => [t, 1]));
  const zeros = Object.fromEntries(TABLES.map((t) => [t, 0]));

  it('erases a tenant requested 31 d ago with every child row; keeps 29 d and unmarked tenants', async () => {
    const old = { tenantId: tenant, webinarId: webinar, regId: reg };
    const recent = await seedTenant('b');
    const active = await seedTenant('c');
    for (const t of [old, recent, active]) await fill(t);
    await db.sql`update tenants set deletion_requested_at = ${daysAgo(31)} where id = ${old.tenantId}`;
    await db.sql`update tenants set deletion_requested_at = ${daysAgo(29)} where id = ${recent.tenantId}`;
    expect(await counts(old.tenantId)).toEqual(ones);

    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const r = await purge(db.sql, NOW);
    expect(r.tenants_erased).toBe(1);
    expect(log.mock.calls.flat().join(' ')).not.toMatch(/\ba\b|ann@/); // count only, no names
    expect(await db.sql`select id from tenants where id = ${old.tenantId}`).toHaveLength(0);
    expect(await counts(old.tenantId)).toEqual(zeros);
    expect(await counts(recent.tenantId)).toEqual(ones);
    expect(await counts(active.tenantId)).toEqual(ones);
  });
});

// Real database, but statements whose text starts with `failOn` (and match `when`) reject.
const failing = (failOn: string, when: (values: unknown[]) => boolean = () => true) =>
  new Proxy(db.sql, {
    apply(target, self, args: [TemplateStringsArray, ...unknown[]]) {
      const [strings, ...values] = args;
      if (strings[0]!.trimStart().startsWith(failOn) && when(values)) return Promise.reject(new Error('boom'));
      return Reflect.apply(target, self, args);
    },
  }) as Sql;

describe('purge: phases and tenants fail independently', () => {
  it('a failing event delete still scrubs payloads and erases due tenants', async () => {
    await event('e91', daysAgo(91));
    await event('e8', daysAgo(8));
    const other = await seedTenant('b');
    await db.sql`update tenants set deletion_requested_at = ${daysAgo(31)} where id = ${other.tenantId}`;
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await purge(failing('delete from events'), NOW)).toMatchObject({ events_deleted: 0, payloads_scrubbed: 2, tenants_erased: 1 });
    expect(err).toHaveBeenCalledWith('retention: event delete failed', expect.any(Error));
  });

  it('a failing scrub still erases due tenants', async () => {
    await event('e8', daysAgo(8));
    const other = await seedTenant('b');
    await db.sql`update tenants set deletion_requested_at = ${daysAgo(31)} where id = ${other.tenantId}`;
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await purge(failing('update events'), NOW)).toMatchObject({ events_deleted: 0, payloads_scrubbed: 0, tenants_erased: 1 });
    expect(err).toHaveBeenCalledWith('retention: payload scrub failed', expect.any(Error));
  });

  it('erases due tenants one by one: a failing tenant does not block the next', async () => {
    const b = await seedTenant('b'), c = await seedTenant('c');
    await db.sql`update tenants set deletion_requested_at = ${daysAgo(31)} where id in ${db.sql([b.tenantId, c.tenantId])}`;
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const r = await purge(failing('delete from tenants', (v) => v[0] === b.tenantId), NOW);
    expect(r.tenants_erased).toBe(1);
    expect(err).toHaveBeenCalledWith('retention: tenant erase failed', expect.any(Error));
    expect(await db.sql`select id from tenants where id = ${b.tenantId}`).toHaveLength(1);
    expect(await db.sql`select id from tenants where id = ${c.tenantId}`).toHaveLength(0);
    // the next pass picks up the one that failed
    expect((await purge(db.sql, NOW)).tenants_erased).toBe(1);
  });
});

describe('purge: idempotency', () => {
  it('a second run with the same clock changes nothing', async () => {
    await event('e91', daysAgo(91));
    await event('e8', daysAgo(8));
    await event('e6', daysAgo(6));
    const other = await seedTenant('b');
    await db.sql`update tenants set deletion_requested_at = ${daysAgo(31)} where id = ${other.tenantId}`;
    vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await purge(db.sql, NOW)).toMatchObject({ events_deleted: 1, payloads_scrubbed: 1, tenants_erased: 1 });
    const snapshot = await eventRows();
    expect(await purge(db.sql, NOW)).toEqual({ events_deleted: 0, payloads_scrubbed: 0, tenants_erased: 0, agent: ZERO_AGENT });
    expect(await eventRows()).toEqual(snapshot);
  });
});

describe('purge: agentic tables (AGENT_RETENTION)', () => {
  const n = async (q: ReturnType<Sql>) => ((await q) as unknown as { n: number }[])[0]!.n;
  async function live(createdAt: Date, regId: string | null = reg) {
    const [e] = await db.sql<{ id: string }[]>`insert into live_events (tenant_id, webinar_id, registration_id, type, actor, data, created_at)
      values (${tenant}, ${webinar}, ${regId}, 'chat.message', 'viewer', ${db.sql.json({ text: 'hi' })}, ${createdAt}) returning id`;
    return e!.id;
  }
  async function client(name: string, createdAt: Date, lastUsed: Date | null = null) {
    const [c] = await db.sql<{ id: string }[]>`insert into oauth_clients (client_id, name, redirect_uris, created_at, last_used_at)
      values (${'cl-' + name}, ${name}, ${['https://app.example/cb']}, ${createdAt}, ${lastUsed}) returning id`;
    return c!.id;
  }
  async function oauthKey(clientId: string, expires: Date, label: string) {
    const [k] = await db.sql<{ id: string }[]>`insert into api_keys (tenant_id, mode, key_hash, key_hint, label, scope, expires_at, oauth_client_id)
      values (${tenant}, 'test', ${'hash-' + label}, 'wc_test_x', ${label}, 'read', ${expires}, ${clientId}) returning id`;
    return k!.id;
  }
  async function refresh(clientId: string, family: string, hash: string, expires: Date, o: { used?: boolean; revoked?: boolean } = {}) {
    await db.sql`insert into oauth_refresh_tokens (token_hash, family, client_id, tenant_id, scope, mode, expires_at, used_at, revoked_at)
      values (${hash}, ${family}, ${clientId}, ${tenant}, 'read', 'test', ${expires}, ${o.used ? daysAgo(40) : null}, ${o.revoked ? daysAgo(1) : null})`;
  }

  it('live events 90 d (deliveries go along), audit 365 d, idempotency 24 h, deliveries 30 d', async () => {
    await db.sql`delete from live_events`; // the registration.created row of the seed (real clock)
    const oldLive = await live(daysAgo(91));
    const keepLive = await live(daysAgo(89));
    const [h] = await db.sql<{ id: string }[]>`insert into webhooks (tenant_id, url, events, secret) values (${tenant}, 'https://hook.example/x', ${['chat.message']}, 'whsec_x') returning id`;
    const recent = await live(daysAgo(1)); // the trigger fans it out to the hook (created_at on the real clock: move it)
    expect((await db.sql`update webhook_deliveries set created_at = ${daysAgo(1)} where event_id = ${recent}`).count).toBe(1);
    await db.sql`insert into webhook_deliveries (tenant_id, webhook_id, event_id, created_at) values
      (${tenant}, ${h!.id}, ${oldLive}, ${daysAgo(91)}), (${tenant}, ${h!.id}, ${keepLive}, ${daysAgo(31)})`;
    for (const d of [366, 364]) {
      await db.sql`insert into audit_log (tenant_id, created_at, actor, method, path, status) values (${tenant}, ${daysAgo(d)}, 'key', 'POST', '/v1/webinars', 201)`;
    }
    await db.sql`insert into idempotency_keys (tenant_id, key, fingerprint, status, body, created_at) values
      (${tenant}, 'old', 'f', 201, '{}', ${new Date(NOW.getTime() - 25 * 3_600_000)}), (${tenant}, 'new', 'f', 201, '{}', ${new Date(NOW.getTime() - 23 * 3_600_000)})`;

    const r = await purge(db.sql, NOW);
    expect(r.agent).toMatchObject({ live_events: 1, audit_log: 1, idempotency_keys: 1, webhook_deliveries: 1 });
    expect((await db.sql<{ id: string }[]>`select id from live_events order by id`).map((e) => e.id)).toEqual([keepLive, recent]);
    // the 91 d delivery went with its event (cascade), the 31 d one by age; the fresh one stays
    expect((await db.sql<{ event_id: string }[]>`select event_id from webhook_deliveries`).map((d) => d.event_id)).toEqual([recent]);
    expect(await n(db.sql`select count(*)::int as n from audit_log`)).toBe(1);
    expect((await db.sql`select key from idempotency_keys`).map((k) => k.key)).toEqual(['new']);
    expect((await purge(db.sql, NOW)).agent).toEqual(ZERO_AGENT);
  });

  it('polls and answers 90 d, follow-up drafts 90 d after their last change (never queued), a pinned copy whose event is gone', async () => {
    const poll = async (createdAt: Date) => (await db.sql<{ id: string }[]>`insert into polls (tenant_id, webinar_id, question, options, actor, status, created_at)
      values (${tenant}, ${webinar}, 'Q?', ${['a', 'b']}::text[], 'host', 'closed', ${createdAt}) returning id`)[0]!.id;
    const oldPoll = await poll(daysAgo(91)), keepPoll = await poll(daysAgo(10));
    await db.sql`insert into poll_answers (poll_id, tenant_id, registration_id, choices, created_at) values
      (${oldPoll}, ${tenant}, ${reg}, '{0}', ${daysAgo(91)}), (${keepPoll}, ${tenant}, ${reg}, '{1}', ${daysAgo(10)})`;
    const draft = async (status: string, updated: Date) => {
      const [r] = await db.sql<{ id: string }[]>`insert into registrations (tenant_id, webinar_id, email, name)
        values (${tenant}, ${webinar}, ${status + updated.getTime() + '@example.com'}, 'D') returning id`;
      await db.sql`insert into followup_drafts (tenant_id, webinar_id, registration_id, subject, body, status, drafted_by, updated_at)
        values (${tenant}, ${webinar}, ${r!.id}, 'S', 'Personal body', ${status}, 'session', ${updated})`;
    };
    await draft('sent', daysAgo(91)); await draft('draft', daysAgo(91)); await draft('queued', daysAgo(91)); await draft('sent', daysAgo(89));
    const gone = await live(daysAgo(91));
    await db.sql`update webinars set live_state = ${db.sql.json({ pinned: { event_id: Number(gone), text: 'old', name: 'Ann', role: 'viewer' } })} where id = ${webinar}`;

    const r = await purge(db.sql, NOW);
    expect(r.agent).toMatchObject({ polls: 1, followup_drafts: 2, live_state_pinned: 1 });
    expect((await db.sql`select id from polls`).map((p) => p.id)).toEqual([keepPoll]);
    expect((await db.sql`select choices from poll_answers`).map((a) => a.choices)).toEqual([[1]]);
    expect((await db.sql`select status from followup_drafts order by status`).map((d) => d.status)).toEqual(['queued', 'sent']);
    expect((await db.sql`select live_state from webinars where id = ${webinar}`)[0]!.live_state.pinned).toBeNull();
    expect((await purge(db.sql, NOW)).agent).toEqual(ZERO_AGENT);
  });

  it('works through live events and audit rows in batches', async () => {
    for (let i = 0; i < 5; i++) await live(daysAgo(100 + i));
    for (let i = 0; i < 5; i++) await db.sql`insert into audit_log (tenant_id, created_at, actor, method, path, status) values (${tenant}, ${daysAgo(400)}, 'key', 'GET', '/v1/x', 200)`;
    const r = await purge(db.sql, NOW, 2);
    expect(r.agent).toMatchObject({ live_events: 6, audit_log: 5 }); // 5 + the seed's registration.created (real clock, months before NOW)
  });

  it('OAuth: expired codes, dead refresh families, expired access keys, clients unused 30 d without a live grant', async () => {
    const active = await client('active', daysAgo(60), daysAgo(40)); // old, but holds a live grant
    const stale = await client('stale', daysAgo(60), daysAgo(31)); // only dead grants
    const fresh = await client('fresh', daysAgo(5)); // registered recently, never used
    await db.sql`insert into oauth_codes (code_hash, client_id, tenant_id, mode, scope, redirect_uri, code_challenge, expires_at) values
      ('code-old', ${active}, ${tenant}, 'test', 'read', 'https://app.example/cb', 'c', ${new Date(NOW.getTime() - 1000)}),
      ('code-new', ${active}, ${tenant}, 'test', 'read', 'https://app.example/cb', 'c', ${new Date(NOW.getTime() + 60_000)})`;
    // active family: a used (and expired) token next to its live successor stays, so its reuse still revokes the family
    await refresh(active, '11111111-1111-1111-1111-111111111111', 'rt-used', daysAgo(1), { used: true });
    await refresh(active, '11111111-1111-1111-1111-111111111111', 'rt-live', daysAgo(-20));
    // dead families: all expired, or revoked
    await refresh(stale, '22222222-2222-2222-2222-222222222222', 'rt-expired', daysAgo(2));
    await refresh(stale, '33333333-3333-3333-3333-333333333333', 'rt-revoked', daysAgo(-10), { revoked: true });
    const liveKey = await oauthKey(active, new Date(NOW.getTime() + 3_600_000), 'live');
    const justExpired = await oauthKey(active, new Date(NOW.getTime() - 3_600_000), 'hour');
    const oldKey = await oauthKey(active, daysAgo(2), 'old');
    const staleKey = await oauthKey(stale, daysAgo(31), 'stale');
    await db.sql`insert into audit_log (tenant_id, actor, api_key_id, oauth_client_id, method, path, status) values (${tenant}, 'oauth', ${oldKey}, ${active}, 'GET', '/v1/webinars', 200)`;

    const r = await purge(db.sql, NOW);
    expect(r.agent).toMatchObject({ oauth_codes: 1, oauth_refresh_tokens: 2, oauth_keys: 2, oauth_clients: 1 });
    expect((await db.sql`select code_hash from oauth_codes`).map((x) => x.code_hash)).toEqual(['code-new']);
    expect((await db.sql`select token_hash from oauth_refresh_tokens order by token_hash`).map((x) => x.token_hash)).toEqual(['rt-live', 'rt-used']);
    expect((await db.sql<{ id: string }[]>`select id from api_keys where oauth_client_id is not null order by label`).map((k) => k.id)).toEqual([justExpired, liveKey]);
    expect(await db.sql`select 1 from api_keys where id = ${staleKey}`).toHaveLength(0);
    expect((await db.sql<{ id: string }[]>`select id from oauth_clients order by name`).map((c) => c.id)).toEqual([active, fresh]);
    // the audit row of a deleted key stays, without the key
    expect((await db.sql`select api_key_id, oauth_client_id from audit_log`)[0]).toEqual({ api_key_id: null, oauth_client_id: active });
    // ordinary API keys never expire by retention
    expect(await n(db.sql`select count(*)::int as n from api_keys where oauth_client_id is null`)).toBe(1);
  });

  it('a failing agent rule is logged and the others still run', async () => {
    await live(daysAgo(91));
    await db.sql`insert into audit_log (tenant_id, created_at, actor, method, path, status) values (${tenant}, ${daysAgo(400)}, 'key', 'GET', '/v1/x', 200)`;
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const r = await purge(failing('delete from live_events'), NOW);
    expect(err).toHaveBeenCalledWith('retention: live_events delete failed', expect.any(Error));
    expect(r.agent).toMatchObject({ live_events: 0, audit_log: 1 });
  });
});

describe('startRetention', () => {
  const TIMERS = { toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] as const };
  const HOUR = 60 * 60_000;

  it('runs a first purge 30 s after start, then every interval; the stop fn clears both timers', async () => {
    vi.useFakeTimers({ toFake: [...TIMERS.toFake] });
    await event('e91', daysAgo(91));
    const stop = startRetention(db.sql, { now: () => NOW }, HOUR);
    expect(vi.getTimerCount()).toBe(2);
    vi.advanceTimersByTime(FIRST_PURGE_MS - 1);
    expect(await eventRows()).toHaveLength(1); // nothing before the first run
    vi.advanceTimersByTime(1);
    await vi.waitFor(async () => expect(await eventRows()).toHaveLength(0));
    await event('e92', daysAgo(92));
    // later runs come from the interval (the first run may still be finishing its last phase, so keep ticking)
    await vi.waitFor(async () => {
      vi.advanceTimersByTime(HOUR);
      expect(await eventRows()).toHaveLength(0);
    });
    stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('stop before the first run cancels it', async () => {
    vi.useFakeTimers({ toFake: [...TIMERS.toFake] });
    await event('e91', daysAgo(91));
    const stop = startRetention(db.sql, { now: () => NOW }, HOUR);
    stop();
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(HOUR);
    expect(await eventRows()).toHaveLength(1);
  });

  // Minimal stand-in for porsager sql: fragments (scrubSet, hasPii) resolve to '', statements go through `run`.
  const fakeSql = (run: (text: string) => Promise<unknown>) => ((strings: TemplateStringsArray) =>
    /^\s*(delete|update|select)\b/.test(strings[0]!) ? run(strings[0]!) : '') as unknown as Sql;

  it('skips runs while a purge is still running (no overlap), the 30 s run included', async () => {
    vi.useFakeTimers({ toFake: [...TIMERS.toFake] });
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let started = 0;
    // The first statement of a purge blocks until released.
    const fake = fakeSql((text) => {
      if (text.trimStart().startsWith('delete from events')) started++;
      return gate.then(() => Object.assign([], { count: 0 }));
    });
    const stop = startRetention(fake, { now: () => NOW }, 1000);
    vi.advanceTimersByTime(1000); // interval run starts and blocks
    vi.advanceTimersByTime(FIRST_PURGE_MS); // the 30 s run and 29 more interval runs find it busy
    expect(started).toBe(1);
    release();
    await vi.waitFor(() => {
      vi.advanceTimersByTime(1000);
      expect(started).toBe(2);
    });
    stop();
  });

  it('logs every failing phase and keeps running', async () => {
    vi.useFakeTimers({ toFake: [...TIMERS.toFake] });
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    let calls = 0;
    const fake = fakeSql(() => { calls++; return Promise.reject(new Error('db down')); });
    const stop = startRetention(fake, {}, 1000);
    vi.advanceTimersByTime(1000);
    await vi.waitFor(() => expect(err).toHaveBeenCalledWith('retention: tenant lookup failed', expect.any(Error)));
    expect(err).toHaveBeenCalledWith('retention: event delete failed', expect.any(Error));
    expect(err).toHaveBeenCalledWith('retention: payload scrub failed', expect.any(Error));
    const after = calls;
    vi.advanceTimersByTime(1000);
    await vi.waitFor(() => expect(calls).toBeGreaterThan(after));
    stop();
  });
});
