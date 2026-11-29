import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { AccessToken } from 'livekit-server-sdk';
import { createApp, roomName, type Config } from '../src/app.js';
import type { Sql } from '../src/db.js';
import { createTenant } from '../src/keys.js';
import { storageClient } from '../src/storage.js';
import { startRecording } from '../src/replays.js';
import { tick, type MailMessage, type SendMail } from '../src/mail.js';
import { purge, purgeRecordings, recordingPurgeMode } from '../src/retention.js';
import { signStripePayload, stripeClient } from '../src/stripe.js';
import { startDb } from './helpers/pglite.js';
import { fakeS3, fakeS3Config } from './helpers/fake-s3.js';

// PGlite + in-memory S3 + simulated Stripe and LiveKit webhooks: no network, no real mail.
const DAY = 86_400_000;
const WHSEC = 'whsec_test_local';
const BASE = 'https://wc.example';
const s3cfg = fakeS3Config();
const s3 = fakeS3(s3cfg);
const storage = storageClient(s3cfg, s3.fetch);
const cfg: Config = {
  livekitUrl: 'ws://127.0.0.1:1', livekitApiKey: 'devkey', livekitApiSecret: 'x'.repeat(32), publicUrl: BASE, trustProxy: true, storage: s3cfg,
  stripe: { secretKey: 'sk_test_local', webhookSecret: WHSEC, publicUrl: BASE, prices: { starter: 'price_starter', pro: 'price_pro', business: 'price_business' } },
};
const stripeFetch: typeof fetch = async (input, init) => {
  const route = `${init?.method ?? 'GET'} ${new URL(String(input)).pathname}`;
  const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { 'Content-Type': 'application/json' } });
  if (route === 'GET /v1/charges') return json({ data: [{ id: 'ch_1', amount: 3509, currency: 'eur', paid: true, refunded: false, status: 'succeeded' }] });
  if (route === 'POST /v1/refunds') return json({ id: 're_1', status: 'succeeded', amount: 3509 });
  if (route.startsWith('DELETE /v1/subscriptions/')) return json({ id: 'sub_A', status: 'canceled' });
  return new Response('{}', { status: 404 });
};
const egress = { startRoomCompositeEgress: vi.fn(async () => ({ egressId: `EG_${Math.random().toString(36).slice(2)}` })), stopEgress: vi.fn(async () => ({})) };

let db: Awaited<ReturnType<typeof startDb>>;
let sql: Sql;
let app: ReturnType<typeof createApp>;
let NOW = new Date('2026-12-01T12:00:00Z');
let keyA: string, keyB: string, tenantA: string, tenantB: string, ip = 0, seq = 0;

const call = (method: string, path: string, body?: unknown, key = keyA) => app.request(path, {
  method, body: body === undefined ? undefined : JSON.stringify(body),
  headers: { ...(key ? { Authorization: `Bearer ${key}` } : {}), 'Content-Type': 'application/json', 'X-Forwarded-For': `10.9.${Math.floor(++ip / 250)}.${ip % 250}` },
});
const json = async (r: Response) => (await r.json()) as any;
const webinar = async (extra: Record<string, unknown> = {}, key = keyA) => {
  const r = await call('POST', '/v1/webinars', { title: 'Close more deals', starts_at: '2026-12-01T10:00:00Z', duration_min: 60, max_viewers: 20, ...extra }, key);
  expect(r.status).toBe(201);
  return (await r.json()) as { id: string; slug: string; tenant_id: string };
};
const setPlan = (tenantId: string, plan: string | null, extra: { billing_email?: string | null } = {}) =>
  sql`update tenants set plan = ${plan}, billing_status = ${plan ? 'active' : 'manual'}, stripe_subscription_id = ${plan ? `sub_${tenantId.slice(0, 8)}` : null},
      billing_email = ${extra.billing_email === undefined ? 'owner@acme.example' : extra.billing_email} where id = ${tenantId}`;
