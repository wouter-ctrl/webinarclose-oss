import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { tick, type MailMessage, type SendMail } from '../src/mail.js';
import { applySchedule, copyKindOf, dueOf, fromHeader, fromName, replyTo, replyToHeader, scheduleOf } from '../src/mail-schedule.js';
import { startMcpApp } from './helpers/mcp.js';

// Host app round 2: per-mail on/off and timing (webinars.mail_schedule) through the scheduler, sender settings
// (From display name, Reply-To, footer) in the mail headers, account defaults and POST /v1/webinars/:id/duplicate.

const BASE = 'https://wc.example';
let NOW = new Date('2026-12-01T12:00:00Z');
const START = '2026-12-05T15:00:00Z';
let env: Awaited<ReturnType<typeof startMcpApp>>;
let A: { tenantId: string; apiKey: string }, B: { tenantId: string; apiKey: string };

beforeAll(async () => { env = await startMcpApp({ cfg: { publicUrl: BASE }, deps: { now: () => NOW } }); });
afterAll(async () => env.stop());
beforeEach(async () => {
  NOW = new Date('2026-12-01T12:00:00Z');
  await env.reset();
  A = await env.tenant('Acme');
  B = await env.tenant('Other');
  await env.sql`update tenants set billing_email = 'owner@acme.example' where id = ${A.tenantId}`;
});

