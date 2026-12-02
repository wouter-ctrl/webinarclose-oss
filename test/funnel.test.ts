import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { AccessToken } from 'livekit-server-sdk';
import { createApp, roomName } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { connect, migrate } from '../src/db.js';
import { createTenant } from '../src/keys.js';
import { merge, mergeVars, pageSchema, validateAnswers, resolveFields, type WebinarRow } from '../src/page.js';
import { renderMail } from '../src/mail-templates.js';
import { sourceFrom } from '../src/funnel.js';

// Tests truncate tables: refuse anything but the local dev database.
const dbUrl = new URL(process.env.WC_DATABASE_URL ?? 'postgres://unset');
if (!['127.0.0.1', 'localhost'].includes(dbUrl.hostname)) throw new Error(`refusing to test against ${dbUrl.hostname}`);

const cfg = { ...loadConfig(), publicUrl: 'https://wc.example', trustProxy: true };
const sql = connect();
const NOW = new Date('2026-12-01T12:00:00Z');
const app = createApp(sql, cfg, { now: () => NOW });
const SITE = 'https://www.client.example';
let keyA: string, keyB: string, pubA: string, tenantA: string;
let ip = 0;

type Init = { key?: string; origin?: string; body?: unknown; headers?: Record<string, string> };
const call = (method: string, path: string, o: Init = {}) => app.request(path, {
  method,
  headers: {
    ...(o.key ? { Authorization: `Bearer ${o.key}` } : {}), ...(o.origin ? { Origin: o.origin } : {}),
    'Content-Type': 'application/json', 'X-Forwarded-For': `10.9.${Math.floor(++ip / 250)}.${ip % 250}`, ...o.headers,
  },
  body: o.body === undefined ? undefined : JSON.stringify(o.body),
});
const json = async (r: Response) => (await r.json()) as any;
const FIELDS = [
  { key: 'company' }, { key: 'phone', required: true },
  { key: 'team_size', label: 'Team size', type: 'select', options: ['1-10', '11-50'], required: true },
  { key: 'goal', label: 'Your goal', type: 'textarea' }, { key: 'tips', label: 'Send tips', type: 'checkbox' },
];
const newWebinar = async (key = keyA, page: Record<string, unknown> = {}) => {
  const r = await call('POST', '/v1/webinars', { key, body: { title: 'Close more deals', starts_at: '2026-12-01T15:00:00Z', duration_min: 60, max_viewers: 80, page } });
  expect(r.status).toBe(201);
  return (await r.json()) as { id: string; slug: string; tenant_id: string };
};
const form = (slug: string, b: Record<string, string>) => app.request(`/w/${slug}`, {
  method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Forwarded-For': `10.8.0.${++ip % 250}` }, body: new URLSearchParams(b).toString(),
});
const signedWebhook = async (event: Record<string, unknown>) => {
  const body = JSON.stringify(event);
  const at = new AccessToken(cfg.livekitApiKey, cfg.livekitApiSecret);
  at.sha256 = createHash('sha256').update(body).digest('base64');
  return app.request('/livekit/webhook', { method: 'POST', headers: { Authorization: await at.toJwt(), 'Content-Type': 'application/webhook+json' }, body });
};
let seq = 0;
const lk = (event: string, w: { id: string; tenant_id: string }, extra: Record<string, unknown>, at: number) => ({
  id: `EV_funnel_${Date.now()}_${seq++}`, event, createdAt: String(Math.floor(at / 1000)), room: { sid: 'RM', name: roomName(w.tenant_id, w.id) }, ...extra,
});

beforeAll(async () => { await migrate(sql); });
beforeEach(async () => {
  await sql`truncate tenants cascade`;
  ({ apiKey: keyA, tenantId: tenantA } = await createTenant(sql, 'Acme Sales', 'test'));
  ({ apiKey: keyB } = await createTenant(sql, 'Tenant B', 'test'));
  pubA = (await json(await call('PUT', '/v1/embed', { key: keyA, body: { allowed_origins: [SITE] } }))).publishable_key;
});
afterAll(async () => { await sql.end(); });