/** A ready recording with its four objects in the fake bucket. */
const recWithFiles = async (w: { id: string; tenant_id: string }, o: { expires?: Date | null; created?: Date; status?: string } = {}) => {
  const [r] = await sql<{ id: string }[]>`insert into recordings (tenant_id, webinar_id, source, status, duration_s, created_at, ready_at, expires_at)
    values (${w.tenant_id}, ${w.id}, 'upload', ${o.status ?? 'ready'}, 600, ${o.created ?? NOW}, ${o.status && o.status !== 'ready' ? null : NOW}, ${o.expires ?? null}) returning id`;
  const id = r!.id, prefix = `t/${w.tenant_id}/w/${w.id}/r/${id}/`;
  await sql`update recordings set master_key = ${`${prefix}master.mp4`}, master_bytes = 1000, hls_prefix = ${`${prefix}hls/`}, poster_key = ${`${prefix}poster.jpg`} where id = ${id}`;
  for (const k of ['master.mp4', 'poster.jpg', 'hls/master.m3u8', 'hls/480p/seg_0000.m4s']) await storage.put(`${prefix}${k}`, 'x', 'application/octet-stream');
  return { id, prefix };
};
const rec = async (id: string) => (await sql<{ expires_at: Date | null; expiry_warned_at: Date | null; created_at: Date }[]>`select expires_at, expiry_warned_at, created_at from recordings where id = ${id}`)[0];
const stripeHook = (type: string, object: Record<string, unknown>) => {
  const body = JSON.stringify({ id: `evt_rr_${seq++}`, type, created: Math.floor(NOW.getTime() / 1000) + seq, data: { object } });
  return app.request('/stripe/webhook', { method: 'POST', body, headers: { 'Stripe-Signature': signStripePayload(body, WHSEC, Math.floor(NOW.getTime() / 1000)) } });
};
const subUpdated = (tenantId: string, price: string) =>
  stripeHook('customer.subscription.updated', { id: `sub_${tenantId.slice(0, 8)}`, object: 'subscription', status: 'active', items: { data: [{ price: { id: price } }] } });
const lkHook = async (event: Record<string, unknown>) => {
  const body = JSON.stringify(event);
  const at = new AccessToken(cfg.livekitApiKey, cfg.livekitApiSecret);
  at.sha256 = createHash('sha256').update(body).digest('base64');
  return app.request('/livekit/webhook', { method: 'POST', headers: { Authorization: await at.toJwt(), 'Content-Type': 'application/webhook+json' }, body });
};
const mailer = () => {
  const sent: MailMessage[] = [];
  const send: SendMail = async (m) => { sent.push(m); return { id: `m${sent.length}` }; };
  return { sent, run: () => tick(sql, { send, from: 'Webinarclose <noreply@x.example>', publicUrl: BASE, now: () => NOW }) };
};
const quiet = () => vi.spyOn(console, 'log').mockImplementation(() => {});

beforeAll(async () => {
  db = await startDb();
  sql = db.sql;
  app = createApp(sql, cfg, { now: () => NOW, egress: egress as never, storage, stripe: stripeClient(cfg.stripe!, stripeFetch) });
  await storage.ensureBucket();
});
beforeEach(async () => {
  NOW = new Date('2026-12-01T12:00:00Z');
  egress.startRoomCompositeEgress.mockClear();
  await sql`truncate tenants, events cascade`;
  s3.objects.clear();
  ({ apiKey: keyA, tenantId: tenantA } = await createTenant(sql, 'Acme', 'live'));
  ({ apiKey: keyB, tenantId: tenantB } = await createTenant(sql, 'Tenant B', 'live'));
});
afterAll(async () => { await db.stop(); });

describe('expiry at recording time', () => {
  it('egress start: starter +30 d, pro +365 d, business and manual tenants none (also through the LiveKit webhook)', async () => {
    const w = await webinar();
    const cases: [string | null, number | null][] = [['starter', 30], ['pro', 365], ['business', null], [null, null]];
    for (const [plan, days] of cases) {
      await setPlan(tenantA, plan);
      await sql`delete from recordings`;
      const r = await startRecording(sql, egress as never, storage, w, NOW);
      expect('id' in r && !('already' in r)).toBe(true);
      const row = await rec((r as { id: string }).id);
      expect(row!.expires_at?.getTime() ?? null).toBe(days === null ? null : NOW.getTime() + days * DAY);
    }
    // The real path: a host publishes, app.ts starts the egress (real clock), expiry = created_at + 30 d.
    await setPlan(tenantA, 'starter');
    await sql`delete from recordings`;
    egress.startRoomCompositeEgress.mockClear();
    await lkHook({ id: `EV_rr_${seq++}`, event: 'track_published', createdAt: String(Math.floor(NOW.getTime() / 1000)), room: { sid: 'RM', name: roomName(w.tenant_id, w.id) }, participant: { sid: 'PA_h', identity: 'host:1' } });
    expect(egress.startRoomCompositeEgress).toHaveBeenCalledTimes(1);
    const [live] = await sql<{ created_at: Date; expires_at: Date }[]>`select created_at, expires_at from recordings where webinar_id = ${w.id}`;
    expect(live!.expires_at.getTime() - live!.created_at.getTime()).toBe(30 * DAY);
  });

  it('upload: expiry from the plan; the /v1 recording view shows expires_at', async () => {
    await setPlan(tenantA, 'pro');
    const w = await webinar({ on_demand: true });
    const up = await json(await call('POST', `/v1/webinars/${w.id}/recordings/upload`, { content_type: 'video/mp4', size_bytes: 10 }));
    expect((await rec(up.recording_id))!.expires_at!.getTime()).toBe(NOW.getTime() + 365 * DAY);
    const list = await json(await call('GET', `/v1/webinars/${w.id}/recordings`));
    expect(list.data[0]).toMatchObject({ id: up.recording_id, expires_at: new Date(NOW.getTime() + 365 * DAY).toISOString() });
    await setPlan(tenantA, 'business');
    const up2 = await json(await call('POST', `/v1/webinars/${(await webinar({ on_demand: true })).id}/recordings/upload`, { content_type: 'video/mp4', size_bytes: 10 }));
    expect((await rec(up2.recording_id))!.expires_at).toBeNull();
  });
});

