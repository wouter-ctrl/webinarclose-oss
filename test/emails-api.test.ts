import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { tick, type MailMessage, type SendMail } from '../src/mail.js';
import { startMcpApp } from './helpers/mcp.js';

// GET/PATCH /v1/webinars/:id/emails and POST /v1/webinars/:id/emails/test on PGlite; mail goes to a recording mock sender.

const BASE = 'https://wc.example';
let NOW = new Date('2026-12-01T12:00:00Z');
const START = '2026-12-03T15:00:00Z';
let env: Awaited<ReturnType<typeof startMcpApp>>;
let A: { tenantId: string; apiKey: string }, B: { tenantId: string; apiKey: string };

beforeAll(async () => { env = await startMcpApp({ cfg: { publicUrl: BASE }, deps: { now: () => NOW } }); });
afterAll(async () => env.stop());
beforeEach(async () => {
  NOW = new Date('2026-12-01T12:00:00Z');
  await env.reset();
  A = await env.tenant('Acme');
  B = await env.tenant('Other');
});

const api = async (method: string, path: string, body?: unknown, key = A.apiKey) => {
  const res = await env.app.request(path, {
    method, headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() as any };
};
const webinar = async (page?: Record<string, unknown>) =>
  (await api('POST', '/v1/webinars', { title: 'Close more deals', starts_at: START, duration_min: 45, max_viewers: 50, ...(page ? { page } : {}) })).body as { id: string; slug: string };
const recorder = () => {
  const sent: MailMessage[] = [];
  const send = Object.assign(async (m: MailMessage) => { sent.push(m); return { id: `re_${sent.length}` }; }, {
    batch: async (ms: MailMessage[]) => ms.map((m) => { sent.push(m); return { id: `re_${sent.length}` }; }),
  }) as SendMail;
  return { sent, run: () => tick(env.sql, { send, from: 'Webinarclose <noreply@example.com>', publicUrl: BASE, now: () => NOW }) };
};

describe('GET /v1/webinars/:id/emails', () => {
  it('defaults per kind with offsets, previews and merge fields', async () => {
    const w = await webinar({ fields: [{ key: 'company' }, { key: 'role', label: 'Role' }] });
    const r = await api('GET', `/v1/webinars/${w.id}/emails`);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ webinar_id: w.id, language: 'en', emails_enabled: true });
    expect(r.body.merge_fields).toEqual(['first_name', 'name', 'company', 'webinar_title', 'title', 'host', 'company', 'role']);
    expect(r.body.kinds.map((k: any) => [k.kind, k.send.when, k.send.offset_minutes, k.send.scheduled_at])).toEqual([
      ['confirmation', 'on_registration', null, null],
      ['reminder_24h', 'before_start', -1440, '2026-12-02T15:00:00.000Z'],
      ['reminder_1h', 'before_start', -60, '2026-12-03T14:00:00.000Z'],
      ['live', 'at_start', 0, START.replace('Z', '.000Z')],
    ]);
    expect(r.body.kinds[0].subject).toEqual({ effective: "You're registered: {title}", default: "You're registered: {title}", overridden: false, preview: "You're registered: Close more deals" });
    expect(r.body.kinds[3].intro.preview).toBe('Close more deals is starting now. Your seat is waiting.');
  });

  it('Dutch defaults for an nl page; 404 for another tenant or a bad id', async () => {
    const w = await webinar({ language: 'nl' });
    const r = await api('GET', `/v1/webinars/${w.id}/emails`);
    expect(r.body.language).toBe('nl');
    expect(r.body.kinds[1].subject.default).toBe('Morgen: {title}');
    expect((await api('GET', `/v1/webinars/${w.id}/emails`, undefined, B.apiKey)).status).toBe(404);
    expect((await api('GET', '/v1/webinars/nope/emails')).status).toBe(404);
  });
});