describe('page.fields', () => {
  it('validates the field definitions', () => {
    const bad = (fields: unknown) => pageSchema.safeParse({ fields }).success;
    expect(bad(FIELDS)).toBe(true);
    expect(bad([{ key: 'Company', label: 'X' }])).toBe(false); // uppercase
    expect(bad([{ key: 'email', label: 'X' }])).toBe(false); // reserved
    expect(bad([{ key: 'utm_source', label: 'X' }])).toBe(false);
    expect(bad([{ key: 'role', label: 'Role', type: 'select' }])).toBe(false); // select needs options
    expect(bad([{ key: 'role', label: 'Role', options: ['a'] }])).toBe(false); // options only for select
    expect(bad([{ key: 'role' }])).toBe(false); // label needed unless built in
    expect(bad([{ key: 'a', label: 'A' }, { key: 'a', label: 'B' }])).toBe(false);
    expect(bad(Array.from({ length: 11 }, (_, i) => ({ key: `f${i}`, label: 'F' })))).toBe(false);
  });
  it('built-ins get labels in the page language', () => {
    expect(resolveFields({ language: 'nl', fields: [{ key: 'company' }, { key: 'phone' }] }).map((f) => [f.label, f.type]))
      .toEqual([['Bedrijf', 'text'], ['Telefoonnummer', 'tel']]);
  });
  it('validates answers server side', () => {
    const f = resolveFields({ fields: FIELDS as never });
    expect(validateAnswers(f, { phone: '+31 6 1234 5678', team_size: '1-10', tips: '1' }))
      .toEqual({ ok: true, answers: { phone: '+31 6 1234 5678', team_size: '1-10', tips: true } });
    expect(validateAnswers(f, { phone: 'call me', team_size: '1000', other: 'x' }))
      .toEqual({ ok: false, errors: { other: 'unknown', phone: 'invalid', team_size: 'invalid' } });
    expect(validateAnswers(f, {})).toEqual({ ok: false, errors: { phone: 'required', team_size: 'required' } });
    expect(validateAnswers(f, { phone: '0612345678', team_size: '1-10', goal: 5 })).toMatchObject({ ok: false, errors: { goal: 'invalid' } });
  });
  it('refuses unknown merge fields when the page is saved', async () => {
    const w = await newWebinar();
    const r = await call('PATCH', `/v1/webinars/${w.id}/page`, { key: keyA, body: { thank_you_title: 'Thanks {frist_name}' } });
    expect(r.status).toBe(400);
    expect(JSON.stringify(await json(r))).toContain('unknown merge field(s): frist_name');
    const ok = await call('PATCH', `/v1/webinars/${w.id}/page`, { key: keyA, body: { fields: [{ key: 'role', label: 'Role' }], thank_you_title: 'Thanks {first_name|there}, {role}' } });
    expect(ok.status).toBe(200);
  });
});