describe('plan change and cancel', () => {
  it('pro -> business lifts the expiry; business -> pro sets created_at + 365 d', async () => {
    await setPlan(tenantA, 'pro');
    const w = await webinar({ on_demand: true });
    const { id } = await recWithFiles(w, { created: new Date(NOW.getTime() - 10 * DAY), expires: new Date(NOW.getTime() + 355 * DAY) });
    expect(await json(await subUpdated(tenantA, 'price_business'))).toMatchObject({ updated: true, plan: 'business' });
    expect((await rec(id))!.expires_at).toBeNull();
    await subUpdated(tenantA, 'price_pro');
    expect((await rec(id))!.expires_at!.getTime()).toBe(NOW.getTime() + 355 * DAY);
  });

  it('pro -> starter: an old recording gets now + 7 d (never sooner), warned_at reset; a young one created_at + 30 d; other tenant untouched', async () => {
    await setPlan(tenantA, 'pro');
    await setPlan(tenantB, 'pro');
    const w = await webinar({ on_demand: true });
    const old = await recWithFiles(w, { created: new Date(NOW.getTime() - 100 * DAY), expires: new Date(NOW.getTime() + 265 * DAY) });
    const young = await recWithFiles(w, { created: new Date(NOW.getTime() - 2 * DAY), expires: new Date(NOW.getTime() + 363 * DAY) });
    await sql`update recordings set expiry_warned_at = ${NOW} where id = ${old.id}`;
    const theirs = await recWithFiles(await webinar({ on_demand: true }, keyB), { expires: new Date(NOW.getTime() + 365 * DAY) });
    await subUpdated(tenantA, 'price_starter');
    expect(await rec(old.id)).toMatchObject({ expires_at: new Date(NOW.getTime() + 7 * DAY), expiry_warned_at: null });
    expect((await rec(young.id))!.expires_at!.getTime()).toBe(NOW.getTime() + 28 * DAY);
    expect((await rec(theirs.id))!.expires_at!.getTime()).toBe(NOW.getTime() + 365 * DAY);
    // Same plan again (a status-only update): nothing moves.
    await sql`update recordings set expiry_warned_at = ${NOW} where id = ${old.id}`;
    await subUpdated(tenantA, 'price_starter');
    expect((await rec(old.id))!.expiry_warned_at).not.toBeNull();
  });

  it('cancel: now + 30 d grace, a shorter expiry stays; refund does the same', async () => {
    await setPlan(tenantA, 'pro');
    const w = await webinar({ on_demand: true });
    const none = await recWithFiles(w);
    const short = await recWithFiles(w, { expires: new Date(NOW.getTime() + 5 * DAY) });
    const long = await recWithFiles(w, { expires: new Date(NOW.getTime() + 200 * DAY) });
    expect(await json(await stripeHook('customer.subscription.deleted', { id: `sub_${tenantA.slice(0, 8)}` }))).toMatchObject({ canceled: true });
    expect((await rec(none.id))!.expires_at!.getTime()).toBe(NOW.getTime() + 30 * DAY);
    expect((await rec(short.id))!.expires_at!.getTime()).toBe(NOW.getTime() + 5 * DAY);
    expect((await rec(long.id))!.expires_at!.getTime()).toBe(NOW.getTime() + 30 * DAY);

    await setPlan(tenantB, 'business');
    await sql`update tenants set paid_at = ${new Date(NOW.getTime() - DAY)}, stripe_customer_id = 'cus_B' where id = ${tenantB}`;
    const theirs = await recWithFiles(await webinar({ on_demand: true }, keyB));
    expect((await call('POST', '/v1/billing/refund', undefined, keyB)).status).toBe(200);
    expect((await rec(theirs.id))!.expires_at!.getTime()).toBe(NOW.getTime() + 30 * DAY);
  });
});

