import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp, type Config } from '../src/app.js';
import type { Sql } from '../src/db.js';
import { resendReceiver, tick, type MailMessage, type ReceivedEmail, type SendMail } from '../src/mail.js';
import { signSvixPayload, SUPPORT_FORWARDS_PER_SENDER_HOUR } from '../src/suppressions.js';
import { startDb } from './helpers/pglite.js';

const RWHSEC = `whsec_${Buffer.from('resend-test-secret-0123456789').toString('base64')}`;
const cfg: Config = {
  livekitUrl: 'ws://127.0.0.1:1', livekitApiKey: 'devkey', livekitApiSecret: 'x'.repeat(32),
  publicUrl: 'https://wc.example', trustProxy: true, resendWebhookSecret: RWHSEC, supportForwardTo: 'owner@mailbox.example',
};
const NOW = new Date('2026-12-01T12:00:00Z');

let db: Awaited<ReturnType<typeof startDb>>;
let sql: Sql;
let fetched: string[] = [];
let mails: Record<string, ReceivedEmail> = {};
const fetchReceived = async (id: string) => { fetched.push(id); const m = mails[id]; if (!m) throw new Error('404'); return m; };
const appWith = (c: Partial<Config> = {}) => createApp(sql, { ...cfg, ...c }, { now: () => NOW, rooms: { deleteRoom: async () => {} }, fetchReceived });
let app: ReturnType<typeof createApp>;

let sent: MailMessage[] = [];
const send: SendMail = async (m) => { sent.push(m); return { id: `re_out_${sent.length}` }; };
const run = () => tick(sql, { send, from: 'Webinarclose <noreply@example.com>', publicUrl: 'https://wc.example', now: () => NOW });

const received = (id: string, from = 'Ann Visitor <Ann@Visitor.example>', extra: Partial<ReceivedEmail> = {}): ReceivedEmail => (mails[id] = {
  id, from, to: ['support@example.com'], subject: 'Cannot log in', text: 'Hi, my login link expired.\nAnn', html: '<p>Hi, <b>my</b> login link expired.</p><script>x()</script>',
  created_at: '2026-12-01T11:59:00.000Z', headers: { from }, ...extra,
});
const hook = (emailId: string, a = app, svixId = `msg_${emailId}`) => {
  const body = JSON.stringify({ type: 'email.received', created_at: NOW.toISOString(), data: { email_id: emailId, from: 'x', to: ['support@example.com'] } });
  return a.request('/resend/webhook', { method: 'POST', body, headers: { 'Content-Type': 'application/json', ...signSvixPayload(body, RWHSEC, svixId, Math.floor(NOW.getTime() / 1000)) } });
};
const forwards = () => sql`select status, to_email, tenant_id, last_error from mail_outbox where kind = 'support_forward' order by created_at, id`;

beforeAll(async () => {
  db = await startDb();
  sql = db.sql;
  app = appWith();
});
afterAll(async () => db.stop());
beforeEach(async () => {
  await sql`truncate support_messages, mail_outbox cascade`;
  fetched = []; mails = {}; sent = [];
});