describe('merge fields', () => {
  const w = { title: 'Close more deals', page: { fields: [{ key: 'company' }] } } as unknown as WebinarRow;
  it('fills values, fallbacks and empties', () => {
    const v = mergeVars(w, 'Acme', { name: 'Anna de Vries', answers: { company: 'Bakkerij Jansen' } });
    expect(merge('Hi {first_name|there} from {company} at {webinar_title} by {host}', v)).toBe('Hi Anna from Bakkerij Jansen at Close more deals by Acme');
    expect(merge('Hi {first_name|there}{company}', mergeVars(w, 'Acme'))).toBe('Hi there');
    expect(merge('{nope}', v)).toBe('{nope}');
  });
  it('drops registrant values that look like links or markup', () => {
    for (const evil of ['<img src=x onerror=alert(1)>', 'win at evil.example', 'https://x.example', 'a@b.c', 'x'.repeat(41)]) {
      expect(merge('{first_name|there}/{company|-}', mergeVars(w, 'H', { name: evil, answers: { company: evil } }))).toBe('there/-');
    }
  });
  it('mail override: merged subject and intro, escaped in html, defaults otherwise', () => {
    const page = { fields: [{ key: 'company' }], mail: { confirmation: { subject: '{first_name|Hi}, your seat for {webinar_title}', intro: 'See you, team {company}!' } } };
    const wr = { ...w, slug: 's', starts_at: new Date('2026-12-01T15:00:00Z'), duration_min: 60, page } as unknown as WebinarRow;
    const links = { join: 'https://j', ics: 'https://i', gcal: 'https://g', unsubscribe: 'https://u' };
    const m = renderMail({ kind: 'confirmation', w: wr, name: 'Anna', host: 'Acme', answers: { company: 'O\'Brien & "Co"' }, links });
    expect(m.subject).toBe('Anna, your seat for Close more deals');
    expect(m.html).toContain('See you, team O&#39;Brien &amp; &quot;Co&quot;!');
    expect(m.text).toContain('See you, team O\'Brien & "Co"!');
    expect(renderMail({ kind: 'reminder_1h', w: wr, name: 'Anna', host: 'Acme', links }).subject).toBe('Starts in 1 hour: Close more deals');
  });
});

describe('source tracking', () => {
  it('parses query strings leniently', () => {
    const q: Record<string, string> = { utm_source: ' linkedin ', utm_medium: 'x'.repeat(300), ref: 'bad ref!', referrer: 'javascript:alert(1)' };
    expect(sourceFrom((k) => q[k], 'https://news.example/a')).toEqual({ utm: { source: 'linkedin', medium: 'x'.repeat(200) }, ref: undefined, referrer: undefined });
    expect(sourceFrom(() => undefined, 'https://news.example/a').referrer).toBe('https://news.example/a');
  });

  it('hosted page: utm from the URL rides along in hidden inputs, custom fields validated, everything stored', async () => {
    const w = await newWebinar(keyA, { fields: FIELDS });
    const page = await app.request(`/w/${w.slug}?utm_source=linkedin&utm_campaign=dec&ref=partner-1`, { headers: { Referer: 'https://www.linkedin.com/', 'X-Forwarded-For': '10.7.0.1' } });
    const html = await page.text();
    expect(html).toContain('name="utm_source" value="linkedin"');
    expect(html).toContain('name="ref" value="partner-1"');
    expect(html).toContain('<select id="wc-f-team_size" name="f_team_size" required>');
    expect(html).toContain('Company <span class="opt">(optional)</span>');
    const hidden = { utm_source: 'linkedin', utm_campaign: 'dec', ref: 'partner-1', referrer: 'https://www.linkedin.com/' };
    const missing = await form(w.slug, { name: 'Anna', email: 'anna@x.example', ...hidden, f_phone: '' });
    expect(missing.status).toBe(400);
    const body = await missing.text();
    expect(body).toContain('Please fill in this field.');
    expect(body).toContain('name="utm_source" value="linkedin"'); // kept on the error page
    const ok = await form(w.slug, { name: 'Anna', email: 'anna@x.example', ...hidden, f_phone: '+31612345678', f_team_size: '11-50', f_company: 'Jansen BV', f_tips: '1' });
    expect(ok.status).toBe(303);
    const [r] = await sql`select answers, utm, ref, referrer from registrations`;
    expect(r).toEqual({ answers: { company: 'Jansen BV', phone: '+31612345678', team_size: '11-50', tips: true }, utm: { source: 'linkedin', campaign: 'dec' }, ref: 'partner-1', referrer: 'https://www.linkedin.com/' });
    const ev = await sql`select type, data->>'utm_source' as s, data->>'ref' as ref from funnel_events order by id`;
    expect(ev.map((e) => `${e.type}:${e.s}:${e.ref}`)).toEqual(['page_view:linkedin:partner-1', 'registered:linkedin:partner-1']);
  });

  it('public API: answers + utm + ref + referrer; bad answers name the field; first touch wins', async () => {
    const w = await newWebinar(keyA, { fields: FIELDS });
    const reg = (body: Record<string, unknown>) => call('POST', `/public/v1/webinars/${w.id}/registrations`, { key: pubA, origin: SITE, body });
    const bad = await reg({ name: 'Bo', email: 'bo@x.example', answers: { phone: 'nope', team_size: '1-10', shoe: '42' } });
    expect(bad.status).toBe(400);
    expect((await json(bad)).error.details.answers).toEqual({ shoe: 'unknown', phone: 'invalid' });
    expect((await reg({ name: 'Bo', email: 'bo@x.example', utm: { source: 'x', bogus: 'y' } })).status).toBe(400);
    const ok = await reg({ name: 'Bo', email: 'bo@x.example', answers: { phone: '0612345678', team_size: '1-10' }, utm: { source: 'newsletter' }, ref: 'abc', referrer: 'https://www.client.example/blog' });
    expect(ok.status).toBe(201);
    await reg({ name: 'Bo', email: 'bo@x.example', answers: { phone: '0699999999', team_size: '11-50' }, utm: { source: 'other' } });
    const [r] = await sql`select answers, utm, ref, referrer from registrations`;
    expect(r).toEqual({ answers: { phone: '0612345678', team_size: '1-10' }, utm: { source: 'newsletter' }, ref: 'abc', referrer: 'https://www.client.example/blog' });
    const view = await call('GET', `/public/v1/webinars/${w.id}?utm_source=newsletter`, { key: pubA, origin: SITE });
    const v = await json(view);
    expect(v.fields.map((f: { key: string }) => f.key)).toEqual(['company', 'phone', 'team_size', 'goal', 'tips']);
    expect(v.page.mail).toBeUndefined();
    expect((await sql`select count(*)::int as n from funnel_events where type = 'page_view' and data->>'surface' = 'embed'`)[0]!.n).toBe(1);
  });

  it('API registration takes answers and source too', async () => {
    const w = await newWebinar(keyA, { fields: [{ key: 'company' }] });
    const r = await call('POST', `/v1/webinars/${w.id}/registrations`, { key: keyA, body: { email: 'c@x.example', name: 'Cy', answers: { company: 'Cy BV' }, utm: { source: 'crm' } } });
    expect(r.status).toBe(201);
    expect((await json(r)).answers).toEqual({ company: 'Cy BV' });
    expect((await call('POST', `/v1/webinars/${w.id}/registrations`, { key: keyA, body: { email: 'd@x.example', name: 'D', answers: { nope: 1 } } })).status).toBe(400);
  });
});

