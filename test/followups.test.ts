import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { insertKey, mintKey } from '../src/keys.js';
import { tick, type MailMessage, type SendMail } from '../src/mail.js';
import { startMcpApp } from './helpers/mcp.js';

// Call list, lead context and follow-up drafts (draft, approve, send) on PGlite; mail goes to a recording mock sender.
// live_events / polls / poll_answers rows are inserted directly (migration 014 schema), no live routes needed.

const BASE = 'https://wc.example';
let NOW = new Date('2026-12-01T12:00:00Z');
const START = new Date('2026-12-01T15:00:00Z');
const at = (min: number, sec = 0) => new Date(START.getTime() + min * 60_000 + sec * 1000);
let env: Awaited<ReturnType<typeof startMcpApp>>;
let A: { tenantId: string; apiKey: string }, B: { tenantId: string; apiKey: string }, writeKey: string, readKey: string;

beforeAll(async () => { env = await startMcpApp({ cfg: { publicUrl: BASE }, deps: { now: () => NOW } }); });
afterAll(async () => env.stop());
beforeEach(async () => {
  NOW = new Date('2026-12-01T12:00:00Z');
  await env.reset();
  A = await env.tenant('Acme');
  B = await env.tenant('Other');
  await env.sql`update tenants set billing_email = 'owner@acme.example' where id = ${A.tenantId}`;
  writeKey = mintKey('test'); readKey = mintKey('test');
  await insertKey(env.sql, A.tenantId, writeKey, 'test');
  await insertKey(env.sql, A.tenantId, readKey, 'test');
  await env.sql`update api_keys set scope = 'write' where key_hint = ${writeKey.slice(-4)} and tenant_id = ${A.tenantId}`;
  await env.sql`update api_keys set scope = 'read' where key_hint = ${readKey.slice(-4)} and tenant_id = ${A.tenantId}`;
});

