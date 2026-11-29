import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { connect, migrate } from '../src/db.js';
import { createTenant } from '../src/keys.js';
import { tick, type MailMessage } from '../src/mail.js';
import { badgeOn, canHideBadge } from '../src/plans.js';

// Tests truncate tables: refuse anything but the local dev database.
const dbUrl = new URL(process.env.WC_DATABASE_URL ?? 'postgres://unset');
if (!['127.0.0.1', 'localhost'].includes(dbUrl.hostname)) throw new Error(`refusing to test against ${dbUrl.hostname}`);

const BASE = 'https://wc.example';
const sql = connect();
const NOW = new Date('2026-12-01T12:00:00Z');
const app = createApp(sql, { ...loadConfig(), publicUrl: BASE, trustProxy: true }, { now: () => NOW });
let key: string, tenantId: string, ip = 0;

const call = (method: string, path: string, body?: unknown) =>
  app.request(path, {
    method, body: body === undefined ? undefined : JSON.stringify(body),
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', 'X-Forwarded-For': `10.8.0.${++ip % 250}` },
  });
const plan = (p: string | null, hide = false) => sql`update tenants set plan = ${p}, hide_badge = ${hide}`;
const link = (medium: string) => `https://site.example/?ref=${tenantId}&amp;utm_source=badge&amp;utm_medium=${medium}`;
const setup = async (language?: string) => {
  const w = (await (await call('POST', '/v1/webinars', {
    title: 'Close more deals', starts_at: '2026-12-03T15:00:00Z', duration_min: 60, max_viewers: 20, page: language ? { language } : {},
  })).json()) as { id: string; slug: string };
  const reg = (await (await call('POST', `/v1/webinars/${w.id}/registrations`, { email: 'bo@x.example', name: 'Bo' })).json()) as { join_token: string };
  return { w, reg };
};
const pages = async (language?: string) => {
  const { w, reg } = await setup(language);
  const get = async (path: string) => (await app.request(path, { headers: { 'X-Forwarded-For': `10.8.1.${++ip % 250}` } })).text();
  return { page: await get(`/w/${w.slug}`), join: await get(`/w/${w.slug}/join?r=${reg.join_token}`), embed: await get(`/embed/${w.id}?r=${reg.join_token}`) };
};
const mails = async () => {
  const sent: MailMessage[] = [];
  await tick(sql, { send: async (m) => { sent.push(m); return { id: 're_1' }; }, from: 'Webinarclose <noreply@example.com>', publicUrl: BASE, now: () => NOW });
  return sent;
};

beforeAll(async () => { await migrate(sql); });
beforeEach(async () => {
  await sql`truncate tenants cascade`;
  ({ apiKey: key, tenantId } = await createTenant(sql, 'Acme', 'test'));
});
afterAll(async () => { await sql.end(); });

describe('badge policy', () => {
  it('is on unless a pro, business or scale tenant hides it', () => {
    expect(badgeOn({})).toBe(true);
    expect(badgeOn({ plan: 'starter', hide_badge: true })).toBe(true);
    expect(badgeOn({ plan: 'pro', hide_badge: false })).toBe(true);
    expect(badgeOn({ plan: 'pro', hide_badge: true })).toBe(false);
    expect(badgeOn({ plan: 'business', hide_badge: true })).toBe(false);
    expect(badgeOn({ plan: 'scale', hide_badge: true })).toBe(false);
    expect(canHideBadge(null)).toBe(false);
  });
  it('canHideBadge is true for pro, business and scale, false for starter and no plan', () => {
    expect((['pro', 'business', 'scale'] as const).map(canHideBadge)).toEqual([true, true, true]);
    expect([canHideBadge('starter'), canHideBadge(null), canHideBadge(undefined)]).toEqual([false, false, false]);
  });
});

describe('badge on pages and mail', () => {
  it('shows on registration, join and player pages and in every mail (html and text), en', async () => {
    await plan('starter');
    const p = await pages();
    expect(p.page).toContain(`<a href="${link('page')}" rel="noopener">Hosted with Webinarclose</a>`);
    expect(p.join).toContain(`<a href="${link('player')}" rel="noopener">Hosted with Webinarclose</a>`);
    expect(p.embed).toContain(`href="${link('player')}"`);
    const sent = await mails();
    expect(sent.length).toBeGreaterThan(0);
    for (const m of sent) {
      expect(m.html).toContain(`<a href="${link('mail')}"`);
      expect(m.html).toContain('Hosted with Webinarclose');
      expect(m.text).toContain(`Hosted with Webinarclose: https://site.example/?ref=${tenantId}&utm_source=badge&utm_medium=mail`);
    }
  });

  it('is shown for a tenant without a plan', async () => {
    await plan(null);
    expect((await pages()).page).toContain('Hosted with Webinarclose');
  });

  it('uses Dutch copy when the page language is nl', async () => {
    const p = await pages('nl');
    expect(p.page).toContain('Gehost met Webinarclose');
    expect(p.join).toContain('Gehost met Webinarclose');
    for (const m of await mails()) {
      expect(m.html).toContain('Gehost met Webinarclose');
      expect(m.text).toContain('Gehost met Webinarclose: ');
    }
  });

  it('is hidden everywhere for pro with hide_badge, and stays for pro without it', async () => {
    await plan('pro', false);
    expect((await pages()).page).toContain('Hosted with Webinarclose');
    await plan('pro', true);
    const p = await pages();
    for (const h of [p.page, p.join, p.embed]) expect(h).not.toContain('site.example');
    for (const m of await mails()) {
      expect(m.html).not.toContain('Hosted with Webinarclose');
      expect(m.text).not.toContain('Hosted with Webinarclose');
    }
  });
});

describe('PATCH /v1/tenant', () => {
  it('starter cannot hide the badge', async () => {
    await plan('starter');
    const res = await call('PATCH', '/v1/tenant', { hide_badge: true });
    expect(res.status).toBe(403);
    expect((await res.json()).error.code).toBe('plan_required');
    expect((await call('PATCH', '/v1/tenant', { hide_badge: true })).status).toBe(403); // no plan at all
    const [t] = await sql`select hide_badge from tenants`;
    expect(t!.hide_badge).toBe(false);
  });

  it('pro can hide and show it again', async () => {
    await plan('pro');
    const hidden = await call('PATCH', '/v1/tenant', { hide_badge: true });
    expect(hidden.status).toBe(200);
    expect(await hidden.json()).toEqual({ hide_badge: true, badge: false });
    expect(await (await call('PATCH', '/v1/tenant', { hide_badge: false })).json()).toEqual({ hide_badge: false, badge: true });
  });

  it('scale can hide the badge', async () => {
    await plan('scale');
    const hidden = await call('PATCH', '/v1/tenant', { hide_badge: true });
    expect(hidden.status).toBe(200);
    expect(await hidden.json()).toEqual({ hide_badge: true, badge: false });
  });

  it('rejects unknown fields and wrong types', async () => {
    await plan('business');
    expect((await call('PATCH', '/v1/tenant', { hide_badge: true, plan: 'business' })).status).toBe(400);
    expect((await call('PATCH', '/v1/tenant', { hide_badge: 'yes' })).status).toBe(400);
    expect((await call('PATCH', '/v1/tenant', {})).status).toBe(400);
  });
});