describe('PATCH /v1/webinars/:id/emails', () => {
  it('overrides per field, keeps the rest of the page, null resets a field or a whole kind', async () => {
    const w = await webinar({ title: 'Deals live', fields: [{ key: 'company' }] });
    const r = await api('PATCH', `/v1/webinars/${w.id}/emails`, {
      reminder_24h: { subject: 'Tomorrow, {first_name|friend}: {webinar_title}' },
      live: { subject: 'Live now', intro: 'Come in, {company|team}.' },
    });
    expect(r.status).toBe(200);
    const k24 = r.body.kinds.find((k: any) => k.kind === 'reminder_24h');
    expect(k24.subject).toEqual({ effective: 'Tomorrow, {first_name|friend}: {webinar_title}', default: 'Tomorrow: {title}', overridden: true, preview: 'Tomorrow, friend: Deals live' });
    expect(k24.intro.overridden).toBe(false);
    const [row] = await env.sql<{ page: any }[]>`select page from webinars where id = ${w.id}`;
    expect(row!.page).toMatchObject({ title: 'Deals live', fields: [{ key: 'company' }], mail: { reminder_24h: { subject: 'Tomorrow, {first_name|friend}: {webinar_title}' }, live: { subject: 'Live now', intro: 'Come in, {company|team}.' } } });
    // null field, null kind
    await api('PATCH', `/v1/webinars/${w.id}/emails`, { live: { subject: null } });
    expect((await env.sql<{ page: any }[]>`select page from webinars where id = ${w.id}`)[0]!.page.mail.live).toEqual({ intro: 'Come in, {company|team}.' });
    await api('PATCH', `/v1/webinars/${w.id}/emails`, { live: null, reminder_24h: { subject: null } });
    const after = (await env.sql<{ page: any }[]>`select page from webinars where id = ${w.id}`)[0]!.page;
    expect(after.mail).toBeUndefined();
    expect(after.title).toBe('Deals live');
    // The registrant mail uses the override (rendered by the existing outbox).
    await api('PATCH', `/v1/webinars/${w.id}/emails`, { confirmation: { subject: 'Seat saved for {first_name|you}' } });
    await api('POST', `/v1/webinars/${w.id}/registrations`, { email: 'ann@x.example', name: 'Ann Smith' });
    const { sent, run } = recorder();
    await run();
    expect(sent.find((m) => m.to === 'ann@x.example')!.subject).toBe('Seat saved for Ann');
  });

  it('strict: unknown kinds and fields, unknown merge fields, multi-line subjects, empty bodies are 400', async () => {
    const w = await webinar();
    const bad = async (body: unknown) => (await api('PATCH', `/v1/webinars/${w.id}/emails`, body)).body.error;
    expect((await bad({ followup: { subject: 'x' } })).details.unknown_fields).toEqual(['followup']);
    expect((await bad({ live: { subject: 'x', body: 'y' } })).details.unknown_fields).toEqual(['live.body']);
    expect((await bad({ live: { subject: 'Hi {nickname}' } })).message).toBe('Request body is invalid');
    expect(JSON.stringify(await bad({ live: { subject: 'Hi {nickname}' } }))).toContain('unknown merge field(s): nickname');
    expect((await bad({ live: { subject: 'a\nb' } })).code).toBe('invalid_request');
    expect((await bad({ live: { intro: 'x'.repeat(1001) } })).code).toBe('invalid_request');
    expect((await bad({ live: { subject: '' } })).code).toBe('invalid_request');
    expect((await bad({})).code).toBe('invalid_request');
    expect((await api('PATCH', `/v1/webinars/${w.id}/emails`, { live: { subject: 'x' } }, B.apiKey)).status).toBe(404);
    expect((await env.sql<{ page: any }[]>`select page from webinars where id = ${w.id}`)[0]!.page).toEqual({});
  });
});