const api = async (method: string, path: string, body?: unknown, key = A.apiKey) => {
  const res = await env.app.request(path, {
    method, headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() as any };
};
const webinar = async (extra: Record<string, unknown> = {}, key = A.apiKey) =>
  (await api('POST', '/v1/webinars', { title: 'Close more deals', starts_at: START.toISOString(), duration_min: 45, max_viewers: 50, ...extra }, key)).body as { id: string; tenant_id: string };
const register = async (w: string, email: string, name: string, extra: Record<string, unknown> = {}, key = A.apiKey) =>
  (await api('POST', `/v1/webinars/${w}/registrations`, { email, name, ...extra }, key)).body as { id: string; ref_code: string; tenant_id: string };

type Reg = { id: string; tenant_id: string };
const attend = (w: string, r: Reg, from: Date, seconds: number) => env.sql`
  insert into attendance (tenant_id, webinar_id, registration_id, joined_at, left_at)
  values (${r.tenant_id}, ${w}, ${r.id}, ${from}, ${new Date(from.getTime() + seconds * 1000)})`;
const click = (w: string, r: Reg, cta: string, when: Date) => env.sql`
  insert into funnel_events (tenant_id, webinar_id, registration_id, type, data, created_at)
  values (${r.tenant_id}, ${w}, ${r.id}, 'cta_click', ${env.sql.json({ cta })}, ${when})`;
const chat = (w: string, r: Reg, text: string, when: Date, hidden = false) => env.sql`
  insert into live_events (tenant_id, webinar_id, registration_id, type, actor, data, created_at)
  values (${r.tenant_id}, ${w}, ${r.id}, 'chat.message', 'viewer', ${env.sql.json({ text, name: 'x', role: 'viewer', hidden })}, ${when})`;
const poll = async (w: string, tenantId: string, question: string, options: string) =>
  (await env.sql<{ id: string }[]>`insert into polls (tenant_id, webinar_id, question, options, actor, status)
    values (${tenantId}, ${w}, ${question}, ${options}::text[], 'host', 'closed') returning id`)[0]!.id;
const answer = (pollId: string, r: Reg, choices: string) => env.sql`
  insert into poll_answers (poll_id, tenant_id, registration_id, choices) values (${pollId}, ${r.tenant_id}, ${r.id}, ${choices}::smallint[])`;

/** A webinar with three people: Ann (hot), Cy (cold attendee), Bo (no-show who referred Ann). */
async function scenario() {
  const w = await webinar();
  const bo = await register(w.id, 'bo@x.example', 'Bo');
  const ann = await register(w.id, 'ann@x.example', 'Ann', { ref: bo.ref_code, utm: { source: 'linkedin' } });
  const cy = await register(w.id, 'cy@x.example', 'Cy');
  await env.sql`insert into live_events (tenant_id, webinar_id, type, actor, data, created_at) values (${A.tenantId}, ${w.id}, 'webinar.live', 'system', '{}', ${at(2)})`;
  await attend(w.id, ann, at(2), 30 * 60);
  await attend(w.id, ann, at(33), 11 * 60); // 41 min in two sessions
  await attend(w.id, cy, at(2), 10 * 60);
  await click(w.id, ann, 'book-demo', at(40, 5));
  await click(w.id, ann, 'book-demo', at(41));
  await chat(w.id, ann, 'Great session', at(10));
  await chat(w.id, ann, 'What does it cost for a team of five?', at(12, 30));
  await chat(w.id, ann, 'buy buy buy spam', at(13), true); // hidden: does not count
  await env.sql`update funnel_events set created_at = ${NOW} where type = 'registered'`; // DB clock otherwise
  const p = await poll(w.id, A.tenantId, 'Team size?', '{1-5,6-20,21+}');
  await answer(p, ann, '{0}');
  // Over: watch time is clamped to went-live .. ended, and follow-ups can only be sent after the end.
  await env.sql`update webinars set status = 'ended', ended_at = ${at(46)} where id = ${w.id}`;
  return { w, ann, bo, cy, poll: p };
}

/** Records every message; batch like Resend's. */
const recorder = () => {
  const sent: MailMessage[] = [];
  const send = Object.assign(async (m: MailMessage) => { sent.push(m); return { id: `re_${sent.length}` }; }, {
    batch: async (ms: MailMessage[]) => ms.map((m) => { sent.push(m); return { id: `re_${sent.length}` }; }),
  }) as SendMail;
  return { sent, run: () => tick(env.sql, { send, from: 'Webinarclose <noreply@example.com>', publicUrl: BASE, now: () => NOW }) };
};

describe('GET /v1/webinars/:id/call-list', () => {
  it('scores, sorts and explains every registrant; counts per tier', async () => {
    const { w, ann, bo, cy } = await scenario();
    const r = await api('GET', `/v1/webinars/${w.id}/call-list`, undefined, readKey);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ webinar_id: w.id, weights_version: 1, lang: 'en', total: 3, counts: { hot: 1, warm: 0, cold: 2 }, scored_at: NOW.toISOString() });
    expect(r.body.data.map((d: any) => [d.registration_id, d.tier, d.next_step])).toEqual([
      [ann.id, 'hot', 'call_now'], [cy.id, 'cold', 'nurture'], [bo.id, 'cold', 'reengage_no_show'],
    ]);
    const a = r.body.data[0];
    // 15 + 27 (91%) + 25 (2 clicks) + 6 (question) + 3 (chat) + 10 (cost) + 3 (poll) + 2 (via ref) = 91
    expect(a.score).toBe(91);
    expect(a.reasons.map((x: any) => x.text)).toEqual([
      'attended live', 'watched 91% (41 of 45 min)', 'clicked CTA book-demo 2x',
      "asked 1 question, first: 'What does it cost for a team of five?'", 'sent 1 chat message', 'mentioned "cost"',
      'answered 1 poll', "came via another registrant's invite link", 'came from utm_source=linkedin',
    ]);
    expect(a.signals).toMatchObject({ watch_s: 41 * 60, watch_pct: 91, cta_clicks: 2, chat_messages: 2, questions: 1, buying_intent: 'cost', came_via_ref: true });
    expect(a.followup).toEqual({ status: null });
    expect(r.body.data[2].reasons.map((x: any) => x.code)).toEqual(['no_show', 'referred']);
    expect(r.body.data[2].score).toBe(5);
  });

  it('tier filter (one or a comma list), limit, lang nl; invalid values are 400', async () => {
    const { w, ann } = await scenario();
    const hot = await api('GET', `/v1/webinars/${w.id}/call-list?tier=hot`);
    expect(hot.body.data.map((d: any) => d.registration_id)).toEqual([ann.id]);
    expect(hot.body.counts).toEqual({ hot: 1, warm: 0, cold: 2 }); // counts stay over everyone
    expect((await api('GET', `/v1/webinars/${w.id}/call-list?tier=hot,cold`)).body.data).toHaveLength(3);
    expect((await api('GET', `/v1/webinars/${w.id}/call-list?limit=1`)).body.data).toHaveLength(1);
    const nl = await api('GET', `/v1/webinars/${w.id}/call-list?lang=nl&limit=1`);
    expect(nl.body.data[0].reasons[1].text).toBe('keek 91% (41 van 45 min)');
    for (const q of ['tier=lukewarm', 'limit=0', 'limit=501', 'limit=abc', 'lang=de']) {
      expect((await api('GET', `/v1/webinars/${w.id}/call-list?${q}`)).status, q).toBe(400);
    }
  });

  it('defaults to the page language; another tenant gets 404', async () => {
    const { w } = await scenario();
    await env.sql`update webinars set page = ${env.sql.json({ language: 'nl' })} where id = ${w.id}`;
    const r = await api('GET', `/v1/webinars/${w.id}/call-list?limit=1`);
    expect(r.body.lang).toBe('nl');
    expect(r.body.data[0].reasons[0].text).toBe('was live aanwezig');
    expect((await api('GET', `/v1/webinars/${w.id}/call-list`, undefined, B.apiKey)).status).toBe(404);
    expect((await api('GET', '/v1/webinars/not-a-uuid/call-list')).status).toBe(404);
  });

  it('unsubscribed and suppressed people show it; the draft status is on the row', async () => {
    const { w, cy } = await scenario();
    await env.sql`update registrations set unsubscribed_at = now() where id = ${cy.id}`;
    await env.sql`insert into mail_suppressions (tenant_id, email, reason) values (null, 'cy@x.example', 'bounce')`;
    await api('PUT', `/v1/registrations/${cy.id}/followup`, { subject: 'Hi', body: 'Thanks' });
    const row = (await api('GET', `/v1/webinars/${w.id}/call-list`)).body.data.find((d: any) => d.registration_id === cy.id);
    expect(row.reasons.map((x: any) => x.code)).toEqual(expect.arrayContaining(['unsubscribed', 'suppressed']));
    expect(row.signals).toMatchObject({ unsubscribed: true, suppressed: true });
    expect(row.followup).toEqual({ status: 'draft' });
  });
});