describe('support inbox (Resend email.received)', () => {
  it('requires a valid signature: unsigned or wrongly signed calls store nothing and fetch nothing', async () => {
    received('em_1');
    const body = JSON.stringify({ type: 'email.received', data: { email_id: 'em_1' } });
    expect((await app.request('/resend/webhook', { method: 'POST', body })).status).toBe(401);
    const bad = signSvixPayload(body, `whsec_${Buffer.from('other').toString('base64')}`, 'msg_x', Math.floor(NOW.getTime() / 1000));
    expect((await app.request('/resend/webhook', { method: 'POST', body, headers: bad })).status).toBe(401);
    expect(fetched).toEqual([]);
    expect(await sql`select * from support_messages`).toHaveLength(0);
  });

  it('stores the fetched mail with status new and queues one forward; a duplicate webhook does nothing', async () => {
    received('em_2');
    expect(await (await hook('em_2')).json()).toEqual({ ok: true, stored: true, forwarded: true });
    expect(fetched).toEqual(['em_2']);
    const [m] = await sql`select * from support_messages`;
    expect(m).toMatchObject({ resend_email_id: 'em_2', from_email: 'ann@visitor.example', from_header: 'Ann Visitor <Ann@Visitor.example>',
      to_emails: ['support@example.com'], subject: 'Cannot log in', text: 'Hi, my login link expired.\nAnn', status: 'new' });
    expect(m!.received_at).toEqual(new Date('2026-12-01T11:59:00.000Z'));
    // Same event again (Resend retry, same svix id) and the same mail under a new svix id: no second fetch, row or forward.
    expect(await (await hook('em_2')).json()).toEqual({ ok: true, duplicate: true });
    expect(await (await hook('em_2', app, 'msg_other')).json()).toEqual({ ok: true, duplicate: true });
    expect(fetched).toEqual(['em_2']);
    expect(await sql`select * from support_messages`).toHaveLength(1);
    expect(await forwards()).toEqual([{ status: 'pending', to_email: 'owner@mailbox.example', tenant_id: null, last_error: null }]);
  });

  it('the outbox sends the forward from support@, Reply-To the sender, [Support] subject, header + text body', async () => {
    received('em_3');
    await hook('em_3');
    await run();
    expect(sent).toHaveLength(1);
    const f = sent[0]!;
    expect(f).toMatchObject({ to: 'owner@mailbox.example', from: 'Webinarclose <noreply@example.com>', replyTo: 'ann@visitor.example', subject: '[Support] Cannot log in' });
    expect(f.text).toBe('From: Ann Visitor <Ann@Visitor.example>\nTo: support@example.com\nDate: Tue, 01 Dec 2026 11:59:00 GMT\n\nHi, my login link expired.\nAnn');
    expect(f.html).not.toContain('<b>');
    expect(f.html).toContain('From: Ann Visitor &lt;Ann@Visitor.example&gt;');
    expect(await forwards()).toMatchObject([{ status: 'sent' }]);
    await run();
    expect(sent).toHaveLength(1);
  });

  it('html-only mail: the forward carries escaped text, never the html or its scripts', async () => {
    received('em_4', 'bob@b.example', { text: null, subject: 'Hi <there>' });
    await hook('em_4');
    await run();
    expect(sent[0]!.text).toContain('Hi, my login link expired.');
    expect(sent[0]!.text).not.toMatch(/<p>|<script|x\(\)/);
    expect(sent[0]!.html).not.toMatch(/<p>|<script|<b>/);
    expect(sent[0]!.subject).toBe('[Support] Hi <there>');
  });

  it('loop guard: mail from our own domain is stored but never forwarded', async () => {
    received('em_5', 'Webinarclose <noreply@example.com>');
    received('em_6', 'bounce@mail.example.com');
    expect(await (await hook('em_5')).json()).toEqual({ ok: true, stored: true, forwarded: false, reason: 'own_domain' });
    expect(await (await hook('em_6')).json()).toEqual({ ok: true, stored: true, forwarded: false, reason: 'own_domain' });
    expect(await sql`select * from support_messages`).toHaveLength(2);
    expect(await forwards()).toEqual([]);
  });

  it('no WC_SUPPORT_FORWARD_TO: stored, no forward queued', async () => {
    received('em_7');
    expect(await (await hook('em_7', appWith({ supportForwardTo: undefined }))).json()).toEqual({ ok: true, stored: true, forwarded: false, reason: 'no_forward_address' });
    expect(await sql`select * from support_messages`).toHaveLength(1);
    expect(await forwards()).toEqual([]);
    await run();
    expect(sent).toEqual([]);
  });

  it('caps forwards per sender per hour; the mail is still stored', async () => {
    for (let i = 0; i <= SUPPORT_FORWARDS_PER_SENDER_HOUR; i++) { received(`em_r${i}`); await hook(`em_r${i}`); }
    expect(await sql`select * from support_messages`).toHaveLength(SUPPORT_FORWARDS_PER_SENDER_HOUR + 1);
    expect(await forwards()).toHaveLength(SUPPORT_FORWARDS_PER_SENDER_HOUR);
    received('em_other', 'carl@c.example');
    expect(await (await hook('em_other')).json()).toMatchObject({ forwarded: true });
  });

  it('a failed fetch answers 502 (Resend retries) and stores nothing; no API key answers 503', async () => {
    const r = await hook('em_missing');
    expect(r.status).toBe(502);
    expect(await sql`select * from support_messages`).toHaveLength(0);
    const bare = createApp(sql, cfg, { now: () => NOW, rooms: { deleteRoom: async () => {} } });
    expect((await hook('em_missing', bare)).status).toBe(503);
  });

  it('a deleted message skips its pending forward', async () => {
    received('em_8');
    await hook('em_8');
    await sql`delete from support_messages`;
    expect(await forwards()).toEqual([]); // on delete cascade
    await run();
    expect(sent).toEqual([]);
  });

  it('resendReceiver calls GET /emails/receiving/{id} with the API key', async () => {
    const calls: [string, RequestInit | undefined][] = [];
    const f = (async (url: string, init?: RequestInit) => {
      calls.push([url, init]);
      return new Response(JSON.stringify({ object: 'email', id: 'em_9', from: 'a@x.example', to: ['support@example.com'], subject: 's', text: 't', html: null, created_at: NOW.toISOString() }));
    }) as typeof fetch;
    const m = await resendReceiver({ apiKey: 're_key', apiUrl: 'https://api.resend.test/' }, f)('em_9');
    expect(m).toMatchObject({ id: 'em_9', from: 'a@x.example', text: 't' });
    expect(calls[0]![0]).toBe('https://api.resend.test/emails/receiving/em_9');
    expect((calls[0]![1]!.headers as Record<string, string>).Authorization).toBe('Bearer re_key');
    const notFound = (async () => new Response(JSON.stringify({ name: 'not_found', message: 'Email not found' }), { status: 404 })) as typeof fetch;
    await expect(resendReceiver({ apiKey: 'k' }, notFound)('nope')).rejects.toThrow(/404/);
  });
});