describe('expired = gone at once', () => {
  it('media, HLS, poster and video.mp4 answer 410 after expiry while the row still exists', async () => {
    const w = await webinar({ page: { replay: { enabled: true, gated: false } } });
    await sql`update webinars set status = 'ended' where id = ${w.id}`;
    const { id } = await recWithFiles(w, { expires: new Date(NOW.getTime() + DAY) });
    const urls = [`/replay/${id}/video.mp4`, `/replay/${id}/poster.jpg`, `/replay/${id}/hls/master.m3u8`, `/replay/${id}/hls/480p/seg_0000.m4s`];
    expect((await app.request(urls[0]!)).status).toBe(302);
    NOW = new Date(NOW.getTime() + DAY); // the access cache still holds the row: expiry is checked per request
    for (const u of urls) expect((await app.request(u)).status, u).toBe(410);
    expect(await sql`select id from recordings where id = ${id}`).toHaveLength(1);
  });

  it('replay page: 410 "no longer available" for an expired row and after the purge (tombstone), never "processing"', async () => {
    const w = await webinar({ page: { replay: { enabled: true, gated: false } } });
    await sql`update webinars set status = 'ended' where id = ${w.id}`;
    const exp = new Date(NOW.getTime() - 60_000);
    await recWithFiles(w, { expires: exp });
    let r = await app.request(`/w/${w.slug}/replay`);
    expect(r.status).toBe(410);
    let body = await r.text();
    expect(body).toContain('This replay is no longer available');
    expect(body).not.toContain('The replay is almost ready');
    const log = quiet();
    await purgeRecordings(sql, NOW, { storage });
    log.mockRestore();
    expect(await sql`select id from recordings where webinar_id = ${w.id}`).toHaveLength(0);
    expect((await sql<{ replay_expired_at: Date }[]>`select replay_expired_at from webinars where id = ${w.id}`)[0]!.replay_expired_at).toEqual(exp);
    r = await app.request(`/w/${w.slug}/replay`);
    expect(r.status).toBe(410);
    body = await r.text();
    expect(body).toContain('This replay is no longer available');
    expect(body).not.toContain('The replay is almost ready');
    // A webinar that never had a recording still says it is being prepared (200).
    const fresh = await webinar({ page: { replay: { enabled: true, gated: false } } });
    await sql`update webinars set status = 'ended' where id = ${fresh.id}`;
    const p = await app.request(`/w/${fresh.slug}/replay`);
    expect(p.status).toBe(200);
    expect(await p.text()).toContain('The replay is almost ready');
  });
});

describe('purgeRecordings', () => {
  it('dry run deletes nothing and audits with dry_run true', async () => {
    const w = await webinar({ on_demand: true });
    const { id, prefix } = await recWithFiles(w, { expires: new Date(NOW.getTime() - DAY) });
    const log = quiet();
    expect(await purgeRecordings(sql, NOW, { storage, dryRun: true })).toEqual({ purged: 0, dry_run: 1, failed: 0, warned: 0 });
    expect(log).toHaveBeenCalledWith('recordings: purged 0 (dry-run: 1), warned 0');
    log.mockRestore();
    expect(await storage.list(prefix)).toHaveLength(4);
    expect(await sql`select id from recordings where id = ${id}`).toHaveLength(1);
    const [e] = await sql<{ tenant_id: string; payload: any }[]>`select tenant_id, payload from events where type = 'recording_purged'`;
    expect(e).toMatchObject({ tenant_id: tenantA, payload: { recording_id: id, webinar_id: w.id, dry_run: true, bytes: 1000 } });
  });

  it('deletes exactly the expired recording prefix, the row, sets the tombstone, audits; others untouched', async () => {
    const w = await webinar({ on_demand: true });
    const gone = await recWithFiles(w, { expires: new Date(NOW.getTime() - DAY) });
    const keep = await recWithFiles(w, { expires: new Date(NOW.getTime() + DAY) }); // same webinar, not expired
    const theirs = await recWithFiles(await webinar({ on_demand: true }, keyB)); // other tenant, no expiry
    const log = quiet();
    expect(await purgeRecordings(sql, NOW, { storage })).toMatchObject({ purged: 1, dry_run: 0, failed: 0 });
    log.mockRestore();
    expect(await storage.list(gone.prefix)).toEqual([]);
    expect(await sql`select id from recordings where id = ${gone.id}`).toHaveLength(0);
    expect(await storage.list(keep.prefix)).toHaveLength(4);
    expect(await storage.list(theirs.prefix)).toHaveLength(4);
    expect(await sql`select id from recordings where id in ${sql([keep.id, theirs.id])}`).toHaveLength(2);
    expect((await sql`select replay_expired_at from webinars where id = ${w.id}`)[0]!.replay_expired_at).not.toBeNull();
    const ev = await sql<{ tenant_id: string; payload: any }[]>`select tenant_id, payload from events where type = 'recording_purged'`;
    expect(ev).toEqual([{ tenant_id: tenantA, payload: expect.objectContaining({ recording_id: gone.id, dry_run: false }) }]);
  });

  it('a bucket failure keeps the row for the next pass', async () => {
    const w = await webinar({ on_demand: true });
    const { id } = await recWithFiles(w, { expires: new Date(NOW.getTime() - DAY) });
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const log = quiet();
    const broken = { deletePrefix: vi.fn(async () => { throw new Error('bucket down'); }) };
    expect(await purgeRecordings(sql, NOW, { storage: broken })).toMatchObject({ purged: 0, failed: 1 });
    expect(await sql`select id from recordings where id = ${id}`).toHaveLength(1);
    expect((await sql`select replay_expired_at from webinars where id = ${w.id}`)[0]!.replay_expired_at).toBeNull();
    expect(await purgeRecordings(sql, NOW, { storage })).toMatchObject({ purged: 1, failed: 0 });
    err.mockRestore(); log.mockRestore();
  });

  it('never purges a recording that is still starting or recording', async () => {
    const w = await webinar();
    const { id, prefix } = await recWithFiles(w, { expires: new Date(NOW.getTime() - DAY), status: 'recording' });
    const log = quiet();
    expect(await purgeRecordings(sql, NOW, { storage })).toMatchObject({ purged: 0, dry_run: 0, failed: 0 });
    log.mockRestore();
    expect(await sql`select id from recordings where id = ${id}`).toHaveLength(1);
    expect(await storage.list(prefix)).toHaveLength(4);
  });

  it('WC_RECORDING_PURGE: on by default, dry-run, off; anything else runs as dry-run', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect([undefined, '', 'on', 'dry-run', 'off', 'OFF', 'yes'].map(recordingPurgeMode)).toEqual(['on', 'on', 'on', 'dry-run', 'off', 'off', 'dry-run']);
    warn.mockRestore();
  });
});