describe('GET /v1/registrations/:id/context', () => {
  it('everything about one person, with mm:ss offsets from when the webinar went live', async () => {
    const { w, ann, poll: pollId } = await scenario();
    const w2 = await webinar({ title: 'Second' });
    const again = await register(w2.id, 'ann@x.example', 'Ann');
    const r = await api('GET', `/v1/registrations/${ann.id}/context`, undefined, readKey);
    expect(r.status).toBe(200);
    const b = r.body;
    expect(b.registration).toMatchObject({ id: ann.id, email: 'ann@x.example', utm: { source: 'linkedin' }, source: 'api' });
    expect(b.registration.join_token).toBeUndefined();
    expect(b.webinar).toMatchObject({ id: w.id, title: 'Close more deals', duration_min: 45, went_live_at: at(2).toISOString() });
    expect(b.sessions).toHaveLength(2);
    expect(b.watch).toEqual({ seconds: 41 * 60, minutes: 41, pct: 91, duration_min: 45, sessions: 2 });
    expect(b.chat.map((m: any) => [m.text, m.offset, m.hidden])).toEqual([
      ['Great session', '08:00', false], ['What does it cost for a team of five?', '10:30', false], ['buy buy buy spam', '11:00', true],
    ]);
    expect(b.cta_clicks.map((x: any) => [x.key, x.offset])).toEqual([['book-demo', '38:05'], ['book-demo', '39:00']]);
    expect(b.polls).toEqual([expect.objectContaining({ poll_id: pollId, question: 'Team size?', answers: ['1-5'] })]);
    expect(b.timeline.map((e: any) => e.type)).toEqual(['registered', 'cta_click', 'cta_click']);
    expect(b.timeline[0].offset).toMatch(/^-\d{2,}:\d{2}$/); // registered before the start
    expect(b.score).toMatchObject({ score: 91, tier: 'hot', next_step: 'call_now', weights_version: 1 });
    expect(b.mail).toMatchObject({ emails_enabled: true, notify: true, unsubscribed: false, suppressed: false, confirmation_sent: false, followup: null });
    expect(b.mail.outbox.map((m: any) => m.kind)).toEqual(['confirmation', 'reminder_1h', 'live']); // 24 h reminder was past at registration
    expect(b.other_registrations).toEqual([expect.objectContaining({ registration_id: again.id, webinar_id: w2.id, webinar_title: 'Second', attended: false })]);
  });

  it('uses the planned start without a live event; 404 for another tenant', async () => {
    const w = await webinar();
    const r = await register(w.id, 'dee@x.example', 'Dee');
    await chat(w.id, r, 'hello', at(1, 5));
    const b = (await api('GET', `/v1/registrations/${r.id}/context?lang=nl`)).body;
    expect(b.chat[0].offset).toBe('01:05');
    expect(b.score.reasons[0].text).toBe('was er niet bij');
    expect((await api('GET', `/v1/registrations/${r.id}/context`, undefined, B.apiKey)).status).toBe(404);
    expect((await api('GET', `/v1/registrations/${r.id}/context?lang=fr`)).status).toBe(400);
  });
});

