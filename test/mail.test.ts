import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { connect, migrate } from '../src/db.js';
import { createTenant } from '../src/keys.js';
import { MAX_ATTEMPTS, resendSender, tick, type MailMessage, type SendMail } from '../src/mail.js';
import { MAIL_COPY, greetingName } from '../src/mail-templates.js';

// Tests truncate tables: refuse anything but the local dev database.
const dbUrl = new URL(process.env.WC_DATABASE_URL ?? 'postgres://unset');
if (!['127.0.0.1', 'localhost'].includes(dbUrl.hostname)) throw new Error(`refusing to test against ${dbUrl.hostname}`);

const BASE = 'https://wc.example';
const cfg = { ...loadConfig(), publicUrl: BASE, trustProxy: true };
const sql = connect();
let NOW = new Date('2026-12-01T12:00:00Z');
const app = createApp(sql, cfg, { now: () => NOW });
const START = '2026-12-03T15:00:00Z'; // 51 h after NOW

let key: string, pub: string, ip = 0;
const SITE = 'https://www.client.example';
const call = (method: string, path: string, body?: unknown, auth = key, extra: Record<string, string> = {}) =>
  app.request(path, {
    method, body: body === undefined ? undefined : JSON.stringify(body),
    headers: { Authorization: `Bearer ${auth}`, 'Content-Type': 'application/json', 'X-Forwarded-For': `10.9.0.${++ip % 250}`, ...extra },
  });
const webinar = async (starts_at = START, extra: Record<string, unknown> = {}) =>
  (await (await call('POST', '/v1/webinars', { title: 'Close more deals', starts_at, duration_min: 60, max_viewers: 80, ...extra })).json()) as { id: string; slug: string };
const pubRegister = (id: string, email = 'ann@x.example', name = 'Ann') =>
  call('POST', `/public/v1/webinars/${id}/registrations`, { name, email }, pub, { Origin: SITE });

/** Mocked Resend: records every message (a batch counts each message), answers like the real API. */
const resend = () => {
  const calls: { headers: Record<string, string>; body: Record<string, unknown> }[] = [];
  const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init!.body));
    const headers = init!.headers as Record<string, string>;
    if (String(url).endsWith('/emails/batch')) {
      const data = (body as Record<string, unknown>[]).map((b) => { calls.push({ headers, body: b }); return { id: `re_${calls.length}` }; });
      return new Response(JSON.stringify({ data }), { status: 200 });
    }
    calls.push({ headers, body });
    return new Response(JSON.stringify({ id: `re_${calls.length}` }), { status: 200 });
  });
  const send = resendSender({ apiKey: 're_test', from: 'Webinarclose <noreply@example.com>', ratePerSec: 1000 }, fetchMock as unknown as typeof fetch);
  return { calls, fetchMock, send };
};
const run = (send: SendMail) => tick(sql, { send, from: 'Webinarclose <noreply@example.com>', publicUrl: BASE, now: () => NOW });
const outbox = () => sql<{ kind: string; status: string; attempts: number }[]>`select kind, status, attempts from mail_outbox order by send_at, kind`;

beforeAll(async () => { await migrate(sql); });
beforeEach(async () => {
  NOW = new Date('2026-12-01T12:00:00Z');
  await sql`truncate tenants cascade`;
  ({ apiKey: key } = await createTenant(sql, 'Acme', 'test'));
  await sql`update tenants set billing_email = 'host@acme.example'`;
  pub = (await (await call('PUT', '/v1/embed', { allowed_origins: [SITE] })).json()).publishable_key;
});
afterAll(async () => { await sql.end(); });