describe('thank-you page and waiting room', () => {
  it('personal title, CTA through /c/, share link with ref, and "Welcome, Anna" later', async () => {
    const w = await newWebinar(keyA, {
      fields: [{ key: 'company' }], thank_you_title: 'Thanks {first_name|there}, see you soon', thank_you_text: 'Bring a deal from {company|your team}.',
      ctas: [{ key: 'book', label: 'Book a call', url: 'https://cal.example/acme' }], share: true,
    });
    const res = await form(w.slug, { name: 'Anna de Vries', email: 'anna@x.example', f_company: '<b>Evil</b>' });
    const loc = res.headers.get('location')!;
    const page = await (await app.request(loc)).text();
    const [reg] = await sql`select id, join_token, ref_code from registrations`;
    expect(page).toContain('<h1>Thanks Anna, see you soon</h1>');
    expect(page).toContain('Bring a deal from your team.'); // markup-looking company dropped
    expect(page).not.toContain('<b>Evil</b>');
    expect(page).toContain(`href="https://wc.example/c/${w.id}/book?r=${reg!.join_token}"`);
    expect(page).toContain(`value="https://wc.example/w/${w.slug}?ref=${reg!.ref_code}"`);
    const waiting = await (await app.request(`/w/${w.slug}/join?r=${reg!.join_token}`)).text();
    expect(waiting).toContain('Welcome, Anna');

    // A friend registers through the share link: counted as a referral of Anna
    await app.request(`/w/${w.slug}?ref=${reg!.ref_code}`, { headers: { 'X-Forwarded-For': '10.6.0.1' } });
    await form(w.slug, { name: 'Bob', email: 'bob@x.example', ref: reg!.ref_code });
    const tl = await json(await call('GET', `/v1/registrations/${reg!.id}/timeline`, { key: keyA }));
    expect(tl.referrals).toBe(1);
    const f = await json(await call('GET', `/v1/webinars/${w.id}/funnel`, { key: keyA }));
    expect(f.by_ref.find((x: { ref: string }) => x.ref === reg!.ref_code)).toMatchObject({ registered: 1, page_view: 1, referred_by: { registration_id: reg!.id, email: 'anna@x.example' } });
  });

  it('CTA redirect logs the click and only goes to the configured URL', async () => {
    const w = await newWebinar(keyA, { ctas: [{ key: 'book', label: 'Book', url: 'https://cal.example/acme' }, { key: 'local', label: 'L', url: '/demo/x' }] });
    const r = (await json(await call('POST', `/v1/webinars/${w.id}/registrations`, { key: keyA, body: { email: 'a@x.example', name: 'A' } })));
    const go = await app.request(`/c/${w.id}/book?r=${r.join_token}&url=https://evil.example&next=//evil.example`);
    expect(go.status).toBe(302);
    expect(go.headers.get('location')).toBe('https://cal.example/acme');
    expect((await app.request(`/c/${w.id}/local`)).headers.get('location')).toBe('https://wc.example/demo/x');
    expect((await app.request(`/c/${w.id}/nope?r=${r.join_token}`)).status).toBe(404);
    expect((await app.request(`/c/not-a-uuid/book`)).status).toBe(404);
    const ev = await sql`select type, registration_id, data->>'cta' as cta from funnel_events where type = 'cta_click' order by id`;
    expect(ev.map((e) => [e.registration_id, e.cta])).toEqual([[r.id, 'book'], [null, 'local']]);
  });
});