describe('follow-up drafts', () => {
  it('PUT creates (201) and replaces; strict body; one-line subject; 404 for another tenant', async () => {
    const { ann } = await scenario();
    const put = (body: unknown, key = writeKey) => api('PUT', `/v1/registrations/${ann.id}/followup`, body, key);
    const c = await put({ subject: 'Your question about pricing', body: 'Hi Ann,\n\nThanks for joining.' });
    expect(c.status).toBe(201);
    expect(c.body).toMatchObject({ registration_id: ann.id, status: 'draft', subject: 'Your question about pricing', approved_by: null });
    expect(c.body.drafted_by).toMatch(/^[0-9a-f-]{36}$/); // the key id
    expect((await put({ subject: 'x', body: 'y', to: 'evil@x.example' })).body.error.details.unknown_fields).toEqual(['to']);
    expect((await put({ subject: 'a\nBcc: x', body: 'y' })).status).toBe(400);
    expect((await put({ subject: 'a'.repeat(151), body: 'y' })).status).toBe(400);
    expect((await put({ subject: 'ok', body: 'y'.repeat(5001) })).status).toBe(400);
    expect((await put({ subject: 'ok' })).status).toBe(400);
    expect((await api('PUT', `/v1/registrations/${ann.id}/followup`, { subject: 'a', body: 'b' }, B.apiKey)).status).toBe(404);
  });

  it('approve: write key 403 insufficient_scope, admin ok; content change resets approval; same content keeps it', async () => {
    const { ann } = await scenario();
    await api('PUT', `/v1/registrations/${ann.id}/followup`, { subject: 'S', body: 'B' }, writeKey);
    const denied = await api('POST', `/v1/registrations/${ann.id}/followup/approve`, undefined, writeKey);
    expect(denied.status).toBe(403);
    expect(denied.body.error).toMatchObject({ code: 'insufficient_scope', details: { required: 'admin' } });
    const ok = await api('POST', `/v1/registrations/${ann.id}/followup/approve`);
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ status: 'approved' });
    expect(ok.body.approved_by).toMatch(/^[0-9a-f-]{36}$/);
    expect((await api('POST', `/v1/registrations/${ann.id}/followup/approve`)).body.approved_at).toBe(ok.body.approved_at); // idempotent
    const same = await api('PUT', `/v1/registrations/${ann.id}/followup`, { subject: 'S', body: 'B' }, writeKey);
    expect(same.body.status).toBe('approved');
    const changed = await api('PUT', `/v1/registrations/${ann.id}/followup`, { subject: 'S', body: 'B, now with a link' }, writeKey);
    expect(changed.body).toMatchObject({ status: 'draft', approved_by: null, approved_at: null });
  });

  it('approve refuses a draft that changed since the approver read it, and a missing draft', async () => {
    const { ann, cy } = await scenario();
    const first = (await api('PUT', `/v1/registrations/${ann.id}/followup`, { subject: 'S', body: 'v1' })).body;
    await new Promise((r) => setTimeout(r, 5));
    await api('PUT', `/v1/registrations/${ann.id}/followup`, { subject: 'S', body: 'v2' });
    const stale = await api('POST', `/v1/registrations/${ann.id}/followup/approve`, { expected_updated_at: first.updated_at });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('conflict');
    const current = (await api('GET', `/v1/webinars/${first.webinar_id}/followups`)).body.data[0];
    expect((await api('POST', `/v1/registrations/${ann.id}/followup/approve`, { expected_updated_at: current.updated_at })).status).toBe(200);
    expect((await api('POST', `/v1/registrations/${ann.id}/followup/approve`, { note: 'x' })).status).toBe(400);
    expect((await api('POST', `/v1/registrations/${cy.id}/followup/approve`)).status).toBe(404);
  });

  it('GET followups lists drafts with counts and a status filter', async () => {
    const { w, ann, cy } = await scenario();
    await api('PUT', `/v1/registrations/${ann.id}/followup`, { subject: 'S', body: 'B' });
    await api('PUT', `/v1/registrations/${cy.id}/followup`, { subject: 'S2', body: 'B2' });
    await api('POST', `/v1/registrations/${ann.id}/followup/approve`);
    const all = (await api('GET', `/v1/webinars/${w.id}/followups`)).body;
    expect(all.counts).toEqual({ draft: 1, approved: 1, queued: 0, sent: 0, skipped: 0 });
    expect(all.data.map((d: any) => d.email)).toEqual(['ann@x.example', 'cy@x.example']);
    expect((await api('GET', `/v1/webinars/${w.id}/followups?status=approved`)).body.data.map((d: any) => d.registration_id)).toEqual([ann.id]);
    expect((await api('GET', `/v1/webinars/${w.id}/followups?status=nope`)).status).toBe(400);
    expect((await api('GET', `/v1/webinars/${w.id}/followups`, undefined, B.apiKey)).status).toBe(404);
  });
});

