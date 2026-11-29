import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, type Config } from '../src/app.js';
import { errorLog } from '../src/http.js';
import type { Sql } from '../src/db.js';
import { createTenant } from '../src/keys.js';
import { enqueueAccountMail, tick, type SendMail } from '../src/mail.js';
import { signSvixPayload, verifySvixSignature } from '../src/suppressions.js';
import { billingOk, PAST_DUE_GRACE_MS } from '../src/plans.js';
import { startDb } from './helpers/pglite.js';

const BASE = 'https://wc.example';
const RWHSEC = `whsec_${Buffer.from('resend-test-secret-0123456789').toString('base64')}`;
const cfg: Config = {
  livekitUrl: 'ws://127.0.0.1:1', livekitApiKey: 'devkey', livekitApiSecret: 'x'.repeat(32),
  publicUrl: BASE, trustProxy: true, resendWebhookSecret: RWHSEC,
};
const SITE = 'https://www.client.example';

let NOW = new Date('2026-12-01T12:00:00Z');
let db: Awaited<ReturnType<typeof startDb>>;
let sql: Sql;
let app: ReturnType<typeof createApp>;
let key: string, pub: string, tenantId: string, ip = 0;

beforeAll(async () => {
  db = await startDb();
  sql = db.sql;
  app = createApp(sql, cfg, { now: () => NOW, rooms: { deleteRoom: async () => {} } });
});
afterAll(async () => db.stop());
beforeEach(async () => {
  NOW = new Date('2026-12-01T12:00:00Z');
  await sql`truncate tenants, events, mail_suppressions cascade`;
  ({ apiKey: key, tenantId } = await createTenant(sql, 'Acme', 'test'));
  pub = (await (await call('PUT', '/v1/embed', { allowed_origins: [SITE] })).json()).publishable_key;
});

const call = (method: string, path: string, body?: unknown, auth = key, extra: Record<string, string> = {}) =>
  app.request(path, {
    method, body: body === undefined ? undefined : JSON.stringify(body),
    headers: { Authorization: `Bearer ${auth}`, 'Content-Type': 'application/json', 'X-Forwarded-For': `10.8.0.${++ip % 250}`, ...extra },
  });
const webinar = async (auth = key, extra: Record<string, unknown> = {}) =>
  (await (await call('POST', '/v1/webinars', { title: 'Close more deals', starts_at: '2026-12-03T15:00:00Z', duration_min: 60, max_viewers: 20, ...extra }, auth)).json()) as { id: string; slug: string };
const register = (id: string, email: string, auth = key) => call('POST', `/v1/webinars/${id}/registrations`, { email, name: 'Ann' }, auth);
const code = async (res: Response) => ((await res.json()) as { error: { code: string } }).error.code;

let sentTo: string[] = [];
const send: SendMail = async (m) => { sentTo.push(m.to); return { id: `re_${sentTo.length}` }; };
const run = () => tick(sql, { send, from: 'Webinarclose <noreply@example.com>', publicUrl: BASE, now: () => NOW });
const outboxOf = (email: string) => sql<{ kind: string; status: string; last_error: string | null; attempts: number; next_attempt_at: Date }[]>`
  select o.kind, o.status, o.last_error, o.attempts, o.next_attempt_at from mail_outbox o join registrations r on r.id = o.registration_id
  where r.email = ${email} order by o.send_at, o.kind`;

/** n API registrations created `ago` before the db clock, without going through the API. */
const bulkRegistrations = (tid: string, webinarId: string, n: number, ago = '1 hour') => sql`
  insert into registrations (tenant_id, webinar_id, email, name, source, created_at)
  select ${tid}, ${webinarId}, 'bulk' || g || '@x.example', 'Bulk', 'api', now() - ${ago}::interval from generate_series(1, ${n}) g`;