describe('funnel and timeline', () => {
  it('report attended equals the funnel joined step, also for a 0 second session', async () => {
    const w = await newWebinar(keyA);
    const regs = [];
    for (const i of [0, 1, 2]) regs.push(await json(await call('POST', `/public/v1/webinars/${w.id}/registrations`, { key: pubA, origin: SITE, body: { name: `Q${i}`, email: `q${i}@x.example` } })));
    const t = NOW.getTime();
    const session = async (regId: string, sid: string, sec: number) => {
      const participant = { sid, identity: `viewer:${regId}` };
      expect((await signedWebhook(lk('participant_joined', w, { participant }, t))).status).toBe(200);
      expect((await signedWebhook(lk('participant_left', w, { participant }, t + sec * 1000))).status).toBe(200);
    };
    await session(regs[0].registration_id, 'PQ_1', 0); // joined and dropped within the second
    await session(regs[1].registration_id, 'PQ_2', 600);
    const f = await json(await call('GET', `/v1/webinars/${w.id}/funnel`, { key: keyA }));
    const r = await json(await call('GET', `/v1/webinars/${w.id}/report`, { key: keyA }));
    expect(f.steps.find((s: { step: string }) => s.step === 'joined').count).toBe(2);
    expect(r).toMatchObject({ registered: 3, attended: 2 });
  });


  it('counts each step with conversion and breakdowns; watched from webhooks; tenant isolated', async () => {
    const w = await newWebinar(keyA);
    for (const s of ['linkedin', 'linkedin', 'linkedin', 'mail']) await app.request(`/w/${w.slug}?utm_source=${s}`, { headers: { 'X-Forwarded-For': `10.5.0.${++ip % 250}` } });
    const regs = [];
    for (const [i, s] of ['linkedin', 'linkedin', 'mail'].entries()) {
      regs.push(await json(await call('POST', `/public/v1/webinars/${w.id}/registrations`, { key: pubA, origin: SITE, body: { name: `P${i}`, email: `p${i}@x.example`, utm: { source: s } } })));
    }
    // p0 watches 40 of 60 minutes (two sessions), p1 watches 10 minutes, p2 never joins
    const t = NOW.getTime();
    const session = async (regId: string, sid: string, from: number, min: number) => {
      const participant = { sid, identity: `viewer:${regId}` };
      expect((await signedWebhook(lk('participant_joined', w, { participant }, t + from * 60_000))).status).toBe(200);
      expect((await signedWebhook(lk('participant_left', w, { participant }, t + (from + min) * 60_000))).status).toBe(200);
    };
    await session(regs[0].registration_id, 'PA_1', 0, 20);
    await session(regs[0].registration_id, 'PA_2', 25, 20);
    await session(regs[1].registration_id, 'PA_3', 0, 10);
    await app.request(`/c/${w.id}/x`); // unknown CTA: not counted
    await sql`update webinars set page = ${sql.json({ ctas: [{ key: 'book', label: 'B', url: 'https://cal.example' }] })} where id = ${w.id}`;
    await app.request(`/c/${w.id}/book?r=${regs[0].token}`);
    await app.request(`/c/${w.id}/book?r=${regs[0].token}`); // twice: still one person

    const f = await json(await call('GET', `/v1/webinars/${w.id}/funnel`, { key: keyA }));
    expect(f.steps).toEqual([
      { step: 'page_view', count: 4, conversion_from_previous: null, conversion_from_views: null },
      { step: 'registered', count: 3, conversion_from_previous: 0.75, conversion_from_views: 0.75 },
      { step: 'joined', count: 2, conversion_from_previous: 0.667, conversion_from_views: 0.5 },
      { step: 'watched_50', count: 1, conversion_from_previous: 0.5, conversion_from_views: 0.25 },
      { step: 'cta_click', count: 1, conversion_from_previous: 1, conversion_from_views: 0.25 },
    ]);
    expect(f.by_utm_source[0]).toEqual({ utm_source: 'linkedin', page_view: 3, registered: 2, joined: 2, watched_50: 1, cta_click: 1 });
    expect(f.by_utm_source[1]).toEqual({ utm_source: 'mail', page_view: 1, registered: 1, joined: 0, watched_50: 0, cta_click: 0 });

    const tl = await json(await call('GET', `/v1/registrations/${regs[0].registration_id}/timeline`, { key: keyA }));
    expect(tl.seconds_watched).toBe(40 * 60);
    expect(tl.events.map((e: { type: string; data: { pct?: number } }) => e.type + (e.data.pct ? e.data.pct : '')))
      .toEqual(['registered', 'joined', 'left', 'watched25', 'joined', 'left', 'watched50', 'cta_click', 'cta_click']);

    // Tenant B sees nothing of tenant A
    expect((await call('GET', `/v1/webinars/${w.id}/funnel`, { key: keyB })).status).toBe(404);
    expect((await call('GET', `/v1/registrations/${regs[0].registration_id}/timeline`, { key: keyB })).status).toBe(404);
    const wb = await newWebinar(keyB);
    const fb = await json(await call('GET', `/v1/webinars/${wb.id}/funnel`, { key: keyB }));
    expect(fb.steps.map((s: { count: number }) => s.count)).toEqual([0, 0, 0, 0, 0]);
    expect(tenantA).toBe(w.tenant_id);
  });

  it('page views per address are capped, the page still renders', async () => {
    const w = await newWebinar();
    for (let i = 0; i < 35; i++) expect((await app.request(`/w/${w.slug}`, { headers: { 'X-Forwarded-For': '10.4.4.4' } })).status).toBe(200);
    expect((await sql`select count(*)::int as n from funnel_events where type = 'page_view'`)[0]!.n).toBe(30);
  });
});