describe('POST /v1/webinars/:id/followups/send', () => {
  const draft = async (r: Reg, approve = true) => {
    await api('PUT', `/v1/registrations/${r.id}/followup`, { subject: `For ${r.id.slice(0, 4)}`, body: 'Hello <b>there</b>,\n\nLine two\nline three' });
    if (approve) await api('POST', `/v1/registrations/${r.id}/followup/approve`);
  };

  it('queues only approved drafts of this webinar; per-id reasons; never another webinar\'s registrant', async () => {
    const { w, ann, bo, cy } = await scenario();
    const w2 = await webinar({ title: 'Other webinar' });
    const elsewhere = await register(w2.id, 'eve@x.example', 'Eve');
    await draft(ann); await draft(bo, false); await draft(elsewhere);
    const unknown = '00000000-0000-4000-8000-000000000000';
    const r = await api('POST', `/v1/webinars/${w.id}/followups/send`, { registration_ids: [ann.id, bo.id, cy.id, elsewhere.id, unknown] }, writeKey);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ webinar_id: w.id, queued: 1, skipped: 4 });
    expect(new Map(r.body.results.map((x: any) => [x.registration_id, x.reason ?? x.status]))).toEqual(new Map([
      [ann.id, 'queued'], [bo.id, 'not_approved'], [cy.id, 'no_draft'], [elsewhere.id, 'no_draft'], [unknown, 'no_draft'],
    ]));
    const box = await env.sql`select registration_id, kind, status, meta from mail_outbox where kind = 'followup'`;
    expect(box).toEqual([expect.objectContaining({ registration_id: ann.id, status: 'pending', meta: expect.objectContaining({ draft_id: expect.any(String) }) })]);
    const d = (await api('GET', `/v1/webinars/${w.id}/followups?status=queued`)).body.data;
    expect(d.map((x: any) => x.registration_id)).toEqual([ann.id]);
    // Again: already queued; a queued draft cannot change any more.
    const again = await api('POST', `/v1/webinars/${w.id}/followups/send`, { registration_ids: [ann.id] });
    expect(again.body.results).toEqual([{ registration_id: ann.id, status: 'skipped', reason: 'already_sent' }]);
    const edit = await api('PUT', `/v1/registrations/${ann.id}/followup`, { subject: 'x', body: 'y' });
    expect(edit.status).toBe(409);
    expect(edit.body.error.code).toBe('already_sent');
    expect((await api('POST', `/v1/registrations/${ann.id}/followup/approve`)).body.error.code).toBe('already_sent');
    // The other webinar's draft went nowhere.
    expect((await api('GET', `/v1/webinars/${w2.id}/followups`)).body.counts.approved).toBe(1);
  });

  it('without registration_ids sends every approved draft of the webinar', async () => {
    const { w, ann, bo, cy } = await scenario();
    await draft(ann); await draft(bo); await draft(cy, false);
    const r = await api('POST', `/v1/webinars/${w.id}/followups/send`);
    expect(r.body).toMatchObject({ queued: 2, skipped: 0 });
    expect((await api('POST', `/v1/webinars/${w.id}/followups/send`, { registration_ids: [] })).status).toBe(400);
    expect((await api('POST', `/v1/webinars/${w.id}/followups/send`, { registration_ids: ['x'] })).status).toBe(400);
    expect((await api('POST', `/v1/webinars/${w.id}/followups/send`, { to: ['a@b.example'] })).status).toBe(400);
    expect((await api('POST', `/v1/webinars/${w.id}/followups/send`, {}, B.apiKey)).status).toBe(404);
  });

  it('skips when emails are off (draft stays approved), notify false, unsubscribed or suppressed (draft skipped)', async () => {
    const { w, ann, bo, cy } = await scenario();
    const dee = await register(w.id, 'dee@x.example', 'Dee', { notify: false });
    for (const r of [ann, bo, cy, dee]) await draft(r);
    await env.sql`update webinars set emails_enabled = false where id = ${w.id}`;
    const off = await api('POST', `/v1/webinars/${w.id}/followups/send`);
    expect(off.body.results.every((x: any) => x.reason === 'emails_disabled')).toBe(true);
    expect((await api('GET', `/v1/webinars/${w.id}/followups`)).body.counts.approved).toBe(4);
    await env.sql`update webinars set emails_enabled = true where id = ${w.id}`;
    await env.sql`update registrations set unsubscribed_at = now() where id = ${bo.id}`;
    await env.sql`insert into mail_suppressions (tenant_id, email, reason) values (${A.tenantId}, 'cy@x.example', 'complaint')`;
    const r = await api('POST', `/v1/webinars/${w.id}/followups/send`);
    expect(new Map(r.body.results.map((x: any) => [x.registration_id, x.reason ?? x.status]))).toEqual(new Map([
      [ann.id, 'queued'], [bo.id, 'unsubscribed'], [cy.id, 'suppressed'], [dee.id, 'notify_off'],
    ]));
    const list = (await api('GET', `/v1/webinars/${w.id}/followups?status=skipped`)).body.data;
    expect(list.map((x: any) => x.skip_reason).sort()).toEqual(['notify_off', 'suppressed', 'unsubscribed']);
    expect(await env.sql`select 1 from mail_outbox where kind = 'followup'`).toHaveLength(1);
  });

  it('tick renders and sends it to the registrant; the trigger marks it sent and adds followup.sent', async () => {
    const { w, ann } = await scenario();
    await env.sql`update webinars set status = 'ended', ended_at = ${at(45)} where id = ${w.id}`;
    await draft(ann);
    await api('POST', `/v1/webinars/${w.id}/followups/send`);
    await env.sql`delete from mail_outbox where kind <> 'followup'`;
    NOW = at(60 * 24);
    const { sent, run } = recorder();
    expect(await run()).toEqual({ sent: 1, skipped: 0, failed: 0 });
    const m = sent[0]!;
    expect(m.to).toBe('ann@x.example');
    expect(m.replyTo).toBe('owner@acme.example');
    expect(m.subject).toBe(`For ${ann.id.slice(0, 4)}`);
    expect(m.text).toContain('Hello <b>there</b>,\n\nLine two\nline three');
    expect(m.text).toContain('Stop emails about this webinar: https://wc.example/u/');
    expect(m.html).toContain('Hello &lt;b&gt;there&lt;/b&gt;,');
    expect(m.html).toContain('Line two<br>line three');
    expect(m.html).not.toContain('<b>there');
    expect(m.headers!['List-Unsubscribe']).toMatch(/^<https:\/\/wc\.example\/u\/[0-9a-f-]+>$/);
    for (const s of [m.subject, m.html, m.text]) expect(s).not.toMatch(/[\u2013\u2014]/);
    const [d] = await env.sql`select status from followup_drafts where registration_id = ${ann.id}`;
    expect(d!.status).toBe('sent');
    const ev = await env.sql`select type, actor, registration_id, data from live_events where type = 'followup.sent'`;
    expect(ev).toEqual([expect.objectContaining({ actor: 'system', registration_id: ann.id, data: { draft_id: expect.any(String) } })]);
    expect(await run()).toEqual({ sent: 0, skipped: 0, failed: 0 });
  });

  it('nl footer; unsubscribed after queueing or 14 days after the end: skipped, the draft says why, and can be sent again', async () => {
    const { w, ann, cy } = await scenario();
    await env.sql`update webinars set status = 'ended', ended_at = ${at(45)}, page = ${env.sql.json({ language: 'nl' })} where id = ${w.id}`;
    await draft(ann); await draft(cy);
    await api('POST', `/v1/webinars/${w.id}/followups/send`);
    await env.sql`delete from mail_outbox where kind <> 'followup'`;
    await env.sql`update registrations set unsubscribed_at = now() where id = ${cy.id}`;
    NOW = at(60);
    const { sent, run } = recorder();
    expect(await run()).toEqual({ sent: 1, skipped: 1, failed: 0 });
    expect(sent[0]!.text).toContain('Geen mails meer over dit webinar');
    expect(sent[0]!.text).toContain('Je krijgt deze mail omdat je je hebt aangemeld voor Close more deals.');
    const skipped = await env.sql`select status, skip_reason from followup_drafts where registration_id = ${cy.id}`;
    expect(skipped[0]).toEqual({ status: 'skipped', skip_reason: 'unsubscribed' });
    // Back on the list, edit + approve + send reuses the outbox row.
    await env.sql`update registrations set unsubscribed_at = null where id = ${cy.id}`;
    await draft(cy);
    expect((await api('POST', `/v1/webinars/${w.id}/followups/send`, { registration_ids: [cy.id] })).body.queued).toBe(1);
    NOW = at(45 + 14 * 24 * 60 + 1); // more than 14 days after the end
    expect(await run()).toEqual({ sent: 0, skipped: 1, failed: 0 });
    expect((await env.sql`select skip_reason from followup_drafts where registration_id = ${cy.id}`)[0]!.skip_reason).toBe('stale');
  });
});