describe('per-tenant daily cap on API registrations', () => {
  it('starter: the 2,001st new registration in 24 h is a 429 tenant_daily_cap; known emails and other tenants still work', async () => {
    await sql`update tenants set plan = 'starter', billing_status = 'active' where id = ${tenantId}`;
    const w = await webinar();
    await bulkRegistrations(tenantId, w.id, 2000);
    const res = await register(w.id, 'new@x.example');
    expect(res.status).toBe(429);
    expect(res.headers.get('Retry-After')).toBe('3600');
    expect(await code(res)).toBe('tenant_daily_cap');
    expect((await register(w.id, 'bulk7@x.example')).status).toBe(200); // re-registration is not new
    const other = await createTenant(sql, 'Other', 'test');
    expect((await register((await webinar(other.apiKey)).id, 'new@x.example', other.apiKey)).status).toBe(201);
  });
  it('counts only the last 24 h, and manual tenants get the business cap', async () => {
    const w = await webinar();
    await bulkRegistrations(tenantId, w.id, 2500, '25 hours');
    await sql`update tenants set plan = 'starter', billing_status = 'active' where id = ${tenantId}`;
    expect((await register(w.id, 'a@x.example')).status).toBe(201);
    await sql`update tenants set plan = null, billing_status = 'manual' where id = ${tenantId}`;
    await sql`update registrations set created_at = now() where tenant_id = ${tenantId}`;
    expect((await register(w.id, 'b@x.example')).status).toBe(201); // 2,501 < 30,000
  });
});

describe('per-tenant daily cap on API registrations under concurrency', () => {
  it('parallel requests at the cap: exactly the remaining room gets through', async () => {
    await sql`update tenants set plan = 'starter', billing_status = 'active' where id = ${tenantId}`;
    const w = await webinar();
    await bulkRegistrations(tenantId, w.id, 1998);
    const res = await Promise.all([0, 1, 2, 3, 4].map((i) => register(w.id, `p${i}@x.example`)));
    expect(res.map((r) => r.status).sort()).toEqual([201, 201, 429, 429, 429]);
  });
});

describe('per-tenant daily mail cap', () => {
  /** n mails this tenant already sent today. */
  const alreadySent = async (tid: string, webinarId: string, n: number) => {
    await bulkRegistrations(tid, webinarId, n, '25 hours'); // old registrations: the API registration cap stays out of this
    await sql`insert into mail_outbox (tenant_id, registration_id, kind, send_at, next_attempt_at, status, sent_at)
              select tenant_id, id, 'confirmation', ${NOW}, ${NOW}, 'sent', ${NOW} from registrations where tenant_id = ${tid} and email like 'bulk%'`;
  };
  it('over the plan cap mails stay queued until the next UTC day, without spending attempts; then they go', async () => {
    await sql`update tenants set plan = 'starter', billing_status = 'active' where id = ${tenantId}`;
    const w = await webinar();
    await alreadySent(tenantId, w.id, 2000);
    await register(w.id, 'ann@x.example');
    expect(await run()).toMatchObject({ sent: 0, failed: 0 });
    const [conf] = await outboxOf('ann@x.example');
    expect(conf).toMatchObject({ kind: 'confirmation', status: 'pending', attempts: 0, next_attempt_at: new Date('2026-12-02T00:00:00Z') });
    expect(conf!.last_error).toMatch(/^daily_cap/);
    NOW = new Date('2026-12-02T00:00:05Z');
    sentTo = [];
    expect((await run()).sent).toBe(1);
    expect(sentTo).toEqual(['ann@x.example']);
    expect((await outboxOf('ann@x.example'))[0]).toMatchObject({ status: 'sent', last_error: null });
  });
  it('a mail that goes stale while the cap holds it is skipped as daily_cap_expired, not silently', async () => {
    await sql`update tenants set plan = 'starter', billing_status = 'active' where id = ${tenantId}`;
    const w = await webinar(key, { starts_at: '2026-12-01T12:30:00Z' });
    await alreadySent(tenantId, w.id, 2000);
    await register(w.id, 'late@x.example');
    NOW = new Date('2026-12-01T12:35:00Z'); // confirmation and live mail both due, both held by the cap
    await run();
    expect((await outboxOf('late@x.example')).every((r) => r.status === 'pending' && r.last_error?.startsWith('daily_cap'))).toBe(true);
    NOW = new Date('2026-12-02T00:00:05Z'); // the webinar is over by now
    await run();
    // The confirmation never goes stale and still goes; the live mail is past its time and is recorded as expired.
    const rows = await outboxOf('late@x.example');
    expect(rows.find((r) => r.kind === 'confirmation')).toMatchObject({ status: 'sent' });
    expect(rows.find((r) => r.kind === 'live')).toMatchObject({ status: 'skipped', last_error: 'daily_cap_expired' });
  });
  it('fills up to the cap in one tick and defers only the rest; manual tenants use the business cap', async () => {
    await sql`update tenants set plan = 'starter', billing_status = 'active' where id = ${tenantId}`;
    const w = await webinar(key, { starts_at: '2026-12-01T12:30:00Z' }); // confirmation + live only
    await alreadySent(tenantId, w.id, 1999);
    await register(w.id, 'one@x.example');
    await register(w.id, 'two@x.example');
    sentTo = [];
    await run();
    expect(sentTo).toHaveLength(1);
    const pending = await sql`select count(*)::int as n from mail_outbox where status = 'pending' and last_error like 'daily_cap%'`;
    expect(pending[0]).toEqual({ n: 1 });

    const manual = await createTenant(sql, 'Manual', 'test');
    const mw = await webinar(manual.apiKey);
    await alreadySent(manual.tenantId, mw.id, 2000);
    await register(mw.id, 'm@x.example', manual.apiKey);
    sentTo = [];
    await run();
    expect(sentTo).toEqual(['m@x.example']);
  });
});