describe('API registration', () => {
  it('returns join_url and queues confirmation plus all future reminders', async () => {
    const w = await webinar();
    const res = await call('POST', `/v1/webinars/${w.id}/registrations`, { email: 'Bo@X.example', name: 'Bo' });
    expect(res.status).toBe(201);
    const r = await res.json();
    expect(r.join_url).toBe(`${BASE}/w/${w.slug}/join?r=${r.join_token}`);
    expect((await outbox()).map((o) => o.kind)).toEqual(['confirmation', 'reminder_24h', 'reminder_1h', 'live']);
    // Re-register: 200, still has join_url, nothing queued twice.
    const again = await call('POST', `/v1/webinars/${w.id}/registrations`, { email: 'bo@x.example', name: 'Bo' });
    expect(again.status).toBe(200);
    expect((await again.json()).join_url).toBe(r.join_url);
    expect((await outbox()).length).toBe(4);
  });

  it('skips reminders whose time has already passed at registration', async () => {
    const w = await webinar('2026-12-01T12:30:00Z'); // 30 min away: no 24 h or 1 h reminder
    await call('POST', `/v1/webinars/${w.id}/registrations`, { email: 'late@x.example', name: 'Late' });
    expect((await outbox()).map((o) => o.kind)).toEqual(['confirmation', 'live']);
  });
});

describe('confirmation mail', () => {
  it('sends via Resend with join link, ICS, reply-to and an idempotency key', async () => {
    const w = await webinar(START, { slug: 'deals' });
    await sql`update webinars set page = ${sql.json({ timezone: 'Europe/Amsterdam' })} where id = ${w.id}`;
    const r = await (await pubRegister(w.id)).json();
    const { calls, fetchMock, send } = resend();
    expect(await run(send)).toEqual({ sent: 1, skipped: 0, failed: 0 });
    expect(fetchMock.mock.calls[0]![0]).toBe('https://api.resend.com/emails');
    const { headers, body } = calls[0]!;
    expect(headers.Authorization).toBe('Bearer re_test');
    expect(headers['Idempotency-Key']).toMatch(/^[0-9a-f-]{36}:\d+$/);
    expect(body.to).toEqual(['ann@x.example']);
    expect(body.reply_to).toBe('host@acme.example');
    expect(body.subject).toBe("You're registered: Close more deals");
    expect(body.text).toContain(r.join_url);
    expect(body.html).toContain(r.join_url);
    expect(body.text).toContain('16:00 CET'); // 15:00Z in the webinar timezone
    const [att] = body.attachments as { filename: string; content: string }[];
    expect(att!.filename).toBe('deals.ics');
    expect(Buffer.from(att!.content, 'base64').toString()).toContain('DTSTART:20261203T150000Z');
    expect(body.headers).toBeUndefined(); // no unsubscribe on the transactional confirmation
    for (const s of [body.subject, body.html, body.text] as string[]) expect(s).not.toMatch(/[–—]/);
    expect((await outbox())[0]).toMatchObject({ kind: 'confirmation', status: 'sent' });
    expect(await run(send)).toEqual({ sent: 0, skipped: 0, failed: 0 }); // nothing due twice
  });

  it('uses Dutch copy when the page language is nl, and escapes user data', async () => {
    const w = await webinar();
    await sql`update webinars set page = ${sql.json({ language: 'nl', title: 'Meer <b>deals</b>' })} where id = ${w.id}`;
    await pubRegister(w.id, 'ann@x.example', `Ann & "Bo"`);
    const { calls, send } = resend();
    await run(send);
    expect(calls[0]!.body.subject).toBe('Je bent aangemeld: Meer <b>deals</b>');
    const html = calls[0]!.body.html as string;
    expect(html).toContain('Meer &lt;b&gt;deals&lt;/b&gt;');
    expect(html).toContain('Hoi Ann &amp; &quot;Bo&quot;,');
    expect(html).not.toContain('<script>');
  });
});