describe('POST /v1/webinars/:id/emails/test', () => {
  it('409 no_account_email when the account has no email address', async () => {
    const w = await webinar();
    const r = await api('POST', `/v1/webinars/${w.id}/emails/test`, { kind: 'confirmation' });
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe('no_account_email');
    expect(await env.sql`select 1 from mail_outbox`).toHaveLength(0);
  });

  it('goes only to the account owner: no recipient field; the tick sends a [Test] sample with the current texts', async () => {
    await env.sql`update tenants set billing_email = 'Owner@Acme.example' where id = ${A.tenantId}`;
    const w = await webinar({ language: 'nl' });
    await api('PATCH', `/v1/webinars/${w.id}/emails`, { reminder_24h: { subject: 'Morgen al, {first_name|daar}!' } });
    expect((await api('POST', `/v1/webinars/${w.id}/emails/test`, { kind: 'reminder_24h', to: 'victim@x.example' })).body.error.details.unknown_fields).toEqual(['to']);
    expect((await api('POST', `/v1/webinars/${w.id}/emails/test`, { kind: 'followup' })).status).toBe(400);
    expect((await api('POST', `/v1/webinars/${w.id}/emails/test`, {})).status).toBe(400);
    const r = await api('POST', `/v1/webinars/${w.id}/emails/test`, { kind: 'reminder_24h' });
    expect(r.status).toBe(202);
    expect(r.body).toMatchObject({ queued: true, kind: 'reminder_24h', to: 'owner@acme.example', webinar_id: w.id });
    const box = await env.sql`select kind, to_email, registration_id, meta, lang from mail_outbox`;
    expect(box).toEqual([{ kind: 'test', to_email: 'owner@acme.example', registration_id: null, meta: { webinar_id: w.id, kind: 'reminder_24h' }, lang: 'nl' }]);
    const { sent, run } = recorder();
    expect(await run()).toEqual({ sent: 1, skipped: 0, failed: 0 });
    const m = sent[0]!;
    expect(m.to).toBe('owner@acme.example');
    expect(m.subject).toBe('[Test] Morgen al, daar!');
    expect(m.text).toContain('Dit is een testmail.');
    expect(m.text).toContain(`${BASE}/w/${w.slug}`);
    expect(m.text).not.toContain('/join?r=');
    expect(m.html).toContain('Dit is een testmail.');
    for (const s of [m.subject, m.html, m.text]) expect(s).not.toMatch(/[\u2013\u2014]/);
    expect((await env.sql`select status from mail_outbox`)[0]!.status).toBe('sent');
  });

  it('a suppressed owner address or a stale test row is skipped, not sent', async () => {
    await env.sql`update tenants set billing_email = 'owner@acme.example' where id = ${A.tenantId}`;
    const w = await webinar();
    await api('POST', `/v1/webinars/${w.id}/emails/test`, { kind: 'live' });
    await env.sql`insert into mail_suppressions (tenant_id, email, reason) values (null, 'owner@acme.example', 'bounce')`;
    const { sent, run } = recorder();
    expect(await run()).toEqual({ sent: 0, skipped: 1, failed: 0 });
    await env.sql`delete from mail_suppressions`;
    await api('POST', `/v1/webinars/${w.id}/emails/test`, { kind: 'live' });
    NOW = new Date(NOW.getTime() + 61 * 60_000);
    expect(await run()).toEqual({ sent: 0, skipped: 1, failed: 0 });
    expect(sent).toHaveLength(0);
  });

  it('10 per hour per account, then 429 rate_limited; 404 for another tenant', async () => {
    await env.sql`update tenants set billing_email = 'owner@acme.example' where id = ${A.tenantId}`;
    const w = await webinar();
    for (let i = 0; i < 10; i++) expect((await api('POST', `/v1/webinars/${w.id}/emails/test`, { kind: 'confirmation' })).status).toBe(202);
    const r = await api('POST', `/v1/webinars/${w.id}/emails/test`, { kind: 'confirmation' });
    expect(r.status).toBe(429);
    expect(r.body.error.code).toBe('rate_limited');
    NOW = new Date(NOW.getTime() + 61 * 60_000);
    expect((await api('POST', `/v1/webinars/${w.id}/emails/test`, { kind: 'confirmation' })).status).toBe(202);
    expect((await api('POST', `/v1/webinars/${w.id}/emails/test`, { kind: 'confirmation' }, B.apiKey)).status).toBe(404);
  });
});

describe('MCP tools', () => {
  it('get_email_texts, update_email_texts, send_test_email', async () => {
    await env.sql`update tenants set billing_email = 'owner@acme.example' where id = ${A.tenantId}`;
    const w = await webinar();
    const client = await env.connect(A.apiKey);
    const get = await env.tool(client, 'get_email_texts', { webinar_id: w.id });
    expect(get.result).toBe('ok');
    expect(get.data.kinds).toHaveLength(4);
    const upd = await env.tool(client, 'update_email_texts', { webinar_id: w.id, reminder_1h: { subject: 'One hour to go: {webinar_title}' } });
    expect(upd.data.kinds[2].subject).toMatchObject({ overridden: true, preview: 'One hour to go: Close more deals' });
    expect(await env.tool(client, 'update_email_texts', { webinar_id: w.id, live: { subject: '{bogus}' } })).toMatchObject({ result: 'error', error_code: 'invalid_request' });
    expect(await env.tool(client, 'send_test_email', { webinar_id: w.id, kind: 'reminder_1h' })).toMatchObject({ result: 'ok', data: { to: 'owner@acme.example' } });
    const read = await env.connect(A.apiKey, { scope: 'read' });
    expect((await read.listTools()).tools.map((t) => t.name)).toEqual(expect.arrayContaining(['get_email_texts', 'get_call_list', 'get_lead_context']));
    expect((await read.listTools()).tools.map((t) => t.name)).not.toContain('send_test_email');
  });
});