describe('account mails (login, welcome)', () => {
  const account = (tid: string, kind: 'login' | 'welcome', to: string) => enqueueAccountMail(sql, { tenantId: tid, kind, to, secret: kind === 'login' ? 'tok' : undefined }, NOW);
  const accountRows = () => sql<{ tenant_id: string; kind: string; to_email: string; status: string; last_error: string | null }[]>`
    select tenant_id, kind, to_email, status, last_error from mail_outbox where registration_id is null order by to_email, kind`;
  const sentToday = async (webinarId: string, n: number) => {
    await bulkRegistrations(tenantId, webinarId, n, '25 hours');
    await sql`insert into mail_outbox (tenant_id, registration_id, kind, send_at, next_attempt_at, status, sent_at)
              select tenant_id, id, 'confirmation', ${NOW}, ${NOW}, 'sent', ${NOW} from registrations where tenant_id = ${tenantId} and email like 'bulk%'`;
  };

  it('are not held by the daily cap and do not count towards it', async () => {
    await sql`update tenants set plan = 'starter', billing_status = 'active' where id = ${tenantId}`;
    const w = await webinar();
    await sentToday(w.id, 1999); // one registrant mail left today
    await account(tenantId, 'login', 'owner@acme.example');
    await account(tenantId, 'welcome', 'owner@acme.example');
    sentTo = [];
    await run();
    expect(sentTo).toEqual(['owner@acme.example', 'owner@acme.example']);
    expect((await accountRows()).map((r) => r.status)).toEqual(['sent', 'sent']);
    // The two account mails sent today are not counted: the last registrant mail of the day still goes.
    await register(w.id, 'ann@x.example');
    sentTo = [];
    await run();
    expect(sentTo).toEqual(['ann@x.example']);
    // And at the cap, account mails still go while registrant mails wait.
    await account(tenantId, 'login', 'owner@acme.example');
    await register(w.id, 'bob@x.example');
    sentTo = [];
    await run();
    expect(sentTo).toEqual(['owner@acme.example']);
    expect((await outboxOf('bob@x.example'))[0]!.last_error).toMatch(/^daily_cap/);
  });

  it('are skipped with last_error suppressed on a global suppression (hard bounce)', async () => {
    await sql`insert into mail_suppressions (tenant_id, email, reason) values (null, 'gone@acme.example', 'bounce')`;
    await account(tenantId, 'login', 'gone@acme.example');
    await account(tenantId, 'welcome', 'Gone@Acme.example');
    await account(tenantId, 'login', 'owner@acme.example');
    sentTo = [];
    await run();
    expect(sentTo).toEqual(['owner@acme.example']);
    expect((await accountRows()).map((r) => [r.to_email, r.status, r.last_error])).toEqual([
      ['Gone@Acme.example', 'skipped', 'suppressed'], ['gone@acme.example', 'skipped', 'suppressed'], ['owner@acme.example', 'sent', null],
    ]);
  });

  it('are skipped on a complaint suppression of the same tenant, not of another tenant', async () => {
    const other = await createTenant(sql, 'Other', 'test');
    await sql`insert into mail_suppressions (tenant_id, email, reason) values (${tenantId}, 'angry@acme.example', 'complaint')`;
    await account(tenantId, 'login', 'angry@acme.example');
    await account(other.tenantId, 'login', 'angry@acme.example');
    sentTo = [];
    await run();
    expect(sentTo).toEqual(['angry@acme.example']);
    const rows = await accountRows();
    expect(rows.find((r) => r.tenant_id === tenantId)).toMatchObject({ status: 'skipped', last_error: 'suppressed' });
    expect(rows.find((r) => r.tenant_id === other.tenantId)).toMatchObject({ status: 'sent', last_error: null });
  });
});