describe('7-day warning mail', () => {
  const setup = async (lang?: 'nl') => {
    await setPlan(tenantA, 'starter');
    const w = await webinar({ on_demand: true, page: { title: 'Sales <masterclass>', ...(lang ? { language: lang } : {}) } });
    const r = await recWithFiles(w, { expires: new Date('2026-12-06T09:00:00Z') });
    return { w, ...r };
  };

  it('queued once (second pass nothing), en copy with title, date and the dashboard link', async () => {
    const { w, id } = await setup();
    await recWithFiles(w, { expires: new Date(NOW.getTime() + 8 * DAY) }); // outside the 7 days: no mail yet
    const log = quiet();
    expect((await purgeRecordings(sql, NOW, { storage })).warned).toBe(1);
    expect((await purgeRecordings(sql, NOW, { storage })).warned).toBe(0);
    log.mockRestore();
    expect(await sql`select kind, to_email, lang, recording_id from mail_outbox`).toEqual([{ kind: 'recording_expiry', to_email: 'owner@acme.example', lang: 'en', recording_id: id }]);
    expect((await rec(id))!.expiry_warned_at).toEqual(NOW);
    const m = mailer();
    expect((await m.run()).sent).toBe(1);
    const mail = m.sent[0]!;
    expect(mail.to).toBe('owner@acme.example');
    expect(mail.subject).toBe('Your recording of Sales <masterclass> will be deleted on 6 December 2026');
    expect(mail.html).toContain('Sales &lt;masterclass&gt;');
    expect(mail.html).toContain(`${BASE}/app/webinars/${w.id}`);
    expect(mail.html).toContain('Download the MP4');
    expect(mail.text).toContain('API key');
    expect(`${mail.subject}${mail.html}${mail.text}`).not.toContain(String.fromCharCode(0x2014)); // no em-dash in copy
  });

  it('nl copy when the webinar page is Dutch', async () => {
    await setup('nl');
    const log = quiet();
    await purgeRecordings(sql, NOW, { storage });
    log.mockRestore();
    const m = mailer();
    await m.run();
    expect(m.sent[0]!.subject).toBe('Je opname van Sales <masterclass> wordt op 6 december 2026 verwijderd');
    expect(m.sent[0]!.html).toContain('Download de MP4');
  });

  it('skipped for a suppressed address, without billing_email, or for a tenant marked for deletion', async () => {
    const { id } = await setup();
    await sql`insert into mail_suppressions (email, reason) values ('owner@acme.example', 'bounce')`;
    const log = quiet();
    await purgeRecordings(sql, NOW, { storage });
    const m = mailer();
    expect(await m.run()).toMatchObject({ sent: 0, skipped: 1 });
    expect((await sql`select status, last_error from mail_outbox where recording_id = ${id}`)[0]).toEqual({ status: 'skipped', last_error: 'suppressed' });

    await sql`delete from mail_outbox`; // not truncate: followup_drafts.outbox_id references it
    await sql`update recordings set expiry_warned_at = null`;
    await setPlan(tenantA, 'starter', { billing_email: null });
    expect((await purgeRecordings(sql, NOW, { storage })).warned).toBe(0);
    await setPlan(tenantA, 'starter');
    await sql`update tenants set deletion_requested_at = ${NOW} where id = ${tenantA}`;
    expect((await purgeRecordings(sql, NOW, { storage })).warned).toBe(0);
    log.mockRestore();
    expect(await sql`select id from mail_outbox`).toHaveLength(0);
  });

  it('a pending warning is skipped when the recording no longer expires (upgrade to business)', async () => {
    const { id } = await setup();
    const log = quiet();
    await purgeRecordings(sql, NOW, { storage });
    log.mockRestore();
    await subUpdated(tenantA, 'price_business');
    const m = mailer();
    expect(await m.run()).toMatchObject({ sent: 0, skipped: 1 });
    expect((await sql`select last_error from mail_outbox where recording_id = ${id}`)[0]!.last_error).toBe('recording_expired');
  });
});