describe('outbox', () => {
  it('never double sends when ticks run concurrently', async () => {
    const w = await webinar();
    for (let i = 0; i < 6; i++) await call('POST', `/v1/webinars/${w.id}/registrations`, { email: `p${i}@x.example`, name: `P${i}` });
    const { calls, send } = resend();
    const slow: SendMail = async (m: MailMessage) => { await new Promise((r) => setTimeout(r, 20)); return send(m); };
    const results = await Promise.all([run(slow), run(slow), run(slow), run(slow)]);
    expect(results.reduce((n, r) => n + r.sent, 0)).toBe(6);
    expect(calls.length).toBe(6);
    expect(new Set(calls.map((c) => (c.body.to as string[])[0])).size).toBe(6);
  });

  it('sends reminders on time with List-Unsubscribe, and skips the stale ones', async () => {
    const w = await webinar();
    await pubRegister(w.id);
    const { calls, send } = resend();
    await run(send); // confirmation
    NOW = new Date('2026-12-02T15:00:30Z'); // 24 h before
    expect((await run(send)).sent).toBe(1);
    const r24 = calls[1]!.body;
    expect(r24.subject).toBe('Tomorrow: Close more deals');
    const unsub = (r24.headers as Record<string, string>)['List-Unsubscribe']!;
    expect(unsub).toMatch(new RegExp(`^<${BASE}/u/[0-9a-f-]{36}>$`));
    expect((r24.headers as Record<string, string>)['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click');
    expect(r24.text).toContain(unsub.slice(1, -1));
    // Worker was down from 1 h before until after the start: the 1 h reminder is stale, "live" still goes.
    NOW = new Date('2026-12-03T15:05:00Z');
    expect(await run(send)).toEqual({ sent: 1, skipped: 1, failed: 0 });
    expect(calls[2]!.body.subject).toBe('Starting now: Close more deals');
    expect((await outbox()).map((o) => `${o.kind}:${o.status}`)).toEqual(['confirmation:sent', 'reminder_24h:sent', 'reminder_1h:skipped', 'live:sent']);
  });

  it('skips everything once the webinar has ended', async () => {
    const w = await webinar();
    await pubRegister(w.id);
    await sql`update webinars set status = 'ended'`;
    const { calls, send } = resend();
    NOW = new Date('2026-12-03T15:00:00Z');
    expect(await run(send)).toEqual({ sent: 0, skipped: 4, failed: 0 });
    expect(calls.length).toBe(0);
  });

  it('retries with backoff and gives up after max attempts', async () => {
    const w = await webinar();
    await pubRegister(w.id);
    const failing = vi.fn(async () => new Response(JSON.stringify({ message: 'boom' }), { status: 500 }));
    const send = resendSender({ apiKey: 're_test', from: 'x' }, failing as unknown as typeof fetch);
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect((await run(send)).sent).toBe(0);
    expect((await run(send)).sent).toBe(0); // backoff: not due again yet
    expect(failing).toHaveBeenCalledTimes(1);
    for (let i = 1; i < MAX_ATTEMPTS; i++) { NOW = new Date(NOW.getTime() + 61 * 60_000); await run(send); }
    expect(failing).toHaveBeenCalledTimes(MAX_ATTEMPTS);
    const [c] = await sql`select status, attempts, last_error from mail_outbox where kind = 'confirmation'`;
    expect(c).toMatchObject({ status: 'failed', attempts: MAX_ATTEMPTS, last_error: 'resend 500: boom' });
    err.mockRestore();
  });
});

describe('re-fetch by email', () => {
  it('public API: mails the link again instead of returning it, throttled', async () => {
    const w = await webinar();
    const first = await (await pubRegister(w.id)).json();
    const { calls, send } = resend();
    await run(send);
    NOW = new Date(NOW.getTime() + 11 * 60_000);
    const again = await pubRegister(w.id, 'ann@x.example', 'Mallory');
    expect(again.status).toBe(202);
    expect(await again.text()).not.toContain(first.token);
    await pubRegister(w.id); // within 2 min of the resend: no third mail
    await run(send);
    expect(calls.length).toBe(2);
    expect(calls[1]!.body.text).toContain(first.join_url);
    expect(calls[1]!.headers['Idempotency-Key']).not.toBe(calls[0]!.headers['Idempotency-Key']);
  });

  it('hosted form: shows "check your inbox", no redirect to the personal link', async () => {
    const w = await webinar();
    const form = (email: string) => app.request(`/w/${w.slug}`, {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Forwarded-For': `10.8.0.${++ip % 250}` },
      body: `name=Ann&email=${encodeURIComponent(email)}`,
    });
    expect((await form('ann@x.example')).status).toBe(303);
    const { join_token } = (await sql<{ join_token: string }[]>`select join_token from registrations`)[0]!;
    const res = await form('ann@x.example');
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('Check your inbox');
    expect(html).not.toContain(join_token);
  });
});

describe('enumeration guard', () => {
  it('locks an address out of the webinar after 3 known emails, for new emails too; 202 body equals the honeypot', async () => {
    const w = await webinar();
    const from = (email: string, ipAddr = '10.7.7.7') => call('POST', `/public/v1/webinars/${w.id}/registrations`, { name: 'X', email }, pub, { Origin: SITE, 'X-Forwarded-For': ipAddr });
    expect((await from('ann@x.example', '10.7.7.1')).status).toBe(201);
    const honeypot = await call('POST', `/public/v1/webinars/${w.id}/registrations`, { name: 'X', email: 'bot@x.example', website: 'spam' }, pub, { Origin: SITE });
    const hpBody = await honeypot.text();
    for (let i = 0; i < 3; i++) {
      const r = await from('ann@x.example');
      expect(r.status).toBe(202);
      expect(await r.text()).toBe(hpBody);
    }
    // 4th request from this address: locked, even for an email nobody registered (so the lock tells nothing).
    expect((await from('new@x.example')).status).toBe(429);
    expect((await from('ann@x.example')).status).toBe(429);
    // Another address is not affected.
    expect((await from('new@x.example', '10.7.7.2')).status).toBe(201);
  });

  it('re-sends the confirmation at most 3 times an hour per email, whatever the address', async () => {
    const w = await webinar();
    await pubRegister(w.id);
    const { calls, send } = resend();
    await run(send);
    for (let i = 0; i < 5; i++) {
      NOW = new Date(NOW.getTime() + 11 * 60_000); // past the 10 min outbox throttle each time
      expect((await pubRegister(w.id)).status).toBe(202); // new IP each call
      await run(send);
    }
    expect(calls.length).toBe(1 + 3);
  });
});

describe('mail switch', () => {
  it('webinar emails_enabled:false queues nothing; turning it off later skips what was queued', async () => {
    const off = await webinar(START, { emails_enabled: false });
    expect((await (await call('GET', `/v1/webinars/${off.id}`)).json()).emails_enabled).toBe(false);
    await pubRegister(off.id);
    await call('POST', `/v1/webinars/${off.id}/registrations`, { email: 'bo@x.example', name: 'Bo' });
    expect(await outbox()).toEqual([]);

    const on = await webinar();
    await pubRegister(on.id, 'cy@x.example');
    expect((await outbox()).length).toBe(4);
    const patched = await call('PATCH', `/v1/webinars/${on.id}`, { emails_enabled: false });
    expect(patched.status).toBe(200);
    expect((await call('PATCH', `/v1/webinars/${on.id}`, { emails_enabled: 'no' })).status).toBe(400);
    const { calls, send } = resend();
    NOW = new Date('2026-12-03T15:00:10Z');
    expect(await run(send)).toEqual({ sent: 0, skipped: 4, failed: 0 });
    expect(calls.length).toBe(0);
  });

  it('API registration with notify:false gets no mails, also not after a public re-register', async () => {
    const w = await webinar();
    const res = await call('POST', `/v1/webinars/${w.id}/registrations`, { email: 'dee@x.example', name: 'Dee', notify: false });
    expect(res.status).toBe(201);
    expect((await res.json()).notify).toBe(false);
    expect(await outbox()).toEqual([]);
    expect((await pubRegister(w.id, 'dee@x.example')).status).toBe(202); // queues a confirmation row
    const { calls, send } = resend();
    expect((await run(send)).sent).toBe(0);
    expect(calls.length).toBe(0);
  });
});

describe('rescheduling', () => {
  const reminders = () => sql<{ email: string; kind: string; status: string; send_at: Date }[]>`
    select r.email, o.kind, o.status, o.send_at from mail_outbox o join registrations r on r.id = o.registration_id
    where o.kind <> 'confirmation' order by r.email, o.send_at`;
  const move = async (id: string, starts_at: string) => expect((await call('PATCH', `/v1/webinars/${id}`, { starts_at })).status).toBe(200);

  it('skips pending reminders whose new time is at or before now and moves the others', async () => {
    const w = await webinar(); // 51 h away: all three reminders queued
    await pubRegister(w.id);
    await move(w.id, '2026-12-01T15:00:00Z'); // 3 h from NOW
    expect((await reminders()).map((r) => [r.kind, r.status, r.send_at.toISOString()])).toEqual([
      ['reminder_1h', 'pending', '2026-12-01T14:00:00.000Z'],
      ['live', 'pending', '2026-12-01T15:00:00.000Z'],
      ['reminder_24h', 'skipped', '2026-12-02T15:00:00.000Z'], // keeps its old time, never sent
    ]);
    const { calls, send } = resend();
    expect(await run(send)).toEqual({ sent: 1, skipped: 0, failed: 0 }); // only the confirmation, no "starts in 24 hours"
    expect(calls).toHaveLength(1);
  });

  it('adds reminders left out at registration when the webinar moves later', async () => {
    const w = await webinar('2026-12-01T14:00:00Z'); // 2 h away: no 24 h reminder
    await pubRegister(w.id);
    expect((await reminders()).map((r) => r.kind)).toEqual(['reminder_1h', 'live']);
    await move(w.id, START);
    expect((await reminders()).map((r) => [r.kind, r.status, r.send_at.toISOString()])).toEqual([
      ['reminder_24h', 'pending', '2026-12-02T15:00:00.000Z'],
      ['reminder_1h', 'pending', '2026-12-03T14:00:00.000Z'],
      ['live', 'pending', '2026-12-03T15:00:00.000Z'],
    ]);
  });

  it('adds nothing for notify:false or unsubscribed registrations, nor when emails are off', async () => {
    const w = await webinar('2026-12-01T14:00:00Z');
    await call('POST', `/v1/webinars/${w.id}/registrations`, { email: 'quiet@x.example', name: 'Quiet', notify: false });
    await pubRegister(w.id, 'gone@x.example');
    await sql`update registrations set unsubscribed_at = now() where email = 'gone@x.example'`;
    await move(w.id, START);
    expect((await reminders()).filter((r) => r.kind === 'reminder_24h')).toEqual([]);

    const off = await webinar('2026-12-01T14:00:00Z');
    await pubRegister(off.id, 'ann@off.example');
    expect((await call('PATCH', `/v1/webinars/${off.id}`, { emails_enabled: false })).status).toBe(200);
    await move(off.id, START);
    expect((await reminders()).filter((r) => r.email === 'ann@off.example' && r.kind === 'reminder_24h')).toEqual([]);
  });
});

describe('throughput and rate limits', () => {
  /** Resend stand-in that allows perSec requests per second (5% slack for timer jitter) and answers 429 above that. */
  const strictResend = (perSec = 2) => {
    const at: number[] = [];
    const stats = { requests: 0, limited: 0, mails: 0 };
    const f = (async (url: string, init?: RequestInit) => {
      const t = Date.now();
      stats.requests++;
      if (at.filter((x) => t - x < 950).length >= perSec) {
        stats.limited++;
        return new Response(JSON.stringify({ name: 'rate_limit_exceeded', message: 'Too many requests' }), { status: 429, headers: { 'retry-after': '1' } });
      }
      at.push(t);
      const body = JSON.parse(String(init!.body));
      const n = String(url).endsWith('/batch') ? body.length : 1;
      stats.mails += n;
      const ids = Array.from({ length: n }, (_, i) => ({ id: `re_${stats.mails}_${i}` }));
      return new Response(JSON.stringify(String(url).endsWith('/batch') ? { data: ids } : ids[0]), { status: 200 });
    }) as unknown as typeof fetch;
    return { f, stats };
  };
  const liveMailFor = async (n: number) => {
    const w = await webinar();
    await sql`insert into registrations (tenant_id, webinar_id, email, name)
              select tenant_id, id, 'p' || g || '@x.example', 'P' || g from webinars, generate_series(1, ${n}) g where id = ${w.id}`;
    await sql`insert into mail_outbox (tenant_id, registration_id, kind, send_at, next_attempt_at)
              select tenant_id, id, 'live', ${START}, ${START} from registrations where webinar_id = ${w.id}`;
    NOW = new Date(new Date(START).getTime() + 10_000);
  };
  const states = () => sql<{ status: string; attempts: number; n: number }[]>`
    select status, attempts, count(*)::int as n from mail_outbox group by 1, 2 order by 1, 2`;

  it('sends the live mail to 1,000 registrants in seconds at 2 requests/s, without one 429', async () => {
    await liveMailFor(1000);
    const { f, stats } = strictResend();
    const t0 = Date.now();
    expect(await run(resendSender({ apiKey: 'k', from: 'f', ratePerSec: 2 }, f))).toEqual({ sent: 1000, skipped: 0, failed: 0 });
    expect(Date.now() - t0).toBeLessThan(15_000); // 10 batch requests at 2/s
    expect(stats).toEqual({ requests: 10, limited: 0, mails: 1000 });
    expect(await states()).toEqual([{ status: 'sent', attempts: 1, n: 1000 }]);
  }, 60_000);

  it('on 429 puts rows back without spending an attempt and retries after Retry-After', async () => {
    await liveMailFor(300);
    const { f, stats } = strictResend(1);
    const send = resendSender({ apiKey: 'k', from: 'f', ratePerSec: 50 }, f); // misconfigured: faster than the account allows
    let sent = 0;
    for (let i = 0; i < 10 && sent < 300; i++) {
      const r = await run(send);
      expect(r.failed).toBe(0);
      sent += r.sent;
      NOW = new Date(NOW.getTime() + 2_000);
    }
    expect(stats.limited).toBeGreaterThan(0);
    expect(sent).toBe(300);
    expect(await states()).toEqual([{ status: 'sent', attempts: 1, n: 300 }]);
  }, 60_000);

  it('a retried confirmation has the same payload (ICS DTSTAMP = send_at); a 409 key conflict on a retry counts as sent', async () => {
    const w = await webinar();
    await pubRegister(w.id);
    const bodies: string[] = [];
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const f = (async (_u: string, init?: RequestInit) => {
      bodies.push(String(init!.body));
      return bodies.length === 1
        ? new Response(JSON.stringify({ message: 'boom' }), { status: 500 }) // lost answer: Resend may have sent it
        : new Response(JSON.stringify({ name: 'invalid_idempotent_request', message: 'Same key, different payload' }), { status: 409 });
    }) as unknown as typeof fetch;
    const send = resendSender({ apiKey: 'k', from: 'f', ratePerSec: 1000 }, f);
    await run(send);
    NOW = new Date(NOW.getTime() + 3 * 60_000);
    await run(send);
    expect(bodies.length).toBe(2);
    expect(bodies[1]).toBe(bodies[0]);
    const [c] = await sql`select status, last_error from mail_outbox where kind = 'confirmation'`;
    expect(c).toMatchObject({ status: 'sent', last_error: 'idempotency conflict: sent by an earlier attempt' });
    err.mockRestore();
  });

  it('one row that cannot be rendered does not stall the others', async () => {
    const bad = await webinar();
    const good = await webinar();
    await pubRegister(bad.id, 'bad@x.example');
    await pubRegister(good.id, 'good@x.example');
    await sql`update webinars set page = ${sql.json({ timezone: 'Not/AZone' })} where id = ${bad.id}`; // bypasses the page schema
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { calls, send } = resend();
    expect(await run(send)).toEqual({ sent: 1, skipped: 0, failed: 0 });
    expect(calls.map((c) => (c.body.to as string[])[0])).toEqual(['good@x.example']);
    const [b] = await sql`select o.status, o.attempts, o.last_error from mail_outbox o join registrations r on r.id = o.registration_id
                          where r.email = 'bad@x.example' and o.kind = 'confirmation'`;
    expect(b).toMatchObject({ status: 'pending', attempts: 1 });
    expect(b!.last_error).toMatch(/time ?zone/i);
    err.mockRestore();
  });
});

describe('greeting', () => {
  it('drops a name that carries a link or domain, or is long', async () => {
    expect(greetingName('Ann de Vries')).toBe('Ann de Vries');
    expect(greetingName('Dr. Ann')).toBe('Dr. Ann');
    for (const spam of ['Claim your prize at evil.example', 'www.evil', 'https://x', 'me@evil.example', 'x'.repeat(41), 'Win at EVIL.COM now']) {
      expect(greetingName(spam)).toBe('');
    }
    const w = await webinar();
    await pubRegister(w.id, 'ann@x.example', 'Claim your prize at evil.example');
    const { calls, send } = resend();
    await run(send);
    const { html, text } = calls[0]!.body as { html: string; text: string };
    expect(text.startsWith('Hi,\n')).toBe(true);
    expect(html + text).not.toContain('evil.example');
  });
});

describe('resend sender', () => {
  it('posts to RESEND_API_URL when set (local stub), api.resend.com otherwise', async () => {
    const urls: string[] = [];
    const f = (async (u: string) => { urls.push(String(u)); return new Response('{"id":"x"}'); }) as unknown as typeof fetch;
    const m = { to: 'a@x', from: 'f', subject: 's', html: 'h', text: 't', idempotencyKey: 'k' };
    await resendSender({ apiKey: 'k', from: 'f', apiUrl: 'http://127.0.0.1:3199/' }, f)(m);
    await resendSender({ apiKey: 'k', from: 'f' }, f)(m);
    expect(urls).toEqual(['http://127.0.0.1:3199/emails', 'https://api.resend.com/emails']);
  });
});

describe('unsubscribe', () => {
  it('GET asks, POST stops reminders but not the confirmation', async () => {
    const w = await webinar();
    await pubRegister(w.id);
    const { unsub_token } = (await sql<{ unsub_token: string }[]>`select unsub_token from registrations`)[0]!;
    const get = await app.request(`/u/${unsub_token}`);
    expect(get.status).toBe(200);
    expect(await get.text()).toContain(MAIL_COPY.en.unsub_button);
    expect((await sql`select unsubscribed_at from registrations`)[0]!.unsubscribed_at).toBeNull();
    const post = await app.request(`/u/${unsub_token}`, { method: 'POST', body: 'List-Unsubscribe=One-Click', headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
    expect(post.status).toBe(200);
    expect(await post.text()).toContain(MAIL_COPY.en.unsub_done_title);
    const { calls, send } = resend();
    NOW = new Date('2026-12-03T15:00:00Z');
    expect(await run(send)).toEqual({ sent: 1, skipped: 3, failed: 0 }); // confirmation goes, reminders skipped
    expect(calls[0]!.body.subject).toMatch(/^You're registered/);
    expect((await app.request('/u/00000000-0000-0000-0000-000000000000')).status).toBe(404);
  });
});

describe('templates', () => {
  it('have no em or en dashes and the same keys in en and nl', () => {
    expect(Object.keys(MAIL_COPY.nl).sort()).toEqual(Object.keys(MAIL_COPY.en).sort());
    for (const s of [...Object.values(MAIL_COPY.en), ...Object.values(MAIL_COPY.nl)]) expect(s).not.toMatch(/[–—]/);
  });
});
