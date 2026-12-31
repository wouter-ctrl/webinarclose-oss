import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createHmac } from 'node:crypto';
import { tick } from '../src/webhooks.js';
import { startMcpApp } from './helpers/mcp.js';

// GHL slice 1: attendee.summary (one per registrant when the webinar ends) and the flat ghl body. Mock fetch only.
let t: Awaited<ReturnType<typeof startMcpApp>>;
let key: string, tenantId: string;
type Sent = { url: string; headers: Record<string, string>; body: string };
let sent: Sent[] = [];
const mockFetch: typeof fetch = async (input, init = {}) => {
  sent.push({ url: String(input), headers: { ...(init.headers as Record<string, string>) }, body: String(init.body) });
  return new Response('ok', { status: 200 });
};

const call = (method: string, path: string, body?: unknown) => t.app.request(path, {
  method, headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
  body: body === undefined ? undefined : JSON.stringify(body),
});
const MIN = 60_000;

/** A 60 min webinar that went live 50 min ago and just ended; Anna watched 40 min and clicked, Bob never joined. */
async function endedWebinar() {
  const w = await (await call('POST', '/v1/webinars', { title: 'Sell more with webinars', starts_at: '2026-12-01T15:00:00Z', duration_min: 60, max_viewers: 80 })).json() as { id: string };
  const reg = async (email: string, name: string) =>
    (await (await call('POST', `/v1/webinars/${w.id}/registrations`, { email, name })).json() as { id: string }).id;
  const anna = await reg('anna@example.com', 'Anna de Vries');
  const bob = await reg('bob@example.com', 'Bob');
  await t.sql`update registrations set utm = ${t.sql.json({ source: 'linkedin', medium: 'social', campaign: 'dec-webinar' })}, source = 'public' where id = ${anna}`;
  const now = Date.now();
  await t.sql`update webinars set status = 'live' where id = ${w.id}`;
  await t.sql`update live_events set created_at = ${new Date(now - 50 * MIN)} where webinar_id = ${w.id} and type = 'webinar.live'`;
  await t.sql`insert into attendance (tenant_id, webinar_id, registration_id, joined_at, left_at)
    values (${tenantId}, ${w.id}, ${anna}, ${new Date(now - 45 * MIN)}, ${new Date(now - 5 * MIN)})`;
  await t.sql`insert into funnel_events (tenant_id, webinar_id, registration_id, type, data)
    values (${tenantId}, ${w.id}, ${anna}, 'cta_click', ${t.sql.json({ cta: 'offer' })})`;
  await t.sql`update webinars set status = 'ended', ended_at = ${new Date(now)} where id = ${w.id}`;
  return { webinarId: w.id, anna, bob };
}

beforeAll(async () => { t = await startMcpApp(); });
afterAll(async () => t.stop());
beforeEach(async () => {
  await t.reset();
  ({ apiKey: key, tenantId } = await t.tenant('A'));
  sent = [];
});

describe('GHL attendee.summary webhook', () => {
  it('sends one flat, signed body per registrant on webinar end: 40 min + click is hot, a no-show is no_show', async () => {
    const res = await call('POST', '/v1/webhooks', { url: 'https://services.leadconnectorhq.com/hooks/abc', events: ['attendee.summary'], format: 'ghl' });
    expect(res.status).toBe(201);
    const hook = await res.json() as { id: string; secret: string; format: string };
    expect(hook.format).toBe('ghl');
    const { webinarId, anna, bob } = await endedWebinar();

    expect(await tick(t.sql, { fetch: mockFetch })).toMatchObject({ delivered: 2, failed: 0 });
    const bodies = sent.map((s) => JSON.parse(s.body));
    const a = bodies.find((b) => b.email === 'anna@example.com');
    expect(a).toMatchObject({
      event: 'attendee.summary', email: 'anna@example.com', name: 'Anna de Vries', first_name: 'Anna', last_name: 'de Vries',
      registration_id: anna, webinar_id: webinarId, webinar_title: 'Sell more with webinars',
      attended: 'yes', minutes_watched: 40, clicked_cta: 'yes', cta_clicks: 1, heat: 'hot', tag: 'webinar-hot',
      registration_source: 'public', utm_source: 'linkedin', utm_medium: 'social', utm_campaign: 'dec-webinar', utm_term: '',
    });
    expect(a.event_id).toMatch(new RegExp(`^evt_\\d+_${anna}$`));
    // Flat: no nested objects or arrays, so GHL can map every field.
    for (const v of Object.values(a)) expect(['string', 'number']).toContain(typeof v);
    expect(bodies.find((b) => b.email === 'bob@example.com')).toMatchObject({
      registration_id: bob, attended: 'no', minutes_watched: 0, clicked_cta: 'no', heat: 'no_show', tag: 'webinar-no-show', first_name: 'Bob', last_name: '',
    });

    // Same signing and headers as every webhook.
    const s = sent[0]!;
    expect(s.headers['Webinarclose-Event']).toBe('attendee.summary');
    const [, ts, v1] = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(s.headers['Webinarclose-Signature']!)!;
    expect(v1).toBe(createHmac('sha256', hook.secret).update(`${ts}.${s.body}`).digest('hex'));

    // The delivery log names the event and the registrant; a second pass sends nothing again.
    const log = await (await call('GET', `/v1/webhooks/${hook.id}/deliveries`)).json() as { data: { event_type: string; registration_id: string; status: string }[] };
    expect(log.data.map((d) => [d.event_type, d.status]).sort()).toEqual([['attendee.summary', 'delivered'], ['attendee.summary', 'delivered']]);
    expect(log.data.map((d) => d.registration_id).sort()).toEqual([anna, bob].sort());
    sent = [];
    await tick(t.sql, { fetch: mockFetch });
    expect(sent).toEqual([]);
  });

  it('standard format wraps the same summary in the envelope; webinar.ended alone still sends one event', async () => {
    await call('POST', '/v1/webhooks', { url: 'https://hooks.example.com/wc', events: ['attendee.summary', 'webinar.ended'] });
    const { anna } = await endedWebinar();
    await tick(t.sql, { fetch: mockFetch });
    const bodies = sent.map((s) => JSON.parse(s.body));
    expect(bodies.filter((b) => b.type === 'webinar.ended')).toHaveLength(1);
    const a = bodies.find((b) => b.type === 'attendee.summary' && b.data.registration_id === anna);
    expect(a.id).toMatch(new RegExp(`^evt_\\d+_${anna}$`));
    expect(a.data).toMatchObject({ heat: 'hot', tag: 'webinar-hot', minutes_watched: 40 });
  });

  it('an erased registrant is never sent', async () => {
    await call('POST', '/v1/webhooks', { url: 'https://hooks.example.com/wc', events: ['attendee.summary'], format: 'ghl' });
    const { bob } = await endedWebinar();
    await t.sql`delete from registrations where id = ${bob}`;
    await tick(t.sql, { fetch: mockFetch });
    expect(sent.map((s) => JSON.parse(s.body).email)).toEqual(['anna@example.com']);
  });

  it('refuses format ghl with other events', async () => {
    const res = await call('POST', '/v1/webhooks', { url: 'https://hooks.example.com/wc', events: ['attendee.summary', 'cta.clicked'], format: 'ghl' });
    expect(res.status).toBe(400);
    expect((await call('POST', '/v1/webhooks', { url: 'https://hooks.example.com/wc', events: ['attendee.summary'], format: 'xml' })).status).toBe(400);
  });
});