describe('replay mails and GDPR', () => {
  it('a replay mail for an expired recording is skipped (recording_expired)', async () => {
    const w = await webinar({ page: { replay: { enabled: true, gated: true } } });
    const reg = await json(await call('POST', `/v1/webinars/${w.id}/registrations`, { email: 'viewer@x.example', name: 'Viewer' }));
    await sql`update webinars set status = 'ended', ended_at = now() where id = ${w.id}`;
    await recWithFiles(w, { expires: new Date(NOW.getTime() - 60_000) });
    await sql`delete from mail_outbox`;
    await sql`insert into mail_outbox (tenant_id, registration_id, kind, send_at, next_attempt_at) values (${tenantA}, ${reg.id}, 'replay_noshow', ${NOW}, ${NOW})`;
    const m = mailer();
    expect(await m.run()).toMatchObject({ sent: 0, skipped: 1 });
    expect((await sql`select status, last_error from mail_outbox`)[0]).toEqual({ status: 'skipped', last_error: 'recording_expired' });
  });

  it('tenant erase (30 days after DELETE /v1/tenant) also removes recordings without expiry and their files', async () => {
    await setPlan(tenantA, 'business');
    const w = await webinar({ on_demand: true });
    const mine = await recWithFiles(w); // expires_at null: business keeps it while subscribed
    const theirs = await recWithFiles(await webinar({ on_demand: true }, keyB));
    expect((await rec(mine.id))!.expires_at).toBeNull();
    expect((await call('DELETE', '/v1/tenant', { confirm: 'DELETE' })).status).toBe(202);
    const log = quiet();
    expect((await purge(sql, new Date(NOW.getTime() + 31 * DAY), 5000, storage)).tenants_erased).toBe(1);
    log.mockRestore();
    expect(await sql`select id from recordings where tenant_id = ${tenantA}`).toHaveLength(0);
    expect(await storage.list(`t/${tenantA}/`)).toEqual([]);
    expect(await storage.list(theirs.prefix)).toHaveLength(4);
  });
});