describe('Resend webhook: bounces and complaints', () => {
  const hook = (event: unknown, id = `msg_${Math.random().toString(36).slice(2)}`, t = Math.floor(NOW.getTime() / 1000), secret = RWHSEC) => {
    const body = JSON.stringify(event);
    return app.request('/resend/webhook', { method: 'POST', body, headers: { 'Content-Type': 'application/json', ...signSvixPayload(body, secret, id, t) } });
  };
  const bounced = (to: string, extra: Record<string, unknown> = {}) => ({ type: 'email.bounced', created_at: NOW.toISOString(), data: { email_id: 're_x', to: [to], ...extra } });

  it('rejects unsigned, wrongly signed and stale calls', async () => {
    const body = JSON.stringify(bounced('a@x.example'));
    expect((await app.request('/resend/webhook', { method: 'POST', body })).status).toBe(401);
    expect((await hook(bounced('a@x.example'), 'msg_1', undefined, `whsec_${Buffer.from('other').toString('base64')}`)).status).toBe(401);
    expect((await hook(bounced('a@x.example'), 'msg_2', Math.floor(NOW.getTime() / 1000) - 600)).status).toBe(401);
    // Signature over the raw body: one changed byte fails.
    const h = signSvixPayload(body, RWHSEC, 'msg_3', Math.floor(NOW.getTime() / 1000));
    expect((await app.request('/resend/webhook', { method: 'POST', body: body.replace('a@x', 'b@x'), headers: h })).status).toBe(401);
    expect(await sql`select * from mail_suppressions`).toHaveLength(0);
  });
  it('verifySvixSignature accepts any matching v1 signature in the list', () => {
    const h = signSvixPayload('{}', RWHSEC, 'msg_9', 1000);
    expect(verifySvixSignature('{}', { id: 'msg_9', timestamp: '1000', signature: `v1,AAAA ${h['svix-signature']}` }, RWHSEC, 1000_000)).toBe(true);
    expect(verifySvixSignature('{}', { id: 'msg_8', timestamp: '1000', signature: h['svix-signature'] }, RWHSEC, 1000_000)).toBe(false);
  });
  it('503 when RESEND_WEBHOOK_SECRET is not set', async () => {
    const bare = createApp(sql, { ...cfg, resendWebhookSecret: undefined }, { rooms: { deleteRoom: async () => {} } });
    expect((await bare.request('/resend/webhook', { method: 'POST', body: '{}' })).status).toBe(503);
  });

  it('hard bounce: global suppression, the outbox skips the address for every tenant; retries are ignored', async () => {
    const w = await webinar();
    await register(w.id, 'gone@x.example');
    const other = await createTenant(sql, 'Other', 'test');
    await register((await webinar(other.apiKey)).id, 'gone@x.example', other.apiKey);
    const res = await hook(bounced('Gone <GONE@x.example>', { bounce: { type: 'Permanent', subType: 'General' } }), 'msg_b1');
    expect(await res.json()).toEqual({ ok: true, suppressed: 1, scope: 'global' });
    expect(await (await hook(bounced('gone@x.example'), 'msg_b1')).json()).toEqual({ ok: true, duplicate: true });
    expect(await sql`select tenant_id, email, reason from mail_suppressions`).toEqual([{ tenant_id: null, email: 'gone@x.example', reason: 'bounce' }]);
    // The event log keeps the Resend email id, never the address.
    expect(JSON.stringify(await sql`select payload from events`)).not.toContain('gone@x.example');
    sentTo = [];
    await run();
    expect(sentTo).toEqual([]);
    const rows = await outboxOf('gone@x.example');
    expect(rows.length).toBeGreaterThan(0);
    // Due now: both confirmations, skipped. Reminders are skipped when they come due.
    expect(rows.filter((r) => r.kind === 'confirmation')).toMatchObject([{ status: 'skipped', last_error: 'suppressed' }, { status: 'skipped', last_error: 'suppressed' }]);
    NOW = new Date('2026-12-03T14:01:00Z'); // the 1 h reminders are due
    await run();
    expect(sentTo).toEqual([]);
    expect((await outboxOf('gone@x.example')).filter((r) => r.kind === 'reminder_1h').map((r) => r.last_error)).toEqual(['suppressed', 'suppressed']);
  });
  it('soft bounces and other events are ignored', async () => {
    expect(await (await hook(bounced('a@x.example', { bounce: { type: 'Transient' } }))).json()).toEqual({ ok: true, ignored: true, reason: 'soft_bounce' });
    expect(await (await hook({ type: 'email.delivered', data: { to: ['a@x.example'] } })).json()).toEqual({ ok: true, ignored: true });
    expect(await sql`select * from mail_suppressions`).toHaveLength(0);
  });
  it('complaint: suppressed only for the tenant that sent the mail', async () => {
    const w = await webinar(key, { starts_at: '2026-12-01T12:30:00Z' });
    await register(w.id, 'angry@x.example');
    await run(); // confirmation goes out, provider id stored
    const provider_id = (await sql<{ provider_id: string }[]>`select provider_id from mail_outbox where status = 'sent'`)[0]!.provider_id;
    const res = await hook({ type: 'email.complained', data: { email_id: provider_id, to: ['angry@x.example'] } });
    expect(await res.json()).toEqual({ ok: true, suppressed: 1, scope: 'tenant' });
    const other = await createTenant(sql, 'Other', 'test');
    await register((await webinar(other.apiKey, { starts_at: '2026-12-01T12:30:00Z' })).id, 'angry@x.example', other.apiKey);
    NOW = new Date('2026-12-01T12:31:00Z'); // the live mails of both webinars are due
    sentTo = [];
    await run();
    expect(sentTo).toEqual(['angry@x.example', 'angry@x.example']); // the other tenant's confirmation and live mail
    const skipped = await sql<{ tenant_id: string; kind: string }[]>`select tenant_id, kind from mail_outbox where last_error = 'suppressed'`;
    expect(skipped).toEqual([{ tenant_id: tenantId, kind: 'live' }]);
    const otherSent = await sql`select kind from mail_outbox where tenant_id = ${other.tenantId} and status = 'sent' order by kind`;
    expect(otherSent.map((r) => r.kind)).toEqual(['confirmation', 'live']);
  });
});

