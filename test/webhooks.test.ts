import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { BACKOFF_MS, isPrivateAddress, tick, urlProblem, type WebhookWorkerOpts } from '../src/webhooks.js';
import { startMcpApp } from './helpers/mcp.js';

// Outbound webhooks (PLAN.md section 6, WP4). The worker only ever gets the mock fetch below: no network.
let t: Awaited<ReturnType<typeof startMcpApp>>;
let keyA: string, keyB: string, tenantA: string, tenantB: string;

type Sent = { url: string; init: RequestInit; headers: Record<string, string>; body: string };
let sent: Sent[] = [];
let respond: (s: Sent) => Response | Promise<Response> = () => new Response('ok', { status: 200 });
const mockFetch: typeof fetch = async (input, init = {}) => {
  const s: Sent = { url: String(input), init, headers: { ...(init.headers as Record<string, string>) }, body: String(init.body) };
  sent.push(s);
  return respond(s);
};
const T0 = new Date('2026-12-01T10:00:00Z');
const at = (ms: number) => new Date(T0.getTime() + ms);
const run = (now: Date, o: WebhookWorkerOpts = {}) => tick(t.sql, { fetch: mockFetch, now: () => now, ...o });

const call = (method: string, path: string, key: string, body?: unknown) =>
  t.app.request(path, {
    method,
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const createHook = async (key: string, body: Record<string, unknown> = {}) => {
  const res = await call('POST', '/v1/webhooks', key, { url: 'https://hooks.example.com/wc', events: ['registration.created'], ...body });
  expect(res.status).toBe(201);
  return (await res.json()) as { id: string; secret: string; url: string; events: string[] };
};
const newWebinar = async (key: string) => {
  const res = await call('POST', '/v1/webinars', key, { title: 'Close more deals', starts_at: '2026-12-01T15:00:00Z', duration_min: 60, max_viewers: 80 });
  expect(res.status).toBe(201);
  return (await res.json()) as { id: string };
};
const register = async (key: string, webinarId: string, email: string) => {
  const res = await call('POST', `/v1/webinars/${webinarId}/registrations`, key, { email, name: email.split('@')[0] });
  expect(res.status).toBe(201);
  return (await res.json()) as { id: string };
};
const event = async (tenantId: string, webinarId: string, type: string, data: Record<string, unknown> = {}) => {
  const [e] = await t.sql<{ id: string }[]>`insert into live_events (tenant_id, webinar_id, type, actor, data)
    values (${tenantId}, ${webinarId}, ${type}, 'viewer', ${t.sql.json(data as never)}) returning id`;
  return e!.id;
};
const deliveries = (hookId?: string) => hookId
  ? t.sql`select d.*, e.type from webhook_deliveries d join live_events e on e.id = d.event_id where webhook_id = ${hookId} order by d.id`
  : t.sql`select * from webhook_deliveries order by id`;

beforeAll(async () => { t = await startMcpApp(); });
afterAll(async () => t.stop());
beforeEach(async () => {
  await t.reset();
  ({ apiKey: keyA, tenantId: tenantA } = await t.tenant('A'));
  ({ apiKey: keyB, tenantId: tenantB } = await t.tenant('B'));
  sent = [];
  respond = () => new Response('ok', { status: 200 });
});
afterEach(() => { delete process.env.WC_WEBHOOKS_ALLOW_PRIVATE; });

describe('webhook CRUD', () => {
  it('creates a webhook, shows the secret once, lists without it, deletes it', async () => {
    const h = await createHook(keyA, { events: ['registration.created', 'cta.clicked'], description: 'CRM sync' });
    expect(h.secret).toMatch(/^whsec_[A-Za-z0-9_-]{32}$/);
    expect(h).toMatchObject({ url: 'https://hooks.example.com/wc', events: ['registration.created', 'cta.clicked'], description: 'CRM sync', active: true, disabled_at: null });

    const list = await call('GET', '/v1/webhooks', keyA);
    expect(list.status).toBe(200);
    const text = await list.text();
    expect(text).not.toContain(h.secret);
    expect(text).not.toContain('whsec_');
    const { data } = JSON.parse(text);
    expect(data).toHaveLength(1);
    expect(data[0]).toMatchObject({ id: h.id, recent_deliveries: [] });
    expect(data[0]).not.toHaveProperty('secret');

    // Tenant B sees and touches nothing of A.
    expect((await (await call('GET', '/v1/webhooks', keyB)).json()).data).toEqual([]);
    expect((await call('DELETE', `/v1/webhooks/${h.id}`, keyB)).status).toBe(404);
    expect((await call('GET', `/v1/webhooks/${h.id}/deliveries`, keyB)).status).toBe(404);

    const del = await call('DELETE', `/v1/webhooks/${h.id}`, keyA);
    expect(del.status).toBe(200);
    expect(await del.json()).toEqual({ id: h.id, deleted: true });
    expect((await call('DELETE', `/v1/webhooks/${h.id}`, keyA)).status).toBe(404);
    expect((await call('DELETE', '/v1/webhooks/not-a-uuid', keyA)).status).toBe(404);
  });

  it('validates strictly: unknown fields, events and the 10 per account limit', async () => {
    const bad = async (body: unknown) => (await call('POST', '/v1/webhooks', keyA, body)).status;
    expect(await bad({ url: 'https://hooks.example.com/x', events: ['registration.created'], secret: 'mine' })).toBe(400);
    expect(await bad({ url: 'https://hooks.example.com/x', events: [] })).toBe(400);
    expect(await bad({ url: 'https://hooks.example.com/x', events: ['viewer.joined'] })).toBe(400); // internal type
    expect(await bad({ url: 'https://hooks.example.com/x', events: ['cta.clicked', 'cta.clicked'] })).toBe(400);
    expect(await bad({ url: `https://hooks.example.com/${'x'.repeat(500)}`, events: ['cta.clicked'] })).toBe(400);

    for (let i = 0; i < 10; i++) await createHook(keyA, { url: `https://hooks.example.com/${i}` });
    const over = await call('POST', '/v1/webhooks', keyA, { url: 'https://hooks.example.com/11', events: ['cta.clicked'] });
    expect(over.status).toBe(409);
    expect((await over.json()).error.code).toBe('limit_reached');
    await createHook(keyB); // the limit is per account
  });

  it('refuses non-https, IP literals, localhost, internal names and credentials', async () => {
    for (const url of ['http://hooks.example.com/x', 'ftp://hooks.example.com', 'https://127.0.0.1/x', 'https://10.0.0.8/x',
      'https://[::1]/x', 'https://169.254.169.254/latest', 'https://localhost/x', 'https://api.localhost/x', 'https://intranet/x',
      'https://db.internal/x', 'https://printer.local/x', 'https://user:pw@hooks.example.com/x', 'not a url']) {
      const res = await call('POST', '/v1/webhooks', keyA, { url, events: ['cta.clicked'] });
      expect(res.status, url).toBe(400);
      expect((await res.json()).error.code).toBe('invalid_request');
    }
    expect(urlProblem('https://hooks.example.com/x')).toBeNull();
    // Self-hosters can opt in to private targets; https stays required.
    process.env.WC_WEBHOOKS_ALLOW_PRIVATE = '1';
    await createHook(keyA, { url: 'https://10.0.0.8:8443/hook' });
    expect(urlProblem('http://10.0.0.8/hook')).toMatch(/https/);
  });

  it('classifies private addresses', () => {
    for (const ip of ['127.0.0.1', '10.1.2.3', '172.20.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', 'fd00::1', 'fe80::1', '::ffff:10.0.0.1']) {
      expect(isPrivateAddress(ip), ip).toBe(true);
    }
    for (const ip of ['93.184.216.34', '1.1.1.1', '2606:4700:4700::1111']) expect(isPrivateAddress(ip), ip).toBe(false);
  });

  it('pages the delivery log with a cursor', async () => {
    const h = await createHook(keyA, { events: ['cta.clicked'] });
    const w = await newWebinar(keyA);
    for (let i = 0; i < 5; i++) await event(tenantA, w.id, 'cta.clicked', { cta: `k${i}` });
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const res = await call('GET', `/v1/webhooks/${h.id}/deliveries?limit=2${cursor ? `&cursor=${cursor}` : ''}`, keyA);
      expect(res.status).toBe(200);
      const page = (await res.json()) as { data: { id: string; event_type: string; status: string }[]; next_cursor: string | null };
      expect(page.data.length).toBeLessThanOrEqual(2);
      for (const d of page.data) expect(d).toMatchObject({ event_type: 'cta.clicked', status: 'pending' });
      seen.push(...page.data.map((d) => d.id));
      cursor = page.next_cursor;
    } while (cursor);
    expect(seen).toHaveLength(5);
    expect([...seen].sort((a, b) => Number(b) - Number(a))).toEqual(seen); // newest first, no repeats
    expect(new Set(seen).size).toBe(5);
    expect((await call('GET', `/v1/webhooks/${h.id}/deliveries?cursor=abc`, keyA)).status).toBe(400);
    expect((await call('GET', `/v1/webhooks/${h.id}/deliveries?page=2`, keyA)).status).toBe(400);
    // list_webhooks carries the last 10 deliveries
    const list = (await (await call('GET', '/v1/webhooks', keyA)).json()).data;
    expect(list[0].recent_deliveries.map((d: { id: string }) => d.id)).toEqual(seen);
  });
});

describe('fan-out trigger', () => {
  it('creates deliveries only for active, subscribed webhooks of the same tenant', async () => {
    const regs = await createHook(keyA, { events: ['registration.created'] });
    const ctas = await createHook(keyA, { url: 'https://hooks.example.com/cta', events: ['cta.clicked', 'webinar.live'] });
    const off = await createHook(keyA, { url: 'https://hooks.example.com/off', events: ['registration.created'] });
    await t.sql`update webhooks set disabled_at = now() where id = ${off.id}`;
    const other = await createHook(keyB, { events: ['registration.created', 'cta.clicked'] });

    const w = await newWebinar(keyA);
    await register(keyA, w.id, 'ann@example.com'); // registration.created via the 014 trigger
    await event(tenantA, w.id, 'cta.clicked', { cta: 'book-demo' });
    await event(tenantA, w.id, 'viewer.joined');
    await event(tenantA, w.id, 'chat.message', { text: 'hi' });

    expect((await deliveries(regs.id)).map((d) => d.type)).toEqual(['registration.created']);
    expect((await deliveries(ctas.id)).map((d) => d.type)).toEqual(['cta.clicked']);
    expect(await deliveries(off.id)).toHaveLength(0);
    expect(await deliveries(other.id)).toHaveLength(0);
  });

  it('a rolled-back transaction creates no delivery', async () => {
    await createHook(keyA, { events: ['cta.clicked'] });
    const w = await newWebinar(keyA);
    await expect(t.sql.begin(async (tx) => {
      await tx`insert into live_events (tenant_id, webinar_id, type, actor) values (${tenantA}, ${w.id}, 'cta.clicked', 'viewer')`;
      expect(await tx`select 1 from webhook_deliveries`).toHaveLength(1); // fanned out inside the transaction
      throw new Error('rollback');
    })).rejects.toThrow('rollback');
    expect(await deliveries()).toHaveLength(0);
    expect((await run(T0)).delivered).toBe(0);
    expect(sent).toHaveLength(0);
  });

  it('erasing a registration removes its deliveries, so it is never sent', async () => {
    const h = await createHook(keyA);
    const w = await newWebinar(keyA);
    const r = await register(keyA, w.id, 'erase-me@example.com');
    expect(await deliveries(h.id)).toHaveLength(1);
    expect((await call('DELETE', `/v1/registrations/${r.id}`, keyA)).status).toBe(200);
    expect(await deliveries(h.id)).toHaveLength(0);
    await run(T0);
    expect(sent).toHaveLength(0);
  });
});

describe('delivery worker', () => {
  it('sends a signed POST built from the event and marks it delivered', async () => {
    const h = await createHook(keyA);
    const w = await newWebinar(keyA);
    const r = await register(keyA, w.id, 'ann@example.com');
    const [d] = await deliveries(h.id);

    expect(await run(T0)).toEqual({ delivered: 1, failed: 0, retried: 0 });
    expect(sent).toHaveLength(1);
    const s = sent[0]!;
    expect(s.url).toBe('https://hooks.example.com/wc');
    expect(s.init.method).toBe('POST');
    expect(s.init.redirect).toBe('manual');
    expect(s.init.signal).toBeInstanceOf(AbortSignal);
    expect(s.headers['Content-Type']).toBe('application/json');
    expect(s.headers['Webinarclose-Event']).toBe('registration.created');
    expect(s.headers['Webinarclose-Delivery']).toBe(String(d!.id));

    // Verify the signature the way a receiver would.
    const m = s.headers['Webinarclose-Signature']!.match(/^t=(\d+),v1=([0-9a-f]{64})$/)!;
    expect(Number(m[1])).toBe(T0.getTime() / 1000);
    const expected = createHmac('sha256', h.secret).update(`${m[1]}.${s.body}`).digest();
    expect(timingSafeEqual(expected, Buffer.from(m[2]!, 'hex'))).toBe(true);
    const wrong = createHmac('sha256', 'whsec_other').update(`${m[1]}.${s.body}`).digest();
    expect(timingSafeEqual(wrong, Buffer.from(m[2]!, 'hex'))).toBe(false);

    const body = JSON.parse(s.body);
    expect(body).toMatchObject({ id: `evt_${d!.event_id}`, type: 'registration.created', webinar_id: w.id });
    expect(body.data).toMatchObject({ registration_id: r.id, email: 'ann@example.com', name: 'ann' });
    expect(new Date(body.created_at).toString()).not.toBe('Invalid Date');

    const [after] = await deliveries(h.id);
    expect(after).toMatchObject({ status: 'delivered', attempts: 1, last_status: 200, last_error: null });
    expect(await run(at(60_000))).toEqual({ delivered: 0, failed: 0, retried: 0 }); // never sent twice
  });

  it('retries on 500, timeouts and redirects with the 1m..24h schedule, then gives up after 8 attempts', async () => {
    const h = await createHook(keyA, { events: ['cta.clicked'] });
    const w = await newWebinar(keyA);
    await event(tenantA, w.id, 'cta.clicked', { cta: 'book-demo' });
    const answers = [
      () => new Response('nope', { status: 500 }),
      () => { throw new DOMException('The operation was aborted due to timeout', 'TimeoutError'); },
      () => new Response(null, { status: 302, headers: { Location: 'https://elsewhere.example.com' } }),
    ];
    let n = 0;
    respond = () => answers[n++ % answers.length]!();

    let now = T0;
    for (let attempt = 1; attempt <= 8; attempt++) {
      // Not due a moment before the scheduled time.
      if (attempt > 1) expect(await run(new Date(now.getTime() - 1000))).toEqual({ delivered: 0, failed: 0, retried: 0 });
      const res = await run(now);
      const [d] = await deliveries(h.id);
      expect(d!.attempts).toBe(attempt);
      if (attempt < 8) {
        expect(res).toEqual({ delivered: 0, failed: 0, retried: 1 });
        expect(d!.status).toBe('pending');
        expect((d!.next_attempt_at as Date).getTime()).toBe(now.getTime() + BACKOFF_MS[attempt - 1]!);
        now = d!.next_attempt_at as Date;
      } else {
        expect(res).toEqual({ delivered: 0, failed: 1, retried: 0 });
        expect(d!.status).toBe('failed');
      }
      const kind = (attempt - 1) % 3;
      if (kind === 0) expect(d).toMatchObject({ last_status: 500, last_error: 'HTTP 500' });
      if (kind === 1) expect(d).toMatchObject({ last_status: null, last_error: 'timed out after 10 s' });
      if (kind === 2) expect(d!.last_error).toMatch(/HTTP 302.*redirects are not followed/);
    }
    expect(BACKOFF_MS).toEqual([60_000, 300_000, 1_800_000, 7_200_000, 21_600_000, 43_200_000, 86_400_000]);
    expect(sent).toHaveLength(8);
    expect(await run(at(10 * 86_400_000))).toEqual({ delivered: 0, failed: 0, retried: 0 });
    const [hook] = await t.sql`select consecutive_failures, disabled_at from webhooks where id = ${h.id}`;
    expect(hook).toMatchObject({ consecutive_failures: 1, disabled_at: null });
  });

  it('a claimed delivery is leased, so a second tick does not send it again', async () => {
    const h = await createHook(keyA, { events: ['cta.clicked'] });
    const w = await newWebinar(keyA);
    await event(tenantA, w.id, 'cta.clicked');
    let release!: () => void;
    respond = () => new Promise((resolve) => { release = () => resolve(new Response(null, { status: 204 })); });
    const first = run(T0);
    while (!sent.length) await new Promise((r) => setTimeout(r, 5));
    expect(await run(at(1000))).toEqual({ delivered: 0, failed: 0, retried: 0 });
    release();
    expect((await first).delivered).toBe(1);
    expect(sent).toHaveLength(1);
    expect((await deliveries(h.id))[0]).toMatchObject({ status: 'delivered', last_status: 204 });
  });

  it('disables a webhook after 20 failed deliveries in a row; a success resets the count', async () => {
    const h = await createHook(keyA, { events: ['cta.clicked'] });
    const w = await newWebinar(keyA);
    respond = () => new Response(null, { status: 503 });
    // 19 deliveries on their last attempt fail, then one succeeds: the count resets.
    for (let i = 0; i < 19; i++) await event(tenantA, w.id, 'cta.clicked');
    await t.sql`update webhook_deliveries set attempts = 7`;
    expect((await run(T0)).failed).toBe(19);
    expect((await t.sql`select consecutive_failures from webhooks where id = ${h.id}`)[0]!.consecutive_failures).toBe(19);
    respond = () => new Response(null, { status: 200 });
    await event(tenantA, w.id, 'cta.clicked');
    expect((await run(T0)).delivered).toBe(1);
    expect((await t.sql`select consecutive_failures from webhooks where id = ${h.id}`)[0]!.consecutive_failures).toBe(0);

    respond = () => new Response(null, { status: 503 });
    for (let i = 0; i < 22; i++) await event(tenantA, w.id, 'cta.clicked');
    await t.sql`update webhook_deliveries set attempts = 7 where status = 'pending'`;
    sent = [];
    const res = await run(T0);
    expect(sent).toHaveLength(20); // the 21st and 22nd are not sent once the hook is disabled
    expect(res.failed).toBe(22);
    const [hook] = await t.sql`select consecutive_failures, disabled_at from webhooks where id = ${h.id}`;
    expect(hook!.consecutive_failures).toBe(20);
    expect(hook!.disabled_at).toEqual(T0);
    expect(await t.sql`select 1 from webhook_deliveries where status = 'pending'`).toHaveLength(0);

    // A disabled webhook gets no new deliveries; the list shows it disabled.
    await event(tenantA, w.id, 'cta.clicked');
    expect(await t.sql`select 1 from webhook_deliveries where status = 'pending'`).toHaveLength(0);
    const list = (await (await call('GET', '/v1/webhooks', keyA)).json()).data;
    expect(list[0].disabled_at).toBe(T0.toISOString());
  });

  it('refuses at send time a host that resolves to a private address', async () => {
    const h = await createHook(keyA, { events: ['cta.clicked'] });
    const w = await newWebinar(keyA);
    await event(tenantA, w.id, 'cta.clicked');
    const looked: string[] = [];
    const res = await run(T0, { lookup: async (host) => { looked.push(host); return ['93.184.216.34', '10.0.0.7']; } });
    expect(looked).toEqual(['hooks.example.com']);
    expect(res.failed).toBe(1);
    expect(sent).toHaveLength(0);
    expect((await deliveries(h.id))[0]).toMatchObject({ status: 'failed', last_error: 'hooks.example.com resolves to a private address' });

    await event(tenantA, w.id, 'cta.clicked');
    expect((await run(T0, { lookup: async () => ['93.184.216.34'] })).delivered).toBe(1);
    expect(sent).toHaveLength(1);
  });
});

describe('MCP tools', () => {
  it('create_webhook, list_webhooks and delete_webhook', async () => {
    const client = await t.connect(keyA);
    const created = await t.tool(client, 'create_webhook', { url: 'https://hooks.example.com/mcp', events: ['webinar.live', 'webinar.ended'], description: 'Slack' });
    expect(created.result).toBe('ok');
    expect(created.data.secret).toMatch(/^whsec_/);
    expect(created.data).toMatchObject({ url: 'https://hooks.example.com/mcp', events: ['webinar.live', 'webinar.ended'] });

    const listed = await t.tool(client, 'list_webhooks');
    expect(listed.result).toBe('ok');
    expect(listed.data.data).toHaveLength(1);
    expect(JSON.stringify(listed)).not.toContain(created.data.secret);

    const bad = await t.tool(client, 'create_webhook', { url: 'https://127.0.0.1/x', events: ['webinar.live'] });
    expect(bad).toMatchObject({ result: 'error', error_code: 'invalid_request' });

    const unconfirmed = await t.tool(client, 'delete_webhook', { webhook_id: created.data.id, confirm: false });
    expect(unconfirmed).toMatchObject({ result: 'error', error_code: 'not_confirmed' });
    const del = await t.tool(client, 'delete_webhook', { webhook_id: created.data.id, confirm: true });
    expect(del).toMatchObject({ result: 'ok', data: { id: created.data.id, deleted: true } });
    expect((await t.tool(client, 'delete_webhook', { webhook_id: created.data.id, confirm: true })).error_code).toBe('not_found');
  });

  it('a read-scoped key only sees list_webhooks; descriptions name the events', async () => {
    const names = async (scope: 'read' | 'write' | 'admin') =>
      (await (await t.connect(keyA, { scope })).listTools()).tools.map((x) => x.name).filter((n) => n.includes('webhook'));
    expect(await names('read')).toEqual(['list_webhooks']);
    expect(await names('write')).toEqual(['list_webhooks']);
    expect((await names('admin')).sort()).toEqual(['create_webhook', 'delete_webhook', 'list_webhooks']);
    const tools = (await (await t.connect(keyA)).listTools()).tools;
    const create = tools.find((x) => x.name === 'create_webhook')!;
    for (const e of ['registration.created', 'webinar.live', 'webinar.ended', 'cta.clicked', 'chat.message', 'poll.answered', 'followup.sent']) {
      expect(create.description).toContain(e);
    }
    expect(create.description).toContain('Example:');
  });
});