describe('review fixes', () => {
  it('business -> starter: recordings without expiry get at least now + 7 d (old) or created_at + 30 d (young)', async () => {
    await setPlan(tenantA, 'business');
    const w = await webinar({ on_demand: true });
    const old = await recWithFiles(w, { created: new Date(NOW.getTime() - 100 * DAY) });
    const young = await recWithFiles(w, { created: new Date(NOW.getTime() - 2 * DAY) });
    expect((await rec(old.id))!.expires_at).toBeNull();
    await subUpdated(tenantA, 'price_starter');
    expect((await rec(old.id))!.expires_at!.getTime()).toBe(NOW.getTime() + 7 * DAY);
    expect((await rec(young.id))!.expires_at!.getTime()).toBe(NOW.getTime() + 28 * DAY);
    // Not expired, so still served and warned about.
    await sql`update webinars set status = 'ended', page = ${sql.json({ replay: { enabled: true, gated: false } } as never)} where id = ${w.id}`;
    expect((await app.request(`/replay/${old.id}/poster.jpg`)).status).toBe(302);
  });

  it('business -> pro: a recording older than 365 days gets now + 7 d, a young one created_at + 365 d', async () => {
    await setPlan(tenantA, 'business');
    const w = await webinar({ on_demand: true });
    const old = await recWithFiles(w, { created: new Date(NOW.getTime() - 400 * DAY) });
    const young = await recWithFiles(w, { created: new Date(NOW.getTime() - 10 * DAY) });
    await subUpdated(tenantA, 'price_pro');
    expect((await rec(old.id))!.expires_at!.getTime()).toBe(NOW.getTime() + 7 * DAY);
    expect((await rec(young.id))!.expires_at!.getTime()).toBe(NOW.getTime() + 355 * DAY);
  });

  it('subscription.updated with status canceled caps expiry like deleted; the later deleted changes nothing', async () => {
    await setPlan(tenantA, 'business');
    const w = await webinar({ on_demand: true });
    const none = await recWithFiles(w);
    const short = await recWithFiles(w, { expires: new Date(NOW.getTime() + 5 * DAY) });
    const sub = `sub_${tenantA.slice(0, 8)}`;
    const up = await json(await stripeHook('customer.subscription.updated', { id: sub, object: 'subscription', status: 'canceled', items: { data: [{ price: { id: 'price_business' } }] } }));
    expect(up).toMatchObject({ updated: true, billing_status: 'canceled' });
    expect((await rec(none.id))!.expires_at!.getTime()).toBe(NOW.getTime() + 30 * DAY);
    expect((await rec(short.id))!.expires_at!.getTime()).toBe(NOW.getTime() + 5 * DAY);
    NOW = new Date(NOW.getTime() + DAY);
    expect(await json(await stripeHook('customer.subscription.deleted', { id: sub }))).toMatchObject({ canceled: false });
    expect((await rec(none.id))!.expires_at!.getTime()).toBe(NOW.getTime() + 29 * DAY);
  });

  it('purge skips a recording a transcoder holds the lease on, and purges it once the lease lapsed', async () => {
    const w = await webinar({ on_demand: true });
    const { id, prefix } = await recWithFiles(w, { expires: new Date(NOW.getTime() - DAY), status: 'processing' });
    await sql`update recordings set next_attempt_at = ${new Date(NOW.getTime() + 10 * 60_000)} where id = ${id}`;
    const log = quiet();
    expect(await purgeRecordings(sql, NOW, { storage })).toMatchObject({ purged: 0, failed: 0 });
    expect(await storage.list(prefix)).toHaveLength(4);
    await sql`update recordings set next_attempt_at = ${new Date(NOW.getTime() - 60_000)} where id = ${id}`;
    expect(await purgeRecordings(sql, NOW, { storage })).toMatchObject({ purged: 1 });
    log.mockRestore();
    expect(await storage.list(prefix)).toEqual([]);
  });

  it('purge claims the row before deleting files: an upgrade meanwhile cannot leave a ready row without files', async () => {
    await setPlan(tenantA, 'starter');
    const w = await webinar({ on_demand: true });
    const { id, prefix } = await recWithFiles(w, { expires: new Date(NOW.getTime() - DAY), created: new Date(NOW.getTime() - 31 * DAY) });
    let during: { status: string; expires_at: Date | null } | undefined;
    const slow = {
      deletePrefix: async (p: string) => {
        // The upgrade lands while the bucket delete runs: the plan recompute must leave the claimed row alone.
        expect(await json(await subUpdated(tenantA, 'price_business'))).toMatchObject({ updated: true, plan: 'business' });
        [during] = await sql<{ status: string; expires_at: Date | null }[]>`select status, expires_at from recordings where id = ${id}`;
        expect((await app.request(`/w/${w.slug}/replay?r=x`)).status).not.toBe(200);
        return storage.deletePrefix(p);
      },
    };
    const log = quiet();
    expect(await purgeRecordings(sql, NOW, { storage: slow })).toMatchObject({ purged: 1, failed: 0 });
    log.mockRestore();
    expect(during).toMatchObject({ status: 'purging' });
    expect(during!.expires_at).not.toBeNull();
    expect(await sql`select id from recordings where id = ${id}`).toHaveLength(0);
    expect(await storage.list(prefix)).toEqual([]);
  });

  it('a claimed row whose bucket delete failed is retried by the next pass', async () => {
    const w = await webinar({ on_demand: true });
    const { id, prefix } = await recWithFiles(w, { expires: new Date(NOW.getTime() - DAY) });
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const log = quiet();
    expect(await purgeRecordings(sql, NOW, { storage: { deletePrefix: async () => { throw new Error('bucket down'); } } })).toMatchObject({ failed: 1 });
    expect((await sql`select status from recordings where id = ${id}`)[0]!.status).toBe('purging');
    // The replay page says "no longer available" meanwhile, never "processing".
    await sql`update webinars set status = 'ended', page = ${sql.json({ replay: { enabled: true, gated: false } } as never)} where id = ${w.id}`;
    expect((await app.request(`/w/${w.slug}/replay`)).status).toBe(410);
    expect(await purgeRecordings(sql, NOW, { storage })).toMatchObject({ purged: 1, failed: 0 });
    err.mockRestore(); log.mockRestore();
    expect(await storage.list(prefix)).toEqual([]);
  });

  it('warnOnly (WC_RECORDING_PURGE=off) deletes nothing but still queues the warning mail', async () => {
    await setPlan(tenantA, 'starter');
    const w = await webinar({ on_demand: true });
    const expired = await recWithFiles(w, { expires: new Date(NOW.getTime() - DAY) });
    await recWithFiles(w, { expires: new Date(NOW.getTime() + 3 * DAY) });
    const log = quiet();
    expect(await purgeRecordings(sql, NOW, { storage, warnOnly: true })).toEqual({ purged: 0, dry_run: 0, failed: 0, warned: 1 });
    expect(log).toHaveBeenCalledWith('recordings: purge off, warned 1');
    log.mockRestore();
    expect(await storage.list(expired.prefix)).toHaveLength(4);
    expect(await sql`select kind from mail_outbox where kind = 'recording_expiry'`).toHaveLength(1);
  });

  it('keyset pages: a backlog larger than one batch is worked through (dry run, failures, warnings)', async () => {
    await setPlan(tenantA, 'starter');
    const w = await webinar({ on_demand: true });
    for (let i = 0; i < 5; i++) await recWithFiles(w, { expires: new Date(NOW.getTime() - DAY) }); // same expires_at: ties broken by id
    for (let i = 0; i < 3; i++) await recWithFiles(w, { expires: new Date(NOW.getTime() + (i + 1) * DAY) });
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const log = quiet();
    expect(await purgeRecordings(sql, NOW, { storage, dryRun: true, batch: 2 })).toMatchObject({ dry_run: 5, warned: 3 });
    expect(await sql`select id from events where type = 'recording_purged'`).toHaveLength(5);
    expect((await purgeRecordings(sql, NOW, { storage: { deletePrefix: async () => { throw new Error('down'); } }, batch: 2 })).failed).toBe(5);
    expect((await purgeRecordings(sql, NOW, { storage, batch: 2 })).purged).toBe(5);
    err.mockRestore(); log.mockRestore();
  });

  it('expired recording closes replay registration (page, public API, POST) and the player says the earlier date', async () => {
    const w = await webinar({ on_demand: true, page: { replay: { enabled: true, gated: true, deadline_at: '2026-12-20T00:00:00Z' } } });
    const { id } = await recWithFiles(w, { expires: new Date('2026-12-10T00:00:00Z') });
    const reg = await json(await call('POST', `/v1/webinars/${w.id}/registrations`, { email: 'v@x.example', name: 'V' }));
    const player = await (await app.request(`/w/${w.slug}/replay?r=${reg.join_token}`)).text();
    expect(player).toContain('Available until <time class="day" datetime="2026-12-10">10 December 2026</time>');
    const mp4 = await app.request(`/replay/${id}/video.mp4?r=${reg.join_token}`);
    expect(mp4.headers.get('cache-control')).toBe('no-store');
    expect(new URL(mp4.headers.get('location')!).searchParams.get('X-Amz-Expires')).toBe(String(600 + 3600));
    expect(await (await app.request(`/w/${w.slug}`)).text()).toContain('Watch the replay');

    NOW = new Date('2026-12-09T23:59:00Z'); // one minute before expiry: the MP4 URL lives the minimum, not an hour
    expect(new URL((await app.request(`/replay/${id}/video.mp4?r=${reg.join_token}`)).headers.get('location')!).searchParams.get('X-Amz-Expires')).toBe('60');
    NOW = new Date('2026-12-09T23:30:00Z');
    expect(new URL((await app.request(`/replay/${id}/video.mp4?r=${reg.join_token}`)).headers.get('location')!).searchParams.get('X-Amz-Expires')).toBe('1800');

    NOW = new Date('2026-12-11T00:00:00Z');
    const page = await (await app.request(`/w/${w.slug}`)).text();
    expect(page).not.toContain('Watch the replay');
    const pub = (await json(await call('GET', '/v1/embed'))).publishable_key as string;
    expect((await json(await call('GET', `/public/v1/webinars/${w.id}`, undefined, pub))).registration_open).toBe(false);
    const post = await call('POST', `/public/v1/webinars/${w.id}/registrations`, { email: 'late@x.example', name: 'Late' }, pub);
    expect(post.status).toBe(409);
    // After the purge (tombstone, no row) it stays closed.
    const log = quiet();
    await purgeRecordings(sql, NOW, { storage });
    log.mockRestore();
    expect(await json(await call('GET', `/public/v1/webinars/${w.id}`, undefined, pub))).toMatchObject({ registration_open: false });
  });

  it('replay mails say the recording expiry when it comes before the deadline', async () => {
    const w = await webinar({ page: { replay: { enabled: true, gated: true, deadline_at: '2026-12-20T00:00:00Z' } } });
    const reg = await json(await call('POST', `/v1/webinars/${w.id}/registrations`, { email: 'viewer@x.example', name: 'Viewer' }));
    await sql`update webinars set status = 'ended', ended_at = now() where id = ${w.id}`;
    await recWithFiles(w, { expires: new Date('2026-12-10T00:00:00Z') });
    await sql`delete from mail_outbox`;
    await sql`insert into mail_outbox (tenant_id, registration_id, kind, send_at, next_attempt_at) values (${tenantA}, ${reg.id}, 'replay_noshow', ${NOW}, ${NOW})`;
    const m = mailer();
    expect(await m.run()).toMatchObject({ sent: 1 });
    expect(m.sent[0]!.text).toContain('The replay is available until 10 December 2026.');
  });
});
