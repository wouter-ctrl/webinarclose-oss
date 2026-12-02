import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { createApp, type Config } from '../src/app.js';
import type { Sql } from '../src/db.js';
import { createTenant, hashKey, mintKey } from '../src/keys.js';
import { PROXY } from '../src/host.js';
import { HOST_COPY } from '../src/host-copy.js';
import { OAUTH_RETURN_COOKIE } from '../src/oauth.js';
import { startDb } from './helpers/pglite.js';

// Host app screens for the agentic features (WP6): studio notes and live chips, results call list with follow-up
// drafts (save, approve, send), account scopes, webhooks, connected apps and activity log, the proxy allowlist,
// CSP-safe markup in en and nl, and the OAuth return after a host login. No network: LiveKit rooms are stubbed.

const BASE = 'https://wc.example';
const cfg: Config = { livekitUrl: 'ws://127.0.0.1:1', livekitApiKey: 'devkey', livekitApiSecret: 'x'.repeat(32), publicUrl: BASE, trustProxy: true };
const clock = new Date('2026-12-01T10:00:00Z');

let db: Awaited<ReturnType<typeof startDb>>;
let sql: Sql;
let app: ReturnType<typeof createApp>;
let keyA: string, tenantA: string, keyB: string;

beforeAll(async () => {
  db = await startDb();
  sql = db.sql;
}, 60_000);
afterAll(async () => db.stop());
beforeEach(async () => {
  app = createApp(sql, cfg, { now: () => clock, rooms: { deleteRoom: async () => {} } });
  await sql`truncate tenants, events, oauth_clients cascade`;
  ({ apiKey: keyA, tenantId: tenantA } = await createTenant(sql, 'Tenant A', 'test'));
  ({ apiKey: keyB } = await createTenant(sql, 'Tenant B', 'test'));
});

// ---------- helpers (same browser model as host-app.test.ts) ----------