const api = async (method: string, path: string, body?: unknown, key = A.apiKey) => {
  const res = await env.app.request(path, {
    method, headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() as any };
};
const webinar = async (extra: Record<string, unknown> = {}) =>
  (await api('POST', '/v1/webinars', { title: 'Close more deals', starts_at: START, duration_min: 45, max_viewers: 50, ...extra })).body as { id: string; slug: string; mail_schedule: unknown; page: any };
const register = async (id: string, email = 'pat@example.com') => (await api('POST', `/v1/webinars/${id}/registrations`, { email, name: 'Pat Doe' })).body;
const outbox = (id: string) => env.sql<{ kind: string; status: string; send_at: Date; last_error: string | null }[]>`
  select m.kind, m.status, m.send_at, m.last_error from mail_outbox m join registrations r on r.id = m.registration_id
  where r.webinar_id = ${id} order by m.kind`;
const recorder = () => {
  const sent: MailMessage[] = [];
  const send = Object.assign(async (m: MailMessage) => { sent.push(m); return { id: `re_${sent.length}` }; }, {
    batch: async (ms: MailMessage[]) => ms.map((m) => { sent.push(m); return { id: `re_${sent.length}` }; }),
  }) as SendMail;
  return { sent, run: () => tick(env.sql, { send, from: 'Webinarclose <noreply@example.com>', publicUrl: BASE, now: () => NOW }) };
};

describe('schedule helpers', () => {
  it('{} is the default schedule; patch keeps only what differs from it', () => {
    expect(scheduleOf({})).toEqual({ reminder_24h: { enabled: true, offset_minutes: -1440 }, reminder_1h: { enabled: true, offset_minutes: -60 }, live: { enabled: true, offset_minutes: 0 } });
    expect(scheduleOf({ reminder_1h: { offset_minutes: 99 } }).reminder_1h.offset_minutes).toBe(-60); // invalid stored value = default
    expect(dueOf({})).toEqual([['reminder_24h', -86_400_000], ['reminder_1h', -3_600_000], ['live', 0]]);
    expect(dueOf({ reminder_24h: { enabled: false } }).map(([k]) => k)).toEqual(['reminder_1h', 'live']);
    expect(applySchedule({}, { reminder_24h: { offset_minutes: -2880 } })).toEqual({ reminder_24h: { offset_minutes: -2880 } });
    expect(applySchedule({ reminder_24h: { offset_minutes: -2880 } }, { reminder_24h: { offset_minutes: -1440, enabled: true } })).toEqual({});
    expect(applySchedule({ live: { enabled: false } }, { live: null })).toEqual({});
    expect(copyKindOf('reminder_24h', {})).toBe('reminder_24h');
    expect(copyKindOf('reminder_24h', { reminder_24h: { offset_minutes: -60 } })).toBe('reminder_1h');
    expect(copyKindOf('reminder_1h', { reminder_1h: { offset_minutes: -30 } })).toBe('reminder_custom');
  });

  it('header values: no CR/LF, no address look-alikes, valid reply-to; fromHeader cleans again', () => {
    expect(fromName.safeParse('Northwind Academy').success).toBe(true);
    for (const bad of ['Evil\r\nBcc: x@y.z', 'a\nb', 'support@bank.example', 'Name <x@y.z>', 'Quote " me', 'back\\slash', '', 'x'.repeat(61), 'tab\there',
      'support\uFF20paypal.example', 'evil\u202Eexample', 'zero\u200Bwidth', 'Webinarclose Support', 'webinar-close billing', 'C1\u0085line'])
      expect(fromName.safeParse(bad).success, bad).toBe(false);
    expect(replyTo.safeParse('sales@acme.example').success).toBe(true);
    for (const bad of ['sales@acme.example\r\nBcc: x@y.z', 'not an email', 'a@b.c, d@e.f', `${'a'.repeat(250)}@b.cd`])
      expect(replyTo.safeParse(bad).success, bad).toBe(false);
    expect(fromHeader('Webinarclose <noreply@example.com>', 'Acme Sales')).toBe('"Acme Sales" <noreply@example.com>');
    expect(fromHeader('Webinarclose <noreply@example.com>', 'Evil\r\nBcc: "x" <a@b.c>')).toBe('"Evil Bcc: x a b.c" <noreply@example.com>');
    expect(fromHeader('Webinarclose <noreply@example.com>', null)).toBe('Webinarclose <noreply@example.com>');
    expect(fromHeader('Webinarclose <noreply@example.com>', 'a\u202Eb\u0085c\uFF20d')).toBe('"a b c d" <noreply@example.com>');
    expect(replyToHeader('x@y.z\r\nBcc: a@b.c', 'owner@acme.example')).toBe('owner@acme.example');
    expect(replyToHeader(null, null)).toBeUndefined();
  });
});

describe('scheduler follows webinars.mail_schedule', () => {
  it('an existing webinar ({}) keeps today: confirmation, 24 h, 1 h, at start', async () => {
    const w = await webinar();
    expect(w.mail_schedule).toEqual({});
    await register(w.id);
    expect((await outbox(w.id)).map((r) => [r.kind, r.send_at.toISOString()])).toEqual([
      ['confirmation', NOW.toISOString()], ['live', '2026-12-05T15:00:00.000Z'],
      ['reminder_1h', '2026-12-05T14:00:00.000Z'], ['reminder_24h', '2026-12-04T15:00:00.000Z'],
    ]);
  });

  it('off and other timing at registration; GET shows it; bounds 5 min to 7 days; confirmation always on', async () => {
    const w = await webinar();
    const p = await api('PATCH', `/v1/webinars/${w.id}/emails`, { reminder_24h: { offset_minutes: -2 * 1440 }, reminder_1h: { offset_minutes: -15 }, live: { enabled: false } });
    expect(p.status).toBe(200);
    const k = Object.fromEntries(p.body.kinds.map((x: any) => [x.kind, x]));
    expect(k.reminder_24h.send).toMatchObject({ offset_minutes: -2880, enabled: true, scheduled_at: '2026-12-03T15:00:00.000Z' });
    expect(k.reminder_24h.subject.default).toBe('Coming up: {title}'); // not "Tomorrow" when it goes 2 days before
    expect(k.reminder_1h.subject.default).toBe('Coming up: {title}');
    expect(k.live.send).toMatchObject({ enabled: false, scheduled_at: null });
    expect(k.confirmation.send).toMatchObject({ enabled: true, can_disable: false });
    await register(w.id);
    expect((await outbox(w.id)).map((r) => [r.kind, r.send_at.toISOString()])).toEqual([
      ['confirmation', NOW.toISOString()], ['reminder_1h', '2026-12-05T14:45:00.000Z'], ['reminder_24h', '2026-12-03T15:00:00.000Z'],
    ]);
    for (const bad of [{ reminder_1h: { offset_minutes: -4 } }, { reminder_1h: { offset_minutes: -10081 } }, { reminder_1h: { offset_minutes: 10 } },
      { confirmation: { enabled: false } }, { live: { offset_minutes: -10 } }, { reminder_1h: { offset_minutes: -30.5 } }]) {
      expect((await api('PATCH', `/v1/webinars/${w.id}/emails`, bad)).status, JSON.stringify(bad)).toBe(400);
    }
    const ok = await api('PATCH', `/v1/webinars/${w.id}/emails`, { reminder_1h: { offset_minutes: -5 }, reminder_24h: { offset_minutes: -10080 } });
    expect(ok.status).toBe(200);
  });

  it('a change after registration moves, skips and brings back queued reminders', async () => {
    const w = await webinar();
    await register(w.id);
    await api('PATCH', `/v1/webinars/${w.id}/emails`, { reminder_24h: { enabled: false }, reminder_1h: { offset_minutes: -30 } });
    let rows = Object.fromEntries((await outbox(w.id)).map((r) => [r.kind, r]));
    expect(rows.reminder_24h).toMatchObject({ status: 'skipped', last_error: 'mail_off' });
    expect(rows.reminder_1h!.send_at.toISOString()).toBe('2026-12-05T14:30:00.000Z');
    // on again: back as pending at its time; a later registrant gets it too
    await api('PATCH', `/v1/webinars/${w.id}/emails`, { reminder_24h: { enabled: true, offset_minutes: -2880 } });
    rows = Object.fromEntries((await outbox(w.id)).map((r) => [r.kind, r]));
    expect(rows.reminder_24h).toMatchObject({ status: 'pending', last_error: null });
    expect(rows.reminder_24h!.send_at.toISOString()).toBe('2026-12-03T15:00:00.000Z');
    // switched on when its time already passed: stays out
    await api('PATCH', `/v1/webinars/${w.id}/emails`, { reminder_24h: { enabled: false } });
    NOW = new Date('2026-12-04T12:00:00Z');
    await api('PATCH', `/v1/webinars/${w.id}/emails`, { reminder_24h: { enabled: true } });
    rows = Object.fromEntries((await outbox(w.id)).map((r) => [r.kind, r]));
    expect(rows.reminder_24h!.status).toBe('skipped');
  });

  it('a mail switched off is skipped at send time too; moving the webinar keeps the custom timing', async () => {
    const w = await webinar();
    await register(w.id);
    // A direct write (no reschedule): tick still honours it.
    await env.sql`update webinars set mail_schedule = ${env.sql.json({ live: { enabled: false } } as never)} where id = ${w.id}`;
    NOW = new Date('2026-12-05T15:00:30Z');
    const m = recorder();
    await m.run();
    expect(m.sent.map((x) => x.subject)).not.toContain('Starting now: Close more deals');
    expect((await outbox(w.id)).find((r) => r.kind === 'live')).toMatchObject({ status: 'skipped', last_error: 'mail_off' });

    const w2 = await webinar({ title: 'Second' });
    NOW = new Date('2026-12-01T12:00:00Z');
    await api('PATCH', `/v1/webinars/${w2.id}/emails`, { reminder_24h: { offset_minutes: -2880 } });
    await register(w2.id);
    await api('PATCH', `/v1/webinars/${w2.id}`, { starts_at: '2026-12-08T15:00:00Z' });
    expect((await outbox(w2.id)).find((r) => r.kind === 'reminder_24h')!.send_at.toISOString()).toBe('2026-12-06T15:00:00.000Z');
  });

  it('custom timing: neutral default text, stale after 1/24 of the lead time', async () => {
    const w = await webinar();
    await api('PATCH', `/v1/webinars/${w.id}/emails`, { reminder_24h: { offset_minutes: -2880 } });
    await register(w.id);
    NOW = new Date('2026-12-03T15:01:00Z');
    const m = recorder();
    await m.run();
    expect(m.sent.map((x) => x.subject)).toContain('Coming up: Close more deals');
    // late by more than 2 h (2 days / 24): skipped instead of sent
    const w2 = await webinar({ title: 'Late' });
    NOW = new Date('2026-12-01T12:00:00Z');
    await api('PATCH', `/v1/webinars/${w2.id}/emails`, { reminder_24h: { offset_minutes: -2880 } });
    await register(w2.id);
    NOW = new Date('2026-12-05T13:30:00Z');
    await m.run();
    expect((await outbox(w2.id)).find((r) => r.kind === 'reminder_24h')!.status).toBe('skipped');
  });

  it('a text save or a reset of texts never touches the queued backlog (code review H1, H2)', async () => {
    const w = await webinar();
    await register(w.id);
    // 20 minutes after the 24 h mark the 24 h reminder is still pending (a backlog draining, or held by the daily cap)
    NOW = new Date('2026-12-04T15:20:00Z');
    expect((await api('PATCH', `/v1/webinars/${w.id}/emails`, { live: { subject: 'Doors open' } })).status).toBe(200);
    expect((await api('PATCH', `/v1/webinars/${w.id}/emails`, { reminder_24h: { enabled: true, offset_minutes: -1440 } })).status).toBe(200); // same as now: no change
    expect((await outbox(w.id)).find((r) => r.kind === 'reminder_24h')!.status).toBe('pending');
    // switching live off moves only live; the 24 h backlog stays
    await api('PATCH', `/v1/webinars/${w.id}/emails`, { live: { enabled: false } });
    const rows = Object.fromEntries((await outbox(w.id)).map((r) => [r.kind, r]));
    expect(rows.reminder_24h!.status).toBe('pending');
    expect(rows.live).toMatchObject({ status: 'skipped', last_error: 'mail_off' });
    // live webinar: resetting a kind without own timing, or its texts, works (no 409)
    const w2 = await webinar({ title: 'Live one' });
    await api('PATCH', `/v1/webinars/${w2.id}/emails`, { reminder_1h: { subject: 'Soon' } });
    await env.sql`update webinars set status = 'live' where id = ${w2.id}`;
    expect((await api('PATCH', `/v1/webinars/${w2.id}/emails`, { reminder_1h: null })).status).toBe(200);
    expect((await api('PATCH', `/v1/webinars/${w2.id}/emails`, { reminder_24h: { subject: null, intro: null } })).status).toBe(200);
    expect((await api('PATCH', `/v1/webinars/${w2.id}/emails`, { reminder_24h: { offset_minutes: -2880 } })).status).toBe(409);
  });

  it('two reminders on at the same time are refused', async () => {
    const w = await webinar();
    const r = await api('PATCH', `/v1/webinars/${w.id}/emails`, { reminder_24h: { offset_minutes: -60 } });
    expect(r.status).toBe(400);
    expect((await api('PATCH', `/v1/webinars/${w.id}/emails`, { reminder_24h: { offset_minutes: -60 }, reminder_1h: { enabled: false } })).status).toBe(200);
    expect((await api('PATCH', '/v1/tenant', { mail_schedule: { reminder_24h: { offset_minutes: -60 } } })).status).toBe(400);
  });

  it('timing cannot change after the start (409), texts still can; other tenant 404', async () => {
    const w = await webinar();
    await env.sql`update webinars set status = 'ended' where id = ${w.id}`;
    expect((await api('PATCH', `/v1/webinars/${w.id}/emails`, { reminder_1h: { offset_minutes: -30 } })).status).toBe(409);
    expect((await api('PATCH', `/v1/webinars/${w.id}/emails`, { reminder_1h: { subject: 'Soon' } })).status).toBe(200);
    expect((await api('PATCH', `/v1/webinars/${w.id}/emails`, { live: { enabled: false } }, B.apiKey)).status).toBe(404);
  });
});

describe('Settings > Email in the mail headers', () => {
  it('From display name and Reply-To from the account; sending address stays ours; footer in the body', async () => {
    const s = await api('PATCH', '/v1/tenant', { mail_from_name: 'Acme Sales Team', mail_reply_to: 'sales@acme.example', mail_footer: 'Acme BV\nKeizersgracht 1, Amsterdam' });
    expect(s.status).toBe(200);
    expect(s.body).toMatchObject({ mail_from_name: 'Acme Sales Team', mail_reply_to: 'sales@acme.example' });
    const w = await webinar();
    await register(w.id);
    const m = recorder();
    await m.run();
    const conf = m.sent.find((x) => x.subject.startsWith("You're registered"))!;
    expect(conf.from).toBe('"Acme Sales Team" <noreply@example.com>');
    expect(conf.replyTo).toBe('sales@acme.example');
    expect(conf.text).toContain('Acme BV\nKeizersgracht 1, Amsterdam');
    expect(conf.html).toContain('Acme BV<br>Keizersgracht 1, Amsterdam');
    // test mail uses the same sender
    await api('POST', `/v1/webinars/${w.id}/emails/test`, { kind: 'reminder_1h' });
    await m.run();
    expect(m.sent.at(-1)).toMatchObject({ from: '"Acme Sales Team" <noreply@example.com>', replyTo: 'sales@acme.example', to: 'owner@acme.example' });
  });

  it('header injection is refused at the API and nothing is stored; the footer is escaped', async () => {
    for (const body of [{ mail_from_name: 'Acme\r\nBcc: victim@example.com' }, { mail_reply_to: 'a@b.cd\r\nBcc: victim@example.com' },
      { mail_reply_to: 'a@b.cd\nX: y' }, { mail_from_name: 'billing@bank.example' }, { name: 'Acme\nBcc: x' }, { mail_reply_to: 'a@b.cd, c@d.ef' }]) {
      expect((await api('PATCH', '/v1/tenant', body)).status, JSON.stringify(body)).toBe(400);
    }
    const [t] = await env.sql<{ mail_from_name: string | null; mail_reply_to: string | null }[]>`select mail_from_name, mail_reply_to from tenants where id = ${A.tenantId}`;
    expect(t).toEqual({ mail_from_name: null, mail_reply_to: null });
    // The DB refuses it too (a direct write cannot store a header line break).
    await expect(env.sql`update tenants set mail_from_name = ${'a\r\nb'} where id = ${A.tenantId}`).rejects.toThrow();
    await expect(env.sql`update tenants set mail_reply_to = ${'a@b.c\r\nBcc: d@e.f'} where id = ${A.tenantId}`).rejects.toThrow();
    await api('PATCH', '/v1/tenant', { mail_footer: '<script>alert(1)</script>' });
    const w = await webinar();
    await register(w.id);
    const m = recorder();
    await m.run();
    expect(m.sent[0]!.html).not.toContain('<script>alert(1)');
    expect(m.sent[0]!.html).toContain('&lt;script&gt;');
    expect(m.sent[0]!.replyTo).toBe('owner@acme.example'); // no own reply-to: the account email, as before
    expect(m.sent[0]!.from).toBe('Webinarclose <noreply@example.com>');
  });

  it('PATCH /v1/tenant needs admin; read keys see the settings; each tenant only its own', async () => {
    const read = (await api('POST', '/v1/keys', { scope: 'read' })).body.api_key ?? (await api('POST', '/v1/keys', { scope: 'read' })).body.key;
    expect((await api('PATCH', '/v1/tenant', { mail_from_name: 'X' }, read)).status).toBe(403);
    await api('PATCH', '/v1/tenant', { mail_from_name: 'Acme', name: 'Acme Academy' });
    expect((await api('GET', '/v1/tenant', undefined, read)).body).toMatchObject({ name: 'Acme Academy', mail_from_name: 'Acme' });
    expect((await api('GET', '/v1/tenant', undefined, B.apiKey)).body).toMatchObject({ name: 'Other', mail_from_name: null });
  });
});

describe('account defaults and duplicate', () => {
  it('new webinars copy page_defaults and the default mail schedule; request fields win', async () => {
    const r = await api('PATCH', '/v1/tenant', { page_defaults: { brand_color: '#123456', language: 'nl', timezone: 'Europe/Amsterdam' }, mail_schedule: { reminder_1h: { offset_minutes: -30 } } });
    expect(r.status).toBe(200);
    expect((await api('PATCH', '/v1/tenant', { page_defaults: { brand_color: 'red' } })).status).toBe(400);
    expect((await api('PATCH', '/v1/tenant', { mail_schedule: { reminder_1h: { offset_minutes: -1 } } })).status).toBe(400);
    const w = await webinar({ page: { language: 'en' } });
    expect(w.page).toMatchObject({ brand_color: '#123456', language: 'en', timezone: 'Europe/Amsterdam' });
    expect(w.mail_schedule).toEqual({ reminder_1h: { offset_minutes: -30 } });
    const other = await webinar({}).then(() => api('POST', '/v1/webinars', { title: 'B', starts_at: START, duration_min: 30, max_viewers: 10 }, B.apiKey));
    expect(other.body.page.brand_color).toBeUndefined();
  });

  it('duplicate: same page, texts, timing and settings, new date and slug, no registrations; isolation and scope', async () => {
    const w = await webinar({ emails_enabled: true, link_delivery: 'email_only', page: { title: 'Page title', description: 'About', replay: { enabled: true, deadline_at: '2026-12-20T00:00:00Z' } } });
    await api('PATCH', `/v1/webinars/${w.id}/emails`, { reminder_24h: { subject: 'See you, {first_name|friend}', offset_minutes: -2880 } });
    await register(w.id);
    const d = await api('POST', `/v1/webinars/${w.id}/duplicate`, { starts_at: '2027-01-12T15:00:00Z' });
    expect(d.status).toBe(201);
    expect(d.body).toMatchObject({ title: 'Close more deals', status: 'scheduled', duration_min: 45, link_delivery: 'email_only', mail_schedule: { reminder_24h: { offset_minutes: -2880 } } });
    expect(d.body.id).not.toBe(w.id);
    expect(d.body.slug).not.toBe(w.slug);
    expect(d.body.page).toMatchObject({ title: 'Page title', description: 'About', replay: { enabled: true }, mail: { reminder_24h: { subject: 'See you, {first_name|friend}' } } });
    expect(d.body.page.replay.deadline_at).toBeUndefined();
    expect((await api('GET', `/v1/webinars/${d.body.id}/registrations`)).body.data).toEqual([]);
    expect((await api('POST', `/v1/webinars/${w.id}/duplicate`, { starts_at: '2027-01-12T15:00:00Z' }, B.apiKey)).status).toBe(404);
    expect((await api('POST', `/v1/webinars/${w.id}/duplicate`, {})).status).toBe(400);
    expect((await api('POST', `/v1/webinars/${w.id}/duplicate`, { starts_at: '2027-01-12T15:00:00Z', slug: d.body.slug })).status).toBe(409);
    const read = (await api('POST', '/v1/keys', { scope: 'read' })).body;
    expect((await api('POST', `/v1/webinars/${w.id}/duplicate`, { starts_at: '2027-01-12T15:00:00Z' }, read.api_key ?? read.key)).status).toBe(403);
  });
});