describe('billing gate', () => {
  const ctaPage = { ctas: [{ key: 'book', label: 'Book a call', url: 'https://cal.example/book' }] };
  const setup = async (lang: 'en' | 'nl' = 'en') => {
    const w = await webinar();
    if (lang === 'nl') await call('PATCH', `/v1/webinars/${w.id}/page`, { language: 'nl' });
    const reg = (await (await register(w.id, 'ann@x.example')).json()) as { id: string; join_token: string };
    return { w, reg };
  };
  const status = (s: string, since: Date | null = null) => sql`update tenants set billing_status = ${s}, past_due_since = ${since} where id = ${tenantId}`;

  it('billingOk: active, trialing, manual yes; past_due 7 days; canceled, refunded, unpaid no', () => {
    const now = new Date('2026-12-10T00:00:00Z');
    for (const s of ['active', 'trialing', 'manual']) expect(billingOk({ billing_status: s }, now)).toBe(true);
    for (const s of ['canceled', 'refunded', 'unpaid']) expect(billingOk({ billing_status: s }, now)).toBe(false);
    expect(billingOk({ billing_status: 'past_due', past_due_since: new Date(now.getTime() - PAST_DUE_GRACE_MS + 1) }, now)).toBe(true);
    expect(billingOk({ billing_status: 'past_due', past_due_since: new Date(now.getTime() - PAST_DUE_GRACE_MS) }, now)).toBe(false);
  });

  it.each(['canceled', 'refunded', 'unpaid'])('%s: public pages 410, no registrations, no mail; /v1 stays readable', async (s) => {
    const { w, reg } = await setup();
    await status(s);
    for (const path of [`/w/${w.slug}`, `/w/${w.slug}/join?r=${reg.join_token}`, `/embed/${w.id}?r=${reg.join_token}`]) {
      const res = await app.request(path);
      expect(res.status, path).toBe(410);
      const html = await res.text();
      expect(html).toContain('This webinar is no longer available');
      expect(html).not.toContain('<script');
      expect(res.headers.get('Content-Security-Policy')).toContain(`frame-ancestors ${SITE}`); // framable where the live page was
    }
    const form = await app.request(`/w/${w.slug}`, { method: 'POST', body: new URLSearchParams({ name: 'Bo', email: 'bo@x.example' }), headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
    expect(form.status).toBe(410);
    const pubHeaders = { Authorization: `Bearer ${pub}`, Origin: SITE, 'Content-Type': 'application/json' };
    const g = await app.request(`/public/v1/webinars/${w.id}`, { headers: pubHeaders });
    expect(g.status).toBe(410);
    expect(await code(g)).toBe('webinar_unavailable');
    const p = await app.request(`/public/v1/webinars/${w.id}/registrations`, { method: 'POST', headers: pubHeaders, body: JSON.stringify({ name: 'Bo', email: 'bo@x.example' }) });
    expect(p.status).toBe(410);
    expect((await app.request(`/public/v1/registrations/${reg.id}.ics`)).status).toBe(410);
    // API: writes 402, reads fine.
    const r = await register(w.id, 'bo@x.example');
    expect(r.status).toBe(402);
    expect(await code(r)).toBe('billing_inactive');
    expect((await call('GET', `/v1/webinars/${w.id}/registrations`)).status).toBe(200);
    expect((await sql`select count(*)::int as n from registrations`)[0]).toEqual({ n: 1 });
    // Mail: nothing goes. Gone for good: skipped with the reason. Unpaid can still pay: held, no attempt spent.
    sentTo = [];
    await run();
    expect(sentTo).toEqual([]);
    expect((await outboxOf('ann@x.example'))[0]).toMatchObject(s === 'unpaid'
      ? { status: 'pending', last_error: 'billing_hold', attempts: 0 }
      : { status: 'skipped', last_error: 'billing_inactive' });
  });

  it('past_due beyond the grace: mails are held, and go once the tenant is active again', async () => {
    await setup();
    await status('past_due', new Date(NOW.getTime() - 8 * 24 * 3600 * 1000));
    sentTo = [];
    await run();
    expect(sentTo).toEqual([]);
    expect((await outboxOf('ann@x.example'))[0]).toMatchObject({ status: 'pending', last_error: 'billing_hold', attempts: 0 });
    await status('active'); // invoice.paid
    NOW = new Date(NOW.getTime() + 61 * 60_000);
    await run();
    expect(sentTo).toContain('ann@x.example');
  });

  it('CTA links of a gated tenant answer 410 and log nothing', async () => {
    const w = await webinar();
    await call('PATCH', `/v1/webinars/${w.id}/page`, ctaPage);
    await status('canceled');
    const res = await app.request(`/c/${w.id}/book`, { headers: { 'X-Forwarded-For': '10.7.7.8' } });
    expect(res.status).toBe(410);
    expect(await res.text()).toContain('This webinar is no longer available');
    expect((await sql`select count(*)::int as n from funnel_events where type = 'cta_click'`)[0]).toEqual({ n: 0 });
  });

  it('the 410 page is in the page language (nl)', async () => {
    const { w } = await setup('nl');
    await status('canceled');
    const res = await app.request(`/w/${w.slug}`);
    const html = await res.text();
    expect(html).toContain('<html lang="nl">');
    expect(html).toContain('Dit webinar is niet meer beschikbaar');
    expect(html).toContain('Mogelijk gemaakt door Webinarclose');
  });

  it('the 410 page names the webinar and stays framable on the organiser site', async () => {
    const { w } = await setup();
    await sql`update tenants set allowed_origins = ${['https://org.example']} where id = ${tenantId}`;
    await status('canceled');
    const res = await app.request(`/w/${w.slug}`);
    expect(res.status).toBe(410);
    expect(await res.text()).toContain('Close more deals');
    expect(res.headers.get('Content-Security-Policy')).toContain('frame-ancestors https://org.example');
  });

  it('past_due: everything works during the 7 day grace, then the gate closes', async () => {
    const { w } = await setup();
    await status('past_due', new Date(NOW.getTime() - 6 * 24 * 3600 * 1000));
    expect((await app.request(`/w/${w.slug}`)).status).toBe(200);
    expect((await register(w.id, 'bo@x.example')).status).toBe(201);
    await status('past_due', new Date(NOW.getTime() - 8 * 24 * 3600 * 1000));
    expect((await app.request(`/w/${w.slug}`)).status).toBe(410);
    expect((await register(w.id, 'cy@x.example')).status).toBe(402);
  });

  it('anonymous CTA clicks: always redirected, at most 30 logged per address per webinar per 10 minutes', async () => {
    const w = await webinar();
    await call('PATCH', `/v1/webinars/${w.id}/page`, ctaPage);
    const reg = (await (await register(w.id, 'ann@x.example')).json()) as { join_token: string };
    const click = (q = '') => app.request(`/c/${w.id}/book${q}`, { headers: { 'X-Forwarded-For': '10.7.7.7' } });
    for (let i = 0; i < 35; i++) expect((await click()).status).toBe(302);
    const n = async () => ((await sql<{ n: number }[]>`select count(*)::int as n from funnel_events where type = 'cta_click'`)[0]!.n);
    expect(await n()).toBe(30);
    expect((await click(`?r=${reg.join_token}`)).status).toBe(302); // a registrant's click always counts
    expect(await n()).toBe(31);
  });
});

describe('branded 404 (#16) and the 410 page (#14) do not double up', () => {
  const HTML = { Accept: 'text/html,application/xhtml+xml' };
  const ctaPage = { ctas: [{ key: 'book', label: 'Book a call', url: 'https://cal.example/book' }] };
  const setup = async () => {
    const w = await webinar();
    await call('PATCH', `/v1/webinars/${w.id}/page`, ctaPage);
    const reg = (await (await register(w.id, 'ann@x.example')).json()) as { id: string; join_token: string };
    return { w, reg };
  };

  it('a gated AND deleted tenant is a 404 everywhere (deletion before billing), never the 410 page', async () => {
    const { w, reg } = await setup();
    await sql`update tenants set billing_status = 'canceled', deletion_requested_at = ${NOW} where id = ${tenantId}`;
    for (const path of [`/w/${w.slug}`, `/w/${w.slug}/join?r=${reg.join_token}`, `/w/${w.slug}/event.ics`, `/embed/${w.id}?r=${reg.join_token}`, `/c/${w.id}/book`]) {
      const res = await app.request(path, { headers: HTML });
      expect(res.status, path).toBe(404);
      const html = await res.text();
      expect(html, path).toContain('class="err"'); // the branded error page
      expect(html, path).not.toContain('no longer available');
      expect(res.headers.get('X-Content-Type-Options'), path).toBe('nosniff');
    }
    const form = await app.request(`/w/${w.slug}`, { method: 'POST', body: new URLSearchParams({ name: 'Bo', email: 'bo@x.example' }), headers: { ...HTML, 'Content-Type': 'application/x-www-form-urlencoded' } });
    expect(form.status).toBe(404);
    const g = await app.request(`/public/v1/webinars/${w.id}`, { headers: { Authorization: `Bearer ${pub}` } });
    expect(g.status).toBe(404);
    expect(await code(g)).toBe('not_found');
    const ics = await app.request(`/public/v1/registrations/${reg.id}.ics`);
    expect(ics.status).toBe(404);
    expect(await code(ics)).toBe('not_found');
  });

  it('gated /w/:slug/event.ics answers the 410 gone page, not a calendar file', async () => {
    const { w } = await setup();
    expect((await app.request(`/w/${w.slug}/event.ics`)).headers.get('Content-Type')).toMatch(/^text\/calendar/);
    await sql`update tenants set billing_status = 'canceled' where id = ${tenantId}`;
    const res = await app.request(`/w/${w.slug}/event.ics`);
    expect(res.status).toBe(410);
    expect(res.headers.get('Content-Type')).toMatch(/^text\/html/);
    expect(await res.text()).toContain('This webinar is no longer available');
  });

  it('the /c 410 page carries nosniff, a CSP without frames, no-store, and names the organiser', async () => {
    const { w } = await setup();
    await sql`update tenants set billing_status = 'canceled' where id = ${tenantId}`;
    const res = await app.request(`/c/${w.id}/book`, { headers: HTML });
    expect(res.status).toBe(410);
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
    const csp = res.headers.get('Content-Security-Policy') ?? '';
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(res.headers.get('Referrer-Policy')).toBe('no-referrer');
    const html = await res.text();
    expect(html).toContain('This webinar is no longer available');
    expect(html).toContain('Acme');
    expect(html).not.toContain('class="err"');
  });

  it('an unknown slug with Accept text/html is the branded 404; without Accept it stays JSON', async () => {
    const res = await app.request('/w/no-such-webinar', { headers: HTML });
    expect(res.status).toBe(404);
    expect(res.headers.get('Content-Type')).toMatch(/^text\/html/);
    expect(await res.text()).toContain('This webinar page does not exist');
    const json = await app.request('/w/no-such-webinar');
    expect(json.status).toBe(404);
    expect(await code(json)).toBe('not_found');
  });
});

describe('small fixes', () => {
  it('a ref_code collision is retried with a fresh code instead of a 500 (API and public)', async () => {
    const w = await webinar();
    await sql`alter table registrations alter column ref_code set default 'samecode00'`;
    try {
      expect((await register(w.id, 'one@x.example')).status).toBe(201);
      expect((await register(w.id, 'two@x.example')).status).toBe(201);
      const p = await app.request(`/public/v1/webinars/${w.id}/registrations`, {
        method: 'POST', headers: { Authorization: `Bearer ${pub}`, Origin: SITE, 'Content-Type': 'application/json', 'X-Forwarded-For': '10.6.6.6' },
        body: JSON.stringify({ name: 'Three', email: 'three@x.example' }),
      });
      expect(p.status).toBe(201);
      const codes = (await sql<{ ref_code: string }[]>`select ref_code from registrations`).map((r) => r.ref_code);
      expect(new Set(codes).size).toBe(3);
      expect(codes).toContain('samecode00');
    } finally {
      await sql`alter table registrations alter column ref_code set default substr(replace(gen_random_uuid()::text, '-', ''), 1, 10)`;
    }
  });

  it('Postgres errors are logged as code + constraint only, never row data', async () => {
    const w = await webinar();
    await register(w.id, 'secret.person@x.example');
    const e = await sql`insert into registrations (tenant_id, webinar_id, email, name) values (${tenantId}, ${w.id}, 'secret.person@x.example', 'Secret Person')`
      .catch((x: unknown) => x);
    expect(JSON.stringify(e, Object.getOwnPropertyNames(e))).toContain('secret.person'); // the raw error does carry it
    const logged = errorLog(e);
    expect(logged).toEqual(['postgres error', { code: '23505', constraint: 'registrations_webinar_id_email_key' }]);
    expect(JSON.stringify(logged)).not.toContain('secret');
    const other = new Error('boom');
    expect(errorLog(other)).toEqual([other]);
  });

  it('onError goes through errorLog', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    // A sql stand-in whose every query throws a Postgres-shaped error with row data in it.
    const thrower = () => { throw Object.assign(new Error('detail Key (email)=(x@y.example)'), { name: 'PostgresError', code: '23505', constraint_name: 'c1' }); };
    const a = createApp(thrower as never, cfg, { rooms: { deleteRoom: async () => {} } });
    const res = await a.request('/v1/webinars', { headers: { Authorization: 'Bearer wc_test_abc' } });
    expect(res.status).toBe(500);
    expect(spy).toHaveBeenCalledWith('postgres error', { code: '23505', constraint: 'c1' });
    expect(JSON.stringify(spy.mock.calls)).not.toContain('x@y.example');
    spy.mockRestore();
  });
});