let ipSeq = 0;
function browser(lang?: 'nl') {
  const ip = `10.40.${Math.floor(++ipSeq / 250) % 250}.${ipSeq % 250}`;
  const jar = new Map<string, string>(lang ? [['wc_lang', lang]] : []);
  const store = (res: Response) => {
    for (const c of res.headers.getSetCookie()) {
      const [pair, ...attrs] = c.split(';');
      const [name, ...v] = pair!.split('=');
      if (attrs.some((a) => /^\s*max-age=0$/i.test(a))) jar.delete(name!.trim());
      else jar.set(name!.trim(), v.join('='));
    }
    return res;
  };
  const req = async (method: string, path: string, o: { form?: Record<string, string>; json?: unknown; headers?: Record<string, string> } = {}) => {
    const headers: Record<string, string> = { 'X-Forwarded-For': ip };
    if (jar.size) headers.Cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
    if (method === 'GET') headers.Accept = 'text/html,*/*;q=0.8';
    else headers.Origin = 'http://localhost';
    let body: string | undefined;
    if (o.form) { headers['Content-Type'] = 'application/x-www-form-urlencoded'; body = new URLSearchParams(o.form).toString(); }
    if (o.json !== undefined) { headers['Content-Type'] = 'application/json'; body = JSON.stringify(o.json); }
    return store(await app.request(path, { method, headers: { ...headers, ...o.headers }, body }));
  };
  const b = {
    jar,
    get: (path: string) => req('GET', path),
    csrf: async () => {
      let res = await b.get('/app');
      if (res.status === 302) res = await b.get('/app/login');
      return (await res.text()).match(/<meta name="csrf-token" content="([^"]+)">/)![1]!;
    },
    post: async (path: string, form: Record<string, string> = {}) => req('POST', path, { form: { _csrf: await b.csrf(), ...form } }),
    api: async (method: string, path: string, json?: unknown) => req(method, path, { json, headers: { 'X-CSRF-Token': await b.csrf() } }),
  };
  return b;
}
const login = async (key = keyA, lang?: 'nl') => {
  const b = browser(lang);
  const res = await b.post('/app/login/key', { api_key: key });
  expect(res.status).toBe(303);
  return b;
};
const v1 = (method: string, path: string, key: string, body?: unknown, headers: Record<string, string> = {}) =>
  app.request(path, { method, headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
const newWebinar = async (key = keyA, extra: Record<string, unknown> = {}) => {
  const res = await v1('POST', '/v1/webinars', key, { title: 'Close more deals', starts_at: '2026-12-10T15:00:00Z', duration_min: 60, max_viewers: 30, ...extra });
  expect(res.status).toBe(201);
  return (await res.json()) as { id: string };
};
const register = async (wid: string, email: string, name: string, key = keyA) => {
  const res = await v1('POST', `/v1/webinars/${wid}/registrations`, key, { email, name });
  expect(res.status).toBe(201);
  return ((await res.json()) as { id: string }).id;
};
const draftOf = async (rid: string) =>
  (await sql<{ status: string; subject: string; approved_by: string | null; skip_reason: string | null }[]>`
    select status, subject, approved_by, skip_reason from followup_drafts where registration_id = ${rid}`)[0];
/** Every <script> is external (src) or a non-executing JSON block; no inline handlers. */
const assertCspSafe = (html: string) => {
  for (const tag of html.match(/<script\b[^>]*>/g) ?? []) expect(tag).toMatch(/\ssrc="|type="application\/json"/);
  expect(html).not.toMatch(/\son[a-z]+\s*=\s*["']/i);
};

// ---------- proxy allowlist ----------

describe('API proxy allowlist (agentic routes)', () => {
  it('lists exactly the routes the app screens call', () => {
    expect(PROXY.map(([m, re]) => `${m} ${re.source}`)).toEqual([
      'GET ^\\/v1\\/webinars$', 'POST ^\\/v1\\/webinars$', 'GET ^\\/v1\\/webinars\\/[^/]+$', 'PATCH ^\\/v1\\/webinars\\/[^/]+$',
      'PATCH ^\\/v1\\/webinars\\/[^/]+\\/page$', 'POST ^\\/v1\\/webinars\\/[^/]+\\/end$', 'POST ^\\/v1\\/webinars\\/[^/]+\\/duplicate$',
      'PATCH ^\\/v1\\/webinars\\/[^/]+\\/emails$', 'POST ^\\/v1\\/webinars\\/[^/]+\\/emails\\/test$',
      'GET ^\\/v1\\/keys$', 'POST ^\\/v1\\/keys$', 'DELETE ^\\/v1\\/keys\\/[^/]+$',
      'GET ^\\/v1\\/embed$', 'PUT ^\\/v1\\/embed$', 'GET ^\\/v1\\/billing$',
      'GET ^\\/v1\\/webinars\\/[^/]+\\/live\\/events$',
      'PUT ^\\/v1\\/registrations\\/[^/]+\\/followup$', 'POST ^\\/v1\\/registrations\\/[^/]+\\/followup\\/approve$',
      'POST ^\\/v1\\/webinars\\/[^/]+\\/followups\\/send$',
      'POST ^\\/v1\\/webhooks$', 'DELETE ^\\/v1\\/webhooks\\/[^/]+$', 'DELETE ^\\/v1\\/oauth\\/connections\\/[^/]+$',
    ]);
  });

  it('refuses agentic routes the screens do not call (read through page routes, or API only)', async () => {
    const w = await newWebinar();
    const rid = await register(w.id, 'ann@x.example', 'Ann');
    const a = await login();
    for (const [m, p, body] of [
      ['GET', `/app/api/v1/webinars/${w.id}/call-list`], ['GET', `/app/api/v1/webinars/${w.id}/followups`], ['GET', `/app/api/v1/registrations/${rid}/context`],
      ['GET', '/app/api/v1/audit'], ['GET', '/app/api/v1/webhooks'], ['GET', '/app/api/v1/oauth/connections'], ['GET', `/app/api/v1/webinars/${w.id}/live/stream`],
      ['POST', `/app/api/v1/webinars/${w.id}/live/chat`, { text: 'hi' }], ['POST', `/app/api/v1/webinars/${w.id}/live/notices`, { text: 'hi' }],
      ['POST', `/app/api/v1/webinars/${w.id}/live/offer`, { cta_key: 'x' }], ['PATCH', '/app/api/v1/tenant', { assistant_name: 'X' }],
    ] as [string, string, unknown?][]) {
      const res = m === 'GET' ? await a.get(p) : await a.api(m, p, body);
      expect(res.status, `${m} ${p}`).toBe(404);
    }
  });

  it('passes the notes history query through for the session tenant only', async () => {
    const w = await newWebinar();
    await sql`insert into live_events (tenant_id, webinar_id, type, actor, data) values (${tenantA}, ${w.id}, 'host.notice', 'api', ${sql.json({ text: 'Ann asked about pricing', level: 'warning', from: 'Assistant' })})`;
    const a = await login();
    const res = await a.get(`/app/api/v1/webinars/${w.id}/live/events?types=host.notice&limit=200&after=0`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { events: { type: string; data: { text: string } }[] };
    expect(body.events.map((e) => [e.type, e.data.text])).toEqual([['host.notice', 'Ann asked about pricing']]);
    expect((await (await login(keyB)).get(`/app/api/v1/webinars/${w.id}/live/events?types=host.notice`)).status).toBe(404);
  });
});

// ---------- studio ----------

describe('studio: notes, live chips, assistant label', () => {
  it('has the notes region, the offer and poll chips and the assistant badge label, en and nl, CSP-safe', async () => {
    const w = await newWebinar();
    for (const lang of ['en', 'nl'] as const) {
      const res = await (await login(keyA, lang === 'nl' ? 'nl' : undefined)).get(`/app/webinars/${w.id}/studio`);
      const html = await res.text();
      const t = HOST_COPY[lang];
      expect(html).toMatch(/<section class="notices" id="notices"[^>]*>/);
      expect(html).toMatch(/<ol class="notices__list" aria-live="polite"/);
      expect(html).toContain(t.notices_title);
      expect(html).toContain(`data-chip="offer"`);
      expect(html).toContain(`data-chip="poll"`);
      expect(html).toContain(`data-ai="${t.chat_ai}"`);
      expect(html).toContain('<script src="/assets/studio.js" defer></script>');
      expect(res.headers.get('Content-Security-Policy')).toContain("script-src");
      assertCspSafe(html);
      expect(html).not.toMatch(/\sstyle="/);
    }
  });

  it('studio.js reads notes through the proxy and live state with the host token; chat.js gets the onNotice hook', () => {
    const js = readFileSync('public/assets/studio.js', 'utf8');
    expect(js).toContain('/live/events?types=host.notice');
    expect(js).toContain("fetch('/live/state'");
    expect(js).toContain('onNotice: addNotice');
    expect(js).not.toMatch(/innerHTML/);
  });
});

// ---------- results: call list ----------

describe('results: call list and follow-ups', () => {
  it('renders the scored list with tier, score, reasons, next step and draft forms, en and nl', async () => {
    const w = await newWebinar();
    const rid = await register(w.id, 'ann@x.example', 'Ann Example');
    for (const lang of ['en', 'nl'] as const) {
      const t = HOST_COPY[lang];
      const res = await (await login(keyA, lang === 'nl' ? 'nl' : undefined)).get(`/app/webinars/${w.id}/results`);
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain(`<h2>${t.cl_title}</h2>`);
      expect(html).toContain(`<span class="tier tier--cold">${t.tier_cold}</span>`);
      expect(html).toContain(t.next_reengage_no_show);
      expect(html).toContain(lang === 'nl' ? 'niet' : 'did not attend'); // reason text in the page language (src/calllist.ts)
      expect(html).toContain(`action="/app/webinars/${w.id}/followups/${rid}"`);
      expect(html).toContain(`data-api="POST /app/api/v1/webinars/${w.id}/followups/send"`);
      expect(html).toContain(t.fu_none);
      expect(html).toContain(t.fu_send_none);
      expect(html, 'no draft yet: the editor is open').toContain('<details class="fu" open>');
      expect(html).toContain(`<span class="fu-cue" aria-hidden="true">${t.fu_open}</span>`);
      expect(html, 'visible score caption').toContain(`<span class="cl-lead__cap">${t.cl_score}</span>`);
      expect(html, 'call-list rows do not reuse the bold .lead style').not.toContain('class="lead"');
      assertCspSafe(html);
    }
  });

  it('filters by tier with a plain link', async () => {
    const w = await newWebinar();
    await register(w.id, 'ann@x.example', 'Ann');
    const a = await login();
    const hot = await (await a.get(`/app/webinars/${w.id}/results?tier=hot`)).text();
    expect(hot).toContain(HOST_COPY.en.cl_empty_tier);
    expect(hot).not.toContain('ann@x.example');
    expect(await (await a.get(`/app/webinars/${w.id}/results?tier=cold`)).text()).toContain('ann@x.example');
  });

  it('shows why there are no follow-ups when the webinar sends no emails, and no draft forms', async () => {
    const w = await newWebinar(keyA, { emails_enabled: false });
    await register(w.id, 'ann@x.example', 'Ann');
    const html = await (await (await login()).get(`/app/webinars/${w.id}/results`)).text();
    expect(html).toContain(HOST_COPY.en.fu_emails_off.replace(/"/g, '&quot;'));
    expect(html).toContain('ann@x.example');
    expect(html).not.toContain('class="fu-form"');
    expect(html).not.toContain('/followups/send');
  });

  it('without JS: saves, approves (as the host session) and sends through /app form posts', async () => {
    const w = await newWebinar();
    await sql`update webinars set status = 'ended', ended_at = now() where id = ${w.id}`; // follow-ups are sent after the end
    const rid = await register(w.id, 'ann@x.example', 'Ann');
    const a = await login();
    let res = await a.post(`/app/webinars/${w.id}/followups/${rid}`, { subject: 'Thanks for joining', body: 'Hi Ann,\n\nHere is the deck.', action: 'save' });
    expect(res.status).toBe(303);
    expect(res.headers.get('Location')).toBe(`/app/webinars/${w.id}/results?fu=saved&r=${rid}#lead-${rid}`);
    expect(await draftOf(rid)).toMatchObject({ status: 'draft', subject: 'Thanks for joining' });
    expect(await (await a.get(res.headers.get('Location')!)).text()).toContain(HOST_COPY.en.fu_saved_msg);

    res = await a.post(`/app/webinars/${w.id}/followups/${rid}`, { subject: 'Thanks for joining', body: 'Hi Ann,\n\nHere is the deck.', action: 'approve' });
    expect(res.headers.get('Location')).toContain('fu=approved');
    expect(await draftOf(rid)).toMatchObject({ status: 'approved', approved_by: 'session' });
    const page = await (await a.get(`/app/webinars/${w.id}/results`)).text();
    expect(page).toContain(HOST_COPY.en.fu_send_ready.replace('{n}', '1'));
    expect(page).toContain(`fu-st--approved" data-fu-st>${HOST_COPY.en.fu_approved}`);
    expect(page, 'approved drafts stay folded').toContain('<details class="fu">');

    res = await a.post(`/app/webinars/${w.id}/followups/send`);
    expect(res.status).toBe(303);
    expect(res.headers.get('Location')).toBe(`/app/webinars/${w.id}/results?sent=1&skipped=0#call-list`);
    expect(await draftOf(rid)).toMatchObject({ status: 'queued' });
    expect(await sql`select 1 from mail_outbox where registration_id = ${rid} and kind = 'followup'`).toHaveLength(1);
    const after = await (await a.get(res.headers.get('Location')!)).text();
    expect(after).toContain(HOST_COPY.en.fu_sent_result.replace('{queued}', '1').replace('{skipped}', '0'));
    expect(after).toContain(HOST_COPY.en.fu_locked);
    expect(after).toContain(`<span class="fu-cue" aria-hidden="true">${HOST_COPY.en.fu_view}</span>`);
    expect(after).not.toContain(`action="/app/webinars/${w.id}/followups/${rid}"`);
  });

  it('shows the skip reason and an invalid draft message', async () => {
    const w = await newWebinar();
    await sql`update webinars set status = 'ended', ended_at = now() where id = ${w.id}`; // follow-ups are sent after the end
    const rid = await register(w.id, 'ann@x.example', 'Ann');
    const a = await login();
    const bad = await a.post(`/app/webinars/${w.id}/followups/${rid}`, { subject: '', body: '', action: 'save' });
    expect(bad.headers.get('Location')).toContain('fu=invalid_request');
    expect(await (await a.get(bad.headers.get('Location')!)).text()).toContain(HOST_COPY.en.fu_invalid);
    await a.post(`/app/webinars/${w.id}/followups/${rid}`, { subject: 'Hi', body: 'Body', action: 'approve' });
    await sql`update registrations set unsubscribed_at = now() where id = ${rid}`;
    expect((await a.post(`/app/webinars/${w.id}/followups/send`)).headers.get('Location')).toContain('sent=0&skipped=1');
    expect(await draftOf(rid)).toMatchObject({ status: 'skipped', skip_reason: 'unsubscribed' });
    const html = await (await a.get(`/app/webinars/${w.id}/results`)).text();
    expect(html).toContain(HOST_COPY.en.fu_skipped);
    expect(html).toContain(HOST_COPY.en.skip_unsubscribed);
  });

  it('with JS: the proxy saves, approves and sends (the calls app.js makes), for the own tenant only', async () => {
    const w = await newWebinar();
    await sql`update webinars set status = 'ended', ended_at = now() where id = ${w.id}`; // follow-ups are sent after the end
    const rid = await register(w.id, 'ann@x.example', 'Ann');
    const a = await login();
    const put = await a.api('PUT', `/app/api/v1/registrations/${rid}/followup`, { subject: 'Hi Ann', body: 'Thanks' });
    expect(put.status).toBe(201);
    const { updated_at } = (await put.json()) as { updated_at: string };
    const ok = await a.api('POST', `/app/api/v1/registrations/${rid}/followup/approve`, { expected_updated_at: updated_at });
    expect(ok.status).toBe(200);
    expect(await draftOf(rid)).toMatchObject({ status: 'approved', approved_by: 'session' });
    const send = await a.api('POST', `/app/api/v1/webinars/${w.id}/followups/send`);
    expect(send.status).toBe(200);
    expect(await send.json()).toMatchObject({ queued: 1, skipped: 0 });
    const b = await login(keyB);
    expect((await b.api('PUT', `/app/api/v1/registrations/${rid}/followup`, { subject: 'x', body: 'y' })).status).toBe(404);
    expect((await b.api('POST', `/app/webinars/${w.id}/followups/${rid}`)).status).toBe(404);
  });

  it('app.js calls the follow-up routes through the proxy', () => {
    const js = readFileSync('public/assets/app.js', 'utf8');
    expect(js).toContain('/app/api/v1/registrations/${rid}/followup`');
    expect(js).toContain('/app/api/v1/registrations/${rid}/followup/approve`');
    expect(js).toContain('expected_updated_at');
  });
});

// ---------- account ----------

describe('account: scopes, webhooks, connected apps, activity log', () => {
  it('shows a scope column and a scope select, en and nl; a read key made in the app is read', async () => {
    for (const lang of ['en', 'nl'] as const) {
      const t = HOST_COPY[lang];
      const html = await (await (await login(keyA, lang === 'nl' ? 'nl' : undefined)).get('/app/account')).text();
      expect(html).toContain(`<th scope="col">${t.key_scope}</th>`);
      expect(html).toContain(`<span class="scope scope--admin">${t.scope_admin}</span>`);
      expect(html, 'least privilege: a new key defaults to read').toMatch(/<select id="key-scope" name="scope"[^>]*>(<option value="\w+">[^<]*<\/option>)*<option value="read" selected>/);
      expect(html).not.toContain('<option value="admin" selected>');
      expect(html, 'key table stacks as cards on phones').toContain(`<td data-label="${t.key_created}"><time datetime=`);
      for (const k of ['apps_title', 'hooks_title', 'audit_title'] as const) expect(html).toContain(t[k]);
      assertCspSafe(html);
      expect(html).not.toMatch(/\sstyle="/);
    }
    const a = await login();
    const res = await a.api('POST', '/app/api/v1/keys', { label: 'Reporting', scope: 'read' });
    expect(res.status).toBe(201);
    expect(await (await a.get('/app/account')).text()).toContain(`<span class="scope scope--read">${HOST_COPY.en.scope_read}</span>`);
  });

  it('creates a webhook with events (secret once), lists deliveries, deletes it', async () => {
    const a = await login();
    const res = await a.api('POST', '/app/api/v1/webhooks', { url: 'https://hooks.example.com/wc', events: ['registration.created', 'cta.clicked'] });
    expect(res.status).toBe(201);
    const hook = (await res.json()) as { id: string; secret: string };
    expect(hook.secret).toMatch(/^whsec_/);
    let html = await (await a.get('/app/account')).text();
    expect(html).toContain('https://hooks.example.com/wc');
    expect(html).not.toContain(hook.secret);
    expect(html).toContain(HOST_COPY.en['ev_cta.clicked']);
    expect(html).toContain(HOST_COPY.en.hook_no_deliveries);
    expect(html).toContain(`data-api="DELETE /app/api/v1/webhooks/${hook.id}"`);
    expect(html).toMatch(/<input type="checkbox" name="events" value="followup.sent" data-type="list">/);

    const w = await newWebinar();
    await register(w.id, 'ann@x.example', 'Ann'); // registration.created: one pending delivery
    html = await (await a.get('/app/account')).text();
    expect(html).toContain(`<span class="del del--pending">${HOST_COPY.en.del_pending}</span>`);

    expect((await a.api('DELETE', `/app/api/v1/webhooks/${hook.id}`)).status).toBe(200);
    expect(await sql`select 1 from webhooks`).toHaveLength(0);
  });

  it('lists connected apps and revokes one through the proxy', async () => {
    const [cl] = await sql<{ id: string }[]>`insert into oauth_clients (client_id, name, redirect_uris) values ('wcc_test1', 'Claude Desktop', ${['https://client.example/cb']}) returning id`;
    const key = mintKey('test');
    const [k] = await sql<{ id: string }[]>`insert into api_keys (tenant_id, mode, scope, key_hash, key_hint, oauth_client_id, expires_at)
      values (${tenantA}, 'test', 'write', ${hashKey(key)}, ${key.slice(-4)}, ${cl!.id}, now() + interval '1 hour') returning id`;
    await sql`insert into oauth_refresh_tokens (token_hash, family, client_id, tenant_id, api_key_id, scope, mode, expires_at)
      values ('h1', gen_random_uuid(), ${cl!.id}, ${tenantA}, ${k!.id}, 'write', 'test', now() + interval '30 days')`;
    const a = await login();
    const html = await (await a.get('/app/account')).text();
    expect(html).toContain('Claude Desktop');
    expect(html).toContain('data-api="DELETE /app/api/v1/oauth/connections/wcc_test1"');
    expect(html, 'every app row uses the same grid').toContain('<li class="row app-row">');
    expect((await a.api('DELETE', '/app/api/v1/oauth/connections/wcc_test1')).status).toBe(200);
    expect((await v1('GET', '/v1/webinars', key)).status).toBe(401);
    expect(await (await a.get('/app/account')).text()).toContain(HOST_COPY.en.apps_empty);
  });

  it('shows the activity log with key, tool, route, status and dry run, and filters by tool and key', async () => {
    await v1('POST', '/v1/webinars?dry_run=true', keyA, { title: 'Dry', starts_at: '2026-12-10T15:00:00Z', duration_min: 60, max_viewers: 30 }, { 'X-Webinarclose-Tool': 'create_webinar' });
    const a = await login();
    await a.api('POST', '/app/api/v1/keys', { label: 'Second' });
    let html = await (await a.get('/app/account')).text();
    const audit = html.slice(html.indexOf('id="audit"'));
    expect(audit).toContain('<code>create_webinar</code>');
    expect(audit).toContain('<code title="POST /v1/webinars">POST /v1/webinars</code>');
    expect(audit).toContain(`<td data-label="${HOST_COPY.en.col_dry}">${HOST_COPY.en.yes}</td>`);
    expect(audit).toContain(HOST_COPY.en.who_session);
    expect(audit).toContain('<code title="POST /v1/keys">POST /v1/keys</code>');

    html = await (await a.get('/app/account?audit_tool=create_webinar')).text();
    let only = html.slice(html.indexOf('id="audit"'));
    expect(only).toContain('<code title="POST /v1/webinars">POST /v1/webinars</code>');
    expect(only).not.toContain('<code title="POST /v1/keys">POST /v1/keys</code>');
    expect(only).toContain(HOST_COPY.en.audit_clear);

    const [k] = await sql<{ id: string }[]>`select id from api_keys where tenant_id = ${tenantA} and label is null`;
    html = await (await a.get(`/app/account?audit_key=${k!.id}`)).text();
    only = html.slice(html.indexOf('id="audit"'));
    expect(only).toContain('<code title="POST /v1/webinars">POST /v1/webinars</code>');
    expect(only).not.toContain('<code title="POST /v1/keys">POST /v1/keys</code>');

    html = await (await a.get('/app/account?audit_tool=nope_tool_never')).text();
    expect(html).toContain(HOST_COPY.en.audit_no_match);
    expect((await a.get('/app/account?audit_tool=%3Cscript%3E&audit_key=x')).status).toBe(200); // malformed filters ignored
  });

  it('shows 10 activity rows with a Show more link that keeps the filters, compact dates with the full date in title', async () => {
    for (let i = 0; i < 12; i++) await v1('POST', '/v1/webinars?dry_run=true', keyA, { title: `Dry ${i}`, starts_at: '2026-12-10T15:00:00Z', duration_min: 60, max_viewers: 30 }, { 'X-Webinarclose-Tool': 'create_webinar' });
    const a = await login();
    const rowsOf = (h: string) => (h.slice(h.indexOf('id="audit"')).match(/<td data-label="[^"]*" class="audit__route">/g) ?? []).length;
    let html = await (await a.get('/app/account?audit_tool=create_webinar')).text();
    expect(rowsOf(html)).toBe(10);
    expect(html).toContain('href="/app/account?audit_tool=create_webinar&amp;audit_all=1#audit"');
    expect(html).toContain(HOST_COPY.en.audit_more.replace('{n}', '2'));
    expect(html).toMatch(/<time datetime="[^"]+" title="\w{3}, \d{2} \w{3} \d{4} \d{2}:\d{2}:\d{2} GMT">\d{1,2} [A-Z][a-z]{2} \d{2}:\d{2}<\/time>/);
    html = await (await a.get('/app/account?audit_tool=create_webinar&audit_all=1')).text();
    expect(rowsOf(html)).toBe(12);
    expect(html).not.toContain('audit_all=1#audit');
  });
});

// ---------- login: OAuth return and admin-only key login ----------

describe('host login', () => {
  const NEXT = '/oauth/authorize?client_id=wcc_x&response_type=code&code_challenge=abc&state=s1';

  it('returns to the saved OAuth authorize request after a key login, once', async () => {
    const b = browser();
    b.jar.set(OAUTH_RETURN_COOKIE, encodeURIComponent(NEXT));
    const res = await b.post('/app/login/key', { api_key: keyA });
    expect(res.status).toBe(303);
    expect(res.headers.get('Location')).toBe(NEXT);
    expect(b.jar.has(OAUTH_RETURN_COOKIE)).toBe(false);
  });

  it('returns to the saved OAuth authorize request after a magic link confirm', async () => {
    const { createLoginToken } = await import('../src/session.js');
    const token = await createLoginToken(sql, tenantA, clock);
    const b = browser();
    b.jar.set(OAUTH_RETURN_COOKIE, encodeURIComponent(NEXT));
    const res = await b.post(`/app/auth/${token}`);
    expect(res.status).toBe(303);
    expect(res.headers.get('Location')).toBe(NEXT);
  });

  it('ignores a return cookie that is not an authorize path', async () => {
    const b = browser();
    b.jar.set(OAUTH_RETURN_COOKIE, encodeURIComponent('https://evil.example/'));
    expect((await b.post('/app/login/key', { api_key: keyA })).headers.get('Location')).toBe('/app');
  });

  it('refuses a read or write key and an OAuth token as a dashboard login (a host session is admin)', async () => {
    for (const scope of ['read', 'write'] as const) {
      const res = await v1('POST', '/v1/keys', keyA, { scope });
      const { api_key } = (await res.json()) as { api_key: string };
      const r = await browser().post('/app/login/key', { api_key });
      expect(r.status).toBe(403);
      expect(await r.text()).toContain(HOST_COPY.en.login_key_scope);
    }
    const [cl] = await sql<{ id: string }[]>`insert into oauth_clients (client_id, name, redirect_uris) values ('wcc_t2', 'App', ${['https://c.example/cb']}) returning id`;
    const key = mintKey('test');
    await sql`insert into api_keys (tenant_id, mode, scope, key_hash, key_hint, oauth_client_id, expires_at)
      values (${tenantA}, 'test', 'admin', ${hashKey(key)}, ${key.slice(-4)}, ${cl!.id}, now() + interval '1 hour')`;
    expect((await browser().post('/app/login/key', { api_key: key })).status).toBe(403);
  });
});

describe('copy', () => {
  it('has the agentic strings in en and nl without dashes', () => {
    const keys = Object.keys(HOST_COPY.en).filter((k) => /^(cl_|fu_|tier_|next_|skip_|hook|apps?_|audit_|notice|live_|scope_|ev_)/.test(k));
    expect(keys.length).toBeGreaterThan(60);
    for (const k of keys) {
      expect((HOST_COPY.nl as Record<string, string>)[k], k).toBeTruthy();
      expect((HOST_COPY.en as Record<string, string>)[k]).not.toMatch(/[\u2013\u2014]/);
      expect((HOST_COPY.nl as Record<string, string>)[k]).not.toMatch(/[\u2013\u2014]/);
    }
  });
});
