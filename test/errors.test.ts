import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { createApp } from '../src/app.js';
import { createTenant } from '../src/keys.js';
import { Hono } from 'hono';
import { LOGO_MONO_PATH, LOGO_PATH, errorPage } from '../src/errors.js';
import { startDb } from './helpers/pglite.js';

let db: Awaited<ReturnType<typeof startDb>>;
let app: ReturnType<typeof createApp>;
let key: string;
const HTML = { Accept: 'text/html,application/xhtml+xml,*/*;q=0.8' };
const UNKNOWN = '00000000-0000-4000-8000-000000000000';

const get = (path: string, headers: Record<string, string> = {}) => app.request(path, { headers });
const newWebinar = async (page: Record<string, unknown>) => {
  const r = await app.request('/v1/webinars', {
    method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: 'Close more deals', starts_at: '2026-12-01T15:00:00Z', duration_min: 60, max_viewers: 80, page }),
  });
  expect(r.status).toBe(201);
  return (await r.json()) as { id: string };
};

beforeAll(async () => {
  db = await startDb();
  app = createApp(db.sql, { livekitUrl: 'ws://127.0.0.1:1', livekitApiKey: 'devkey', livekitApiSecret: 'x'.repeat(32) });
}, 120_000); // PGlite boot + migrations can be slow on a busy machine
afterAll(async () => db?.stop());
beforeEach(async () => {
  await db.sql`truncate tenants cascade`;
  ({ apiKey: key } = await createTenant(db.sql, 'A', 'test'));
});

const ROUTES = (): [string, string][] => [
  ['/w/does-not-exist', 'This webinar page does not exist'],
  ['/w/does-not-exist/join', 'This webinar page does not exist'],
  [`/embed/${UNKNOWN}`, 'This webinar page does not exist'],
  ['/embed/not-a-uuid', 'This webinar page does not exist'],
  ['/c/x/y', 'This link does not work anymore'],
  [`/u/${UNKNOWN}`, 'This unsubscribe link is not valid'],
  ['/nothing/here', 'Page not found'],
];