describe('MCP tools', () => {
  it('get_call_list, get_lead_context, draft_followup, approve_followup (admin only), send_followup', async () => {
    const { w, ann } = await scenario();
    const admin = await env.connect(A.apiKey);
    const writer = await env.connect(writeKey);
    const list = await env.tool(writer, 'get_call_list', { webinar_id: w.id, tier: 'hot', limit: 5 });
    expect(list.result).toBe('ok');
    expect(list.data.data.map((d: any) => d.registration_id)).toEqual([ann.id]);
    const ctx = await env.tool(writer, 'get_lead_context', { registration_id: ann.id, lang: 'nl' });
    expect(ctx.data.score.reasons[0].text).toBe('was live aanwezig');
    const d = await env.tool(writer, 'draft_followup', { registration_id: ann.id, subject: 'Pricing for five', body: 'Hi Ann,\n\nHere it is.' });
    expect(d).toMatchObject({ result: 'ok', data: { status: 'draft' } });
    expect(await env.tool(writer, 'approve_followup', { registration_id: ann.id })).toMatchObject({ result: 'error', error_code: 'insufficient_scope' });
    const write = await env.connect(writeKey, { scope: 'write' });
    expect((await write.listTools()).tools.map((t) => t.name)).not.toContain('approve_followup');
    expect(await env.tool(admin, 'approve_followup', { registration_id: ann.id, expected_updated_at: d.data.updated_at })).toMatchObject({ result: 'ok', data: { status: 'approved' } });
    const s = await env.tool(writer, 'send_followup', { webinar_id: w.id });
    expect(s).toMatchObject({ result: 'ok', data: { queued: 1, skipped: 0 } });
    expect(await env.tool(writer, 'draft_followup', { registration_id: ann.id, subject: 'x', body: 'y' })).toMatchObject({ result: 'error', error_code: 'already_sent' });
    expect(await env.tool(writer, 'get_call_list', { webinar_id: '00000000-0000-4000-8000-000000000000' })).toMatchObject({ result: 'error', error_code: 'not_found' });
  });
});