describe('error pages for browsers', () => {
  it.each(ROUTES())('%s: branded HTML 404 with CSP, lang, noindex, no scripts', async (path, title) => {
    const r = await get(path, HTML);
    expect(r.status).toBe(404);
    expect(r.headers.get('content-type')).toMatch(/text\/html/);
    expect(r.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(r.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    expect(r.headers.get('referrer-policy')).toBe('no-referrer');
    expect(r.headers.get('cache-control')).toBe('no-store');
    const body = await r.text();
    expect(body).toContain('<html lang="en">');
    expect(body).toContain(`<h1>${title}</h1>`);
    expect(body).toContain('<meta name="robots" content="noindex">');
    expect(body).toContain('href="https://site.example"');
    expect(body.slice(body.indexOf('<footer>')), 'footer does not repeat the site button').not.toContain('site.example');
    expect(body).toContain(LOGO_PATH);
    expect(body).not.toContain('class="btn btn-primary"');
    expect(body).not.toMatch(/<script/i);
    expect(body).not.toContain('\u2014');
    expect(body).not.toMatch(/fonts\.googleapis|fonts\.gstatic/);
  });

  it('POST to an unknown /w slug is a branded 404 too', async () => {
    const r = await app.request('/w/does-not-exist', { method: 'POST', headers: { ...HTML, 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'name=a' });
    expect(r.status).toBe(404);
    expect(await r.text()).toContain('This webinar page does not exist');
  });

  it('Dutch by Accept-Language and by ?lang=nl, q-values respected', async () => {
    const a = await (await get('/w/nope', { ...HTML, 'Accept-Language': 'nl-NL,nl;q=0.9,en;q=0.5' })).text();
    expect(a).toContain('<html lang="nl">');
    expect(a).toContain('Deze webinarpagina bestaat niet');
    const b = await (await get('/nothing?lang=nl', HTML)).text();
    expect(b).toContain('<html lang="nl">');
    expect(b).toContain('Pagina niet gevonden');
    const c = await (await get('/nothing', { ...HTML, 'Accept-Language': 'de;q=1,en;q=0.8,nl;q=0.9' })).text();
    expect(c).toContain('<html lang="nl">');
    const d = await (await get('/nothing', { ...HTML, 'Accept-Language': 'fr' })).text();
    expect(d).toContain('<html lang="en">');
  });

  it('invalid unsubscribe link in Dutch', async () => {
    const r = await get(`/u/${UNKNOWN}`, { ...HTML, 'Accept-Language': 'nl' });
    expect(r.status).toBe(404);
    const body = await r.text();
    expect(body).toContain('<html lang="nl">');
    expect(body).toContain('Deze afmeldlink is niet geldig');
    expect(body).toContain('Naar de website');
    expect((await app.request(`/u/${UNKNOWN}?lang=nl`, { method: 'POST', headers: HTML })).status).toBe(404);
  });

  it('/c with an unknown key uses the webinar language, not the browser', async () => {
    const w = await newWebinar({ language: 'nl', ctas: [{ key: 'book', label: 'Boek', url: 'https://cal.example/x' }] });
    const r = await get(`/c/${w.id}/nope`, { ...HTML, 'Accept-Language': 'en' });
    expect(r.status).toBe(404);
    const body = await r.text();
    expect(body).toContain('<html lang="nl">');
    expect(body).toContain('Deze link werkt niet meer');
    expect((await get(`/c/${w.id}/book`, HTML)).status).toBe(302);
  });

  it('the one-colour logo for pages with a butter button is served', async () => {
    expect(existsSync(`./public${LOGO_MONO_PATH}`)).toBe(true);
    const r = await get(LOGO_MONO_PATH);
    expect(r.status).toBe(200);
    expect(await r.text()).not.toContain('#FFD35C');
  });

  it('the logo the pages link to is served', async () => {
    expect(existsSync(`./public${LOGO_PATH}`)).toBe(true);
    const r = await get(LOGO_PATH);
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toMatch(/svg/);
  });
});

describe('error responses for API clients', () => {
  it.each([...ROUTES().map(([p]) => p), '/legal/nope'])('%s: JSON 404 { error: { code: not_found } } without Accept text/html', async (path) => {
    for (const headers of [{} as Record<string, string>, { Accept: 'application/json' }, { Accept: '*/*' }]) {
      const r = await get(path, headers);
      expect(r.status).toBe(404);
      expect(r.headers.get('content-type')).toMatch(/application\/json/);
      expect(((await r.json()) as { error: { code: string } }).error.code).toBe('not_found');
    }
  });

  it('existing statuses stay the same (embed, mail, funnel tests)', async () => {
    expect((await get('/w/does-not-exist')).status).toBe(404);
    expect((await get(`/u/${UNKNOWN}`)).status).toBe(404);
    expect((await get('/c/not-a-uuid/book')).status).toBe(404);
    expect((await get('/v1/webinars')).status).toBe(401);
    expect((await get('/health')).status).toBe(200);
  });
});

describe('API root', () => {
  it('JSON for API clients', async () => {
    const r = await get('/');
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ name: 'Webinarclose API', docs: '/openapi.yaml', website: 'https://site.example' });
  });

  it('small branded page for browsers, en and nl', async () => {
    const r = await get('/', HTML);
    expect(r.status).toBe(200);
    expect(r.headers.get('content-security-policy')).toContain("default-src 'none'");
    const body = await r.text();
    expect(body).toContain('<html lang="en">');
    expect(body).toContain('href="/openapi.yaml"');
    expect(body).toContain('href="https://site.example"');
    expect(body.slice(body.indexOf('<footer>')), 'footer does not repeat the button').not.toContain('site.example');
    expect(body).toContain('class="btn btn-primary"');
    expect(body, 'butter button: lockup goes one colour').toContain(LOGO_MONO_PATH);
    expect(body).not.toContain(LOGO_PATH);
    expect(body).not.toMatch(/<script/i);
    const nl = await (await get('/', { ...HTML, 'Accept-Language': 'nl' })).text();
    expect(nl).toContain('<html lang="nl">');
    expect(nl).toContain('API-referentie');
  });
});

describe('errorPage JSON code follows the status', () => {
  const mini = new Hono();
  mini.get('/a', (c) => errorPage(c, 404, 'link_not_found'));
  mini.get('/b', (c) => errorPage(c, 410, 'link_not_found'));
  it('404 -> not_found, 410 -> gone; HTML keeps the status', async () => {
    const a = await mini.request('/a');
    expect(a.status).toBe(404);
    expect(((await a.json()) as { error: { code: string } }).error.code).toBe('not_found');
    const b = await mini.request('/b');
    expect(b.status).toBe(410);
    expect(((await b.json()) as { error: { code: string; message: string } }).error).toEqual({ code: 'gone', message: 'Link not found' });
    const h = await mini.request('/b', { headers: HTML });
    expect(h.status).toBe(410);
    expect(await h.text()).toContain('Error 410');
  });
});
