import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Hono } from 'hono';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { auth, type OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js';
import { OAuthClientInformationFullSchema, OAuthTokensSchema, type OAuthClientInformationMixed, type OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';
import { createApp, type Config } from '../src/app.js';
import type { Sql } from '../src/db.js';
import { createTenant, hashKey } from '../src/keys.js';
import { SESSION_COOKIE, csrfForSession, newToken } from '../src/session.js';
import { OAUTH_RETURN_COOKIE, redirectUriOk, takeOAuthReturn } from '../src/oauth.js';
import { OAUTH_COPY } from '../src/oauth-copy.js';
import { startDb } from './helpers/pglite.js';

// OAuth 2.1 for remote MCP (src/oauth.ts): DCR, authorize (login-first, consent, CSRF), token (PKCE, single-use code,
// refresh rotation and reuse detection), revoke, the minted key on /v1 and /mcp, and GET/DELETE /v1/oauth/connections.
// Sessions are inserted directly (the host login itself is tested in host-app.test.ts). No network.

const PUB = 'https://wc.example';
const REDIRECT = 'https://client.example/callback';
const cfg: Config = { livekitUrl: 'ws://127.0.0.1:1', livekitApiKey: 'devkey', livekitApiSecret: 'x'.repeat(32), publicUrl: PUB, remoteMcp: true, trustProxy: true };
const deps = { rooms: { deleteRoom: async () => {} } };

let db: Awaited<ReturnType<typeof startDb>>;
let sql: Sql;
let app: ReturnType<typeof createApp>;
let keyA: string, keyB: string, tenantA: string, tenantB: string;
let ipSeq = 0;

beforeAll(async () => {
  db = await startDb();
  sql = db.sql;
}, 60_000);
afterAll(async () => db.stop());
beforeEach(async () => {
  app = createApp(sql, cfg, deps); // fresh in-memory rate limiters
  await sql`truncate tenants, oauth_clients cascade`;
  ({ apiKey: keyA, tenantId: tenantA } = await createTenant(sql, 'Tenant A', 'test'));
  ({ apiKey: keyB, tenantId: tenantB } = await createTenant(sql, 'Tenant B', 'test'));
});

// ---------- helpers ----------

const ip = () => `10.9.${Math.floor(++ipSeq / 250) % 250}.${ipSeq % 250}`;
const register = async (meta: Record<string, unknown>, from = ip()) =>
  app.request('/oauth/register', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': from }, body: JSON.stringify(meta) });
const newClient = async (meta: Record<string, unknown> = {}) => {
  const res = await register({ client_name: 'Test Agent', redirect_uris: [REDIRECT], ...meta });
  expect(res.status).toBe(201);
  return (await res.json()) as { client_id: string; client_secret?: string };
};

/** A logged-in browser for a tenant: session row + cookie, the way startSession stores it. */
const session = async (tenantId: string, via: 'magic_link' | 'api_key' = 'magic_link') => {
  const token = newToken();
  const [k] = via === 'api_key' ? await sql<{ id: string }[]>`select id from api_keys where tenant_id = ${tenantId} limit 1` : [];
  await sql`insert into app_sessions (token_hash, tenant_id, via, api_key_id, expires_at)
            values (${hashKey(token)}, ${tenantId}, ${via}, ${k?.id ?? null}, now() + interval '1 day')`;
  return { cookie: `${SESSION_COOKIE}=${token}`, csrf: csrfForSession(token) };
};
type Browser = Awaited<ReturnType<typeof session>>;

const pkce = () => {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
};
const authorizeQuery = (clientId: string, challenge: string, extra: Record<string, string> = {}) => new URLSearchParams({
  response_type: 'code', client_id: clientId, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: 'S256', state: 'st-123', ...extra,
});
const getAuthorize = (qs: URLSearchParams, b?: Browser) => app.request(`/oauth/authorize?${qs}`, { headers: b ? { Cookie: b.cookie } : {} });
/** The consent form's hidden fields, as the page renders them. */
const hiddenFields = (page: string) => Object.fromEntries([...page.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)].map((m) => [m[1]!, m[2]!.replace(/&amp;/g, '&').replace(/&quot;/g, '"')]));
const postConsent = (b: Browser, form: Record<string, string>, origin = PUB) => app.request('/oauth/authorize', {
  method: 'POST', headers: { Cookie: b.cookie, Origin: origin, 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(form).toString(),
});
/** Runs authorize + consent for a browser and returns the code from the redirect. */
const getCode = async (b: Browser, clientId: string, challenge: string, scope = 'write', extra: Record<string, string> = {}) => {
  const page = await (await getAuthorize(authorizeQuery(clientId, challenge, { scope, ...extra }), b)).text();
  const res = await postConsent(b, { ...hiddenFields(page), decision: 'allow', scope });
  expect(res.status).toBe(303);
  const loc = new URL(res.headers.get('Location')!);
  expect(loc.origin + loc.pathname).toBe(REDIRECT);
  expect(loc.searchParams.get('state')).toBe('st-123');
  expect(loc.searchParams.get('iss')).toBe(PUB);
  return loc.searchParams.get('code')!;
};
const token = async (form: Record<string, string>) => {
  const res = await app.request('/oauth/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(form).toString() });
  return { status: res.status, body: (await res.json()) as any, res };
};
const exchange = (clientId: string, code: string, verifier: string, extra: Record<string, string> = {}) =>
  token({ grant_type: 'authorization_code', client_id: clientId, code, code_verifier: verifier, redirect_uri: REDIRECT, ...extra });
/** A full grant: client, consent, tokens. */
const grant = async (tenant = tenantA, scope = 'write') => {
  const client = await newClient();
  const b = await session(tenant);
  const p = pkce();
  const t = await exchange(client.client_id, await getCode(b, client.client_id, p.challenge, scope), p.verifier);
  expect(t.status).toBe(200);
  return { client, b, tokens: t.body as { access_token: string; refresh_token: string; scope: string; expires_in: number } };
};
const v1 = (path: string, key: string, method = 'GET') => app.request(path, { method, headers: { Authorization: `Bearer ${key}` } });
const keyRow = async (key: string) => (await sql<{ revoked_at: Date | null; scope: string; mode: string; expires_at: Date | null; oauth_client_id: string | null; tenant_id: string }[]>`
  select revoked_at, scope, mode, expires_at, oauth_client_id, tenant_id from api_keys where key_hash = ${hashKey(key)}`)[0]!;
const mcpTools = async (key: string) => {
  const res = await app.request('/mcp', {
    method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });
  return { status: res.status, res, names: res.status === 200 ? ((await res.json()) as any).result.tools.map((t: { name: string }) => t.name) as string[] : [] };
};

// ---------- tests ----------

describe('dynamic client registration (RFC 7591)', () => {
  it('registers a public client and ignores unknown metadata', async () => {
    const res = await register({ client_name: 'Claude', redirect_uris: [REDIRECT, 'http://127.0.0.1:33418/cb'], logo_uri: 'https://x.example/l.png', made_up: 1 });
    expect(res.status).toBe(201);
    const body = await res.json() as Record<string, unknown>;
    expect(OAuthClientInformationFullSchema.parse(body)).toBeTruthy();
    expect(body).toMatchObject({ client_name: 'Claude', token_endpoint_auth_method: 'none', redirect_uris: [REDIRECT, 'http://127.0.0.1:33418/cb'] });
    expect(body.client_id).toMatch(/^wcc_/);
    expect(body.client_secret).toBeUndefined();
    expect(body).not.toHaveProperty('made_up');
  });

  it('gives a confidential client a secret once and stores only its hash', async () => {
    const c = await newClient({ token_endpoint_auth_method: 'client_secret_post' });
    expect(c.client_secret).toMatch(/^wcs_/);
    const [row] = await sql<{ client_secret_hash: string }[]>`select client_secret_hash from oauth_clients where client_id = ${c.client_id}`;
    expect(row!.client_secret_hash).toBe(hashKey(c.client_secret!));
  });

  it('accepts only https or loopback redirect URIs and known methods', async () => {
    for (const u of ['http://client.example/cb', 'https://client.example/cb#frag', 'javascript:alert(1)', 'cursor://cb', 'https://user:pw@client.example/cb']) {
      const res = await register({ redirect_uris: [u] });
      expect(res.status, u).toBe(400);
      expect(((await res.json()) as any).error).toMatch(/^invalid_(redirect_uri|client_metadata)$/);
    }
    for (const u of ['http://localhost:9999/cb', 'http://[::1]:8080/cb', 'https://client.example/cb?x=1']) expect(redirectUriOk(u), u).toBe(true);
    expect((await register({ redirect_uris: [] })).status).toBe(400);
    expect((await register({ redirect_uris: [REDIRECT], token_endpoint_auth_method: 'client_secret_basic' })).status).toBe(400);
    expect((await register({ redirect_uris: [REDIRECT], grant_types: ['client_credentials'] })).status).toBe(400);
    expect((await register({ redirect_uris: [REDIRECT], client_name: 'x'.repeat(101) })).status).toBe(400);
    const notJson = await app.request('/oauth/register', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{' });
    expect(notJson.status).toBe(400);
  });

  it('is rate limited to 20 per hour per IP', async () => {
    for (let i = 0; i < 20; i++) expect((await register({ redirect_uris: [REDIRECT] }, '10.1.1.1')).status).toBe(201);
    const over = await register({ redirect_uris: [REDIRECT] }, '10.1.1.1');
    expect(over.status).toBe(429);
    expect(over.headers.get('Retry-After')).toBe('3600');
    expect((await register({ redirect_uris: [REDIRECT] }, '10.1.1.2')).status).toBe(201);
  });

  it('answers CORS preflights for browser-based clients', async () => {
    const res = await app.request('/oauth/token', { method: 'OPTIONS', headers: { Origin: 'https://inspector.example', 'Access-Control-Request-Method': 'POST' } });
    expect(res.status).toBe(204);
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('*');
  });
});

describe('authorize', () => {
  it('without a session shows the login-first page and remembers the request for host login', async () => {
    const c = await newClient();
    const qs = authorizeQuery(c.client_id, pkce().challenge);
    const res = await getAuthorize(qs);
    expect(res.status).toBe(200);
    const page = await res.text();
    expect(page).toContain('href="/app/login"');
    expect(page).toContain('Log in to connect Test Agent');
    expect(page).not.toMatch(/<script>|<script(?![^>]*\bsrc=)(?![^>]*application\/json)[^>]*>/);
    const set = res.headers.getSetCookie().find((x) => x.startsWith(`${OAUTH_RETURN_COOKIE}=`))!;
    expect(set).toMatch(/HttpOnly/);
    expect(set).toMatch(/Secure/);
    const saved = decodeURIComponent(set.split(';')[0]!.slice(OAUTH_RETURN_COOKIE.length + 1));
    expect(saved).toBe(`/oauth/authorize?${qs}`);

    // takeOAuthReturn (for the host login hook): returns the saved path once, clears the cookie, refuses anything else.
    const probe = new Hono().get('/t', (ctx) => ctx.json({ next: takeOAuthReturn(ctx) ?? null }));
    const take = async (v: string) => {
      const r = await probe.request('/t', { headers: { Cookie: `${OAUTH_RETURN_COOKIE}=${encodeURIComponent(v)}` } });
      return { next: ((await r.json()) as { next: string | null }).next, cleared: r.headers.getSetCookie().some((x) => /Max-Age=0/i.test(x)) };
    };
    expect(await take(saved)).toEqual({ next: saved, cleared: true });
    for (const bad of ['https://evil.example/oauth/authorize?x', '//evil.example', '/app/account', '/oauth/authorize/../app']) expect((await take(bad)).next, bad).toBeNull();
    expect((await probe.request('/t')).headers.getSetCookie()).toEqual([]);
  });

  // Needs the host.ts hook (takeOAuthReturn after login), applied at merge; runs as soon as host.ts calls it.
  it.skipIf(!readFileSync('src/host.ts', 'utf8').includes('takeOAuthReturn'))('host login with a key returns to the saved authorize request', async () => {
    const c = await newClient();
    const qs = authorizeQuery(c.client_id, pkce().challenge);
    const first = await getAuthorize(qs);
    const next = first.headers.getSetCookie().find((x) => x.startsWith(`${OAUTH_RETURN_COOKIE}=`))!.split(';')[0]!;
    const login = await app.request('/app/login', { headers: { 'X-Forwarded-For': ip() } });
    const csrfCookie = login.headers.getSetCookie().map((x) => x.split(';')[0]!).join('; ');
    const csrf = (await login.text()).match(/<meta name="csrf-token" content="([^"]+)">/)![1]!;
    const res = await app.request('/app/login/key', {
      method: 'POST', headers: { Cookie: `${csrfCookie}; ${next}`, Origin: 'http://localhost', 'Content-Type': 'application/x-www-form-urlencoded', 'X-Forwarded-For': ip() },
      body: new URLSearchParams({ _csrf: csrf, api_key: keyA }).toString(),
    });
    expect(res.status).toBe(303);
    expect(res.headers.get('Location')).toBe(`/oauth/authorize?${qs}`);
  });

  it('shows an error page (no redirect) for an unknown client or a redirect_uri that is not registered', async () => {
    const c = await newClient();
    const ch = pkce().challenge;
    const unknown = await getAuthorize(authorizeQuery('wcc_nope', ch));
    expect(unknown.status).toBe(400);
    expect(unknown.headers.get('Location')).toBeNull();
    const mismatch = await getAuthorize(authorizeQuery(c.client_id, ch, { redirect_uri: 'https://client.example/callback/other' }));
    expect(mismatch.status).toBe(400);
    expect(await mismatch.text()).toContain(OAUTH_COPY.en.err_redirect);
  });

  it('redirects protocol errors back to the client with state: no PKCE, plain PKCE, wrong response_type, bad scope, bad resource', async () => {
    const c = await newClient();
    const ch = pkce().challenge;
    const cases: [Record<string, string>, string][] = [
      [{ code_challenge_method: 'plain' }, 'invalid_request'],
      [{ code_challenge: 'short' }, 'invalid_request'],
      [{ response_type: 'token' }, 'unsupported_response_type'],
      [{ scope: 'openid email' }, 'invalid_scope'],
      [{ resource: 'https://other.example/mcp' }, 'invalid_target'],
    ];
    for (const [extra, error] of cases) {
      const res = await getAuthorize(authorizeQuery(c.client_id, ch, extra));
      expect(res.status, JSON.stringify(extra)).toBe(302);
      const loc = new URL(res.headers.get('Location')!);
      expect(loc.origin + loc.pathname).toBe(REDIRECT);
      expect(loc.searchParams.get('error')).toBe(error);
      expect(loc.searchParams.get('state')).toBe('st-123');
    }
    const noPkce = authorizeQuery(c.client_id, ch);
    noPkce.delete('code_challenge');
    noPkce.delete('code_challenge_method');
    expect(new URL((await getAuthorize(noPkce)).headers.get('Location')!).searchParams.get('error')).toBe('invalid_request');
  });

  it('shows a consent page with CSRF, the client name escaped, scopes capped at the request, and form-action for the redirect', async () => {
    const c = await newClient({ client_name: '<b>Evil</b> & co', client_uri: 'https://client.example' });
    const b = await session(tenantA);
    const res = await getAuthorize(authorizeQuery(c.client_id, pkce().challenge, { scope: 'read' }), b);
    expect(res.status).toBe(200);
    const page = await res.text();
    expect(page).toContain('&lt;b&gt;Evil&lt;/b&gt; &amp; co');
    expect(page).not.toContain('<b>Evil</b>');
    expect(page).toContain('Tenant A');
    expect(hiddenFields(page)._csrf).toBe(b.csrf);
    expect([...page.matchAll(/type="radio" name="scope" value="(\w+)"/g)].map((m) => m[1])).toEqual(['read']);
    expect(res.headers.get('Content-Security-Policy')).toContain("form-action 'self' https://client.example");
    expect(res.headers.get('Cache-Control')).toBe('no-store');

    // No scope asked: every level may be chosen, write preselected. Dutch with the language cookie.
    const all = await (await app.request(`/oauth/authorize?${authorizeQuery(c.client_id, pkce().challenge)}`, { headers: { Cookie: `${b.cookie}; wc_lang=nl` } })).text();
    expect([...all.matchAll(/type="radio" name="scope" value="(\w+)"/g)].map((m) => m[1])).toEqual(['read', 'write', 'admin']);
    expect(all).toMatch(/value="write" checked/);
    expect(all).toContain(OAUTH_COPY.nl.allow);
  });

  it('refuses a consent post without a valid CSRF token or from another origin', async () => {
    const c = await newClient();
    const b = await session(tenantA);
    const page = await (await getAuthorize(authorizeQuery(c.client_id, pkce().challenge), b)).text();
    const form = { ...hiddenFields(page), decision: 'allow', scope: 'write' };
    expect((await postConsent(b, { ...form, _csrf: 'x'.repeat(43) })).status).toBe(403);
    expect((await postConsent(b, form, 'https://evil.example')).status).toBe(403);
    const other = await session(tenantB); // a token derived from another session does not count
    expect((await postConsent(other, form)).status).toBe(403);
    expect(await sql`select 1 from oauth_codes`).toHaveLength(0);
  });

  it('deny redirects with error=access_denied and issues no code', async () => {
    const c = await newClient();
    const b = await session(tenantA);
    const page = await (await getAuthorize(authorizeQuery(c.client_id, pkce().challenge), b)).text();
    const res = await postConsent(b, { ...hiddenFields(page), decision: 'deny', scope: 'write' });
    expect(res.status).toBe(303);
    const loc = new URL(res.headers.get('Location')!);
    expect(loc.searchParams.get('error')).toBe('access_denied');
    expect(loc.searchParams.get('state')).toBe('st-123');
    expect(loc.searchParams.get('code')).toBeNull();
    expect(await sql`select 1 from oauth_codes`).toHaveLength(0);
  });

  it('caps the chosen scope at the request: a tampered form cannot get more', async () => {
    const c = await newClient();
    const b = await session(tenantA);
    const page = await (await getAuthorize(authorizeQuery(c.client_id, pkce().challenge, { scope: 'read' }), b)).text();
    const res = await postConsent(b, { ...hiddenFields(page), decision: 'allow', scope: 'admin' });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain(OAUTH_COPY.en.err_scope);
    expect(await sql`select 1 from oauth_codes`).toHaveLength(0);
    // Tampering with the hidden requested_scope does not help either: the redirect_uri and client are re-checked too.
    const res2 = await postConsent(b, { ...hiddenFields(page), redirect_uri: 'https://evil.example/cb', decision: 'allow', scope: 'read' });
    expect(res2.status).toBe(400);
    expect(res2.headers.get('Location')).toBeNull();
  });
});

describe('token endpoint', () => {
  it('exchanges a code for a scoped, expiring API key only with the right verifier, once', async () => {
    const c = await newClient();
    const b = await session(tenantA);
    const p = pkce();
    const wrong = await exchange(c.client_id, await getCode(b, c.client_id, p.challenge, 'read'), pkce().verifier);
    expect(wrong).toMatchObject({ status: 400, body: { error: 'invalid_grant' } });

    const code = await getCode(b, c.client_id, p.challenge, 'read');
    const ok = await exchange(c.client_id, code, p.verifier);
    expect(ok.status).toBe(200);
    expect(ok.res.headers.get('Cache-Control')).toBe('no-store');
    const t = OAuthTokensSchema.parse(ok.body);
    expect(t).toMatchObject({ token_type: 'Bearer', expires_in: 3600, scope: 'read' });
    expect(t.access_token).toMatch(/^wc_live_/); // magic-link session = live mode
    expect(t.refresh_token).toMatch(/^wcr_/);
    const k = await keyRow(t.access_token);
    expect(k).toMatchObject({ scope: 'read', mode: 'live', revoked_at: null, tenant_id: tenantA });
    expect(k.oauth_client_id).not.toBeNull();
    expect(Math.abs(k.expires_at!.getTime() - Date.now() - 3600_000)).toBeLessThan(60_000);
    expect(await sql`select 1 from oauth_codes where code_hash = ${code}`).toHaveLength(0); // only hashes stored

    expect(await exchange(c.client_id, code, p.verifier)).toMatchObject({ status: 400, body: { error: 'invalid_grant' } });
  });

  it('a code spent by a wrong verifier cannot be redeemed afterwards; another client cannot spend it at all', async () => {
    const c = await newClient();
    const thief = await newClient();
    const b = await session(tenantA);
    const p = pkce();
    const code1 = await getCode(b, c.client_id, p.challenge, 'read');
    expect((await exchange(c.client_id, code1, pkce().verifier)).status).toBe(400);
    expect(await exchange(c.client_id, code1, p.verifier)).toMatchObject({ status: 400, body: { error: 'invalid_grant' } });
    expect(await sql`select 1 from api_keys where oauth_client_id is not null`).toHaveLength(0);
    // The code is bound to its client: a thief's try fails and does not burn it for the real client.
    const code2 = await getCode(b, c.client_id, p.challenge, 'read');
    expect((await exchange(thief.client_id, code2, p.verifier)).status).toBe(400);
    expect((await exchange(c.client_id, code2, p.verifier)).status).toBe(200);
  });

  it('the minted key is bound to the consenting tenant: it cannot see another tenant\'s webinar', async () => {
    const res = await app.request('/v1/webinars', {
      method: 'POST', headers: { Authorization: `Bearer ${keyB}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'B only', starts_at: '2026-12-03T15:00:00Z', duration_min: 30, max_viewers: 10 }),
    });
    const wb = (await res.json()) as { id: string };
    const { tokens } = await grant(tenantA, 'admin');
    expect((await v1(`/v1/webinars/${wb.id}`, tokens.access_token)).status).toBe(404);
    expect((await v1(`/v1/webinars/${wb.id}`, tokens.access_token, 'DELETE')).status).toBe(404);
    expect(JSON.stringify(await (await v1('/v1/webinars', tokens.access_token)).json())).not.toContain(wb.id);
  });

  it('a test-key session grants test keys', async () => {
    const c = await newClient();
    const b = await session(tenantA, 'api_key');
    const p = pkce();
    const t = await exchange(c.client_id, await getCode(b, c.client_id, p.challenge), p.verifier);
    expect(t.body.access_token).toMatch(/^wc_test_/);
  });

  it('rejects a redirect mismatch, another client, an expired code and a missing verifier', async () => {
    const c = await newClient();
    const other = await newClient();
    const b = await session(tenantA);
    const p = pkce();
    expect(await exchange(c.client_id, await getCode(b, c.client_id, p.challenge), p.verifier, { redirect_uri: 'https://client.example/x' }))
      .toMatchObject({ status: 400, body: { error: 'invalid_grant' } });
    expect(await exchange(other.client_id, await getCode(b, c.client_id, p.challenge), p.verifier)).toMatchObject({ status: 400, body: { error: 'invalid_grant' } });
    const old = await getCode(b, c.client_id, p.challenge);
    await sql`update oauth_codes set expires_at = now() - interval '1 second' where code_hash = ${hashKey(old)}`;
    expect(await exchange(c.client_id, old, p.verifier)).toMatchObject({ status: 400, body: { error: 'invalid_grant' } });
    expect(await token({ grant_type: 'authorization_code', client_id: c.client_id, code: 'x' })).toMatchObject({ status: 400, body: { error: 'invalid_request' } });
    expect(await token({ grant_type: 'password', client_id: c.client_id })).toMatchObject({ status: 400, body: { error: 'unsupported_grant_type' } });
    expect(await token({ grant_type: 'authorization_code', client_id: 'wcc_unknown', code: 'x', code_verifier: p.verifier })).toMatchObject({ status: 401, body: { error: 'invalid_client' } });
  });

  it('a confidential client must send its secret', async () => {
    const c = await newClient({ token_endpoint_auth_method: 'client_secret_post' });
    const b = await session(tenantA);
    const p = pkce();
    expect(await exchange(c.client_id, await getCode(b, c.client_id, p.challenge), p.verifier)).toMatchObject({ status: 401, body: { error: 'invalid_client' } });
    expect(await exchange(c.client_id, await getCode(b, c.client_id, p.challenge), p.verifier, { client_secret: 'wcs_wrong' })).toMatchObject({ status: 401 });
    expect((await exchange(c.client_id, await getCode(b, c.client_id, p.challenge), p.verifier, { client_secret: c.client_secret! })).status).toBe(200);
  });

  it('rotates refresh tokens; reusing a used one revokes the whole family and its keys', async () => {
    const { client, tokens } = await grant();
    const r1 = await token({ grant_type: 'refresh_token', client_id: client.client_id, refresh_token: tokens.refresh_token });
    expect(r1.status).toBe(200);
    expect(r1.body.refresh_token).not.toBe(tokens.refresh_token);
    expect(r1.body.scope).toBe('write');
    expect((await keyRow(tokens.access_token)).revoked_at).not.toBeNull(); // the previous access key ends at rotation
    expect((await v1('/v1/webinars', r1.body.access_token)).status).toBe(200);

    // The first refresh token comes back: leaked. Everything of this grant stops.
    const reuse = await token({ grant_type: 'refresh_token', client_id: client.client_id, refresh_token: tokens.refresh_token });
    expect(reuse).toMatchObject({ status: 400, body: { error: 'invalid_grant' } });
    expect((await v1('/v1/webinars', r1.body.access_token)).status).toBe(401);
    expect(await token({ grant_type: 'refresh_token', client_id: client.client_id, refresh_token: r1.body.refresh_token })).toMatchObject({ status: 400, body: { error: 'invalid_grant' } });
  });

  it('a refresh may narrow the scope but not widen it, and only for its own client', async () => {
    const { client, tokens } = await grant(tenantA, 'write');
    const other = await newClient();
    expect(await token({ grant_type: 'refresh_token', client_id: other.client_id, refresh_token: tokens.refresh_token })).toMatchObject({ status: 400, body: { error: 'invalid_grant' } });
    expect(await token({ grant_type: 'refresh_token', client_id: client.client_id, refresh_token: tokens.refresh_token, scope: 'admin' })).toMatchObject({ status: 400, body: { error: 'invalid_scope' } });
    const narrow = await token({ grant_type: 'refresh_token', client_id: client.client_id, refresh_token: tokens.refresh_token, scope: 'read' });
    expect(narrow.body.scope).toBe('read');
    expect((await keyRow(narrow.body.access_token)).scope).toBe('read');
  });

  it('expired refresh tokens and canceled accounts get nothing', async () => {
    const { client, tokens } = await grant();
    await sql`update oauth_refresh_tokens set expires_at = now() - interval '1 second'`;
    expect(await token({ grant_type: 'refresh_token', client_id: client.client_id, refresh_token: tokens.refresh_token })).toMatchObject({ status: 400, body: { error: 'invalid_grant' } });
    const g2 = await grant();
    await sql`update tenants set billing_status = 'canceled' where id = ${tenantA}`;
    expect(await token({ grant_type: 'refresh_token', client_id: g2.client.client_id, refresh_token: g2.tokens.refresh_token })).toMatchObject({ status: 400, body: { error: 'invalid_grant' } });
  });
});

describe('revocation (RFC 7009)', () => {
  it('revoking a refresh token ends the grant; revoking an access token ends that key; unknown tokens get 200', async () => {
    const g = await grant();
    const rev = (t: string, clientId = g.client.client_id) => app.request('/oauth/revoke', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ token: t, client_id: clientId }).toString(),
    });
    expect((await rev('wcr_unknown')).status).toBe(200);
    // Another client cannot revoke this grant.
    const other = await newClient();
    expect((await rev(g.tokens.refresh_token, other.client_id)).status).toBe(200);
    expect((await v1('/v1/webinars', g.tokens.access_token)).status).toBe(200);

    expect((await rev(g.tokens.refresh_token)).status).toBe(200);
    expect((await v1('/v1/webinars', g.tokens.access_token)).status).toBe(401);
    expect((await token({ grant_type: 'refresh_token', client_id: g.client.client_id, refresh_token: g.tokens.refresh_token })).status).toBe(400);

    const g2 = await grant();
    expect((await rev(g2.tokens.access_token, g.client.client_id)).status).toBe(200); // another client: no effect
    expect((await v1('/v1/webinars', g2.tokens.access_token)).status).toBe(200);
    expect((await rev(g2.tokens.access_token, g2.client.client_id)).status).toBe(200);
    expect((await v1('/v1/webinars', g2.tokens.access_token)).status).toBe(401);
    expect((await rev('x', 'wcc_unknown')).status).toBe(401);
  });
});

describe('the minted key', () => {
  it('works on /v1 and /mcp with its scope, and stops when it expires', async () => {
    const read = (await grant(tenantA, 'read')).tokens.access_token;
    expect((await v1('/v1/webinars', read)).status).toBe(200);
    const r = await mcpTools(read);
    expect(r.status).toBe(200);
    expect(r.names).toContain('list_webinars');
    expect(r.names).not.toContain('create_webinar'); // tools/list is filtered by scope

    const write = (await grant(tenantA, 'write')).tokens.access_token;
    expect((await mcpTools(write)).names).toContain('create_webinar');

    await sql`update api_keys set expires_at = now() - interval '1 second' where key_hash = ${hashKey(read)}`;
    expect((await v1('/v1/webinars', read)).status).toBe(401);
    const expired = await mcpTools(read);
    expect(expired.status).toBe(401);
    expect(expired.res.headers.get('WWW-Authenticate')).toBe(`Bearer resource_metadata="${PUB}/.well-known/oauth-protected-resource"`);
  });

  it('a normal API key keeps working on /mcp with every tool', async () => {
    const r = await mcpTools(keyA);
    expect(r.status).toBe(200);
    expect(r.names).toEqual(expect.arrayContaining(['create_webinar', 'list_webinars']));
  });
});

describe('/v1/oauth/connections', () => {
  it('lists apps with an active grant for this tenant only, and DELETE revokes their tokens and keys', async () => {
    const g = await grant(tenantA, 'write');
    await grant(tenantB, 'read');
    const list = await v1('/v1/oauth/connections', keyA);
    expect(list.status).toBe(200);
    const { data } = (await list.json()) as { data: any[] };
    expect(data).toHaveLength(1);
    expect(data[0]).toMatchObject({ client_id: g.client.client_id, name: 'Test Agent', scope: 'write', modes: ['live'], grants: 1 });
    expect(data[0].connected_at).toBeTruthy();

    // Rotation keeps one connection; the start date stays the first grant's.
    const r1 = await token({ grant_type: 'refresh_token', client_id: g.client.client_id, refresh_token: g.tokens.refresh_token });
    const after = ((await (await v1('/v1/oauth/connections', keyA)).json()) as { data: any[] }).data;
    expect(after).toHaveLength(1);
    expect(after[0].connected_at).toBe(data[0].connected_at);

    // B cannot revoke A's connection (404: B has none with this client).
    expect((await v1(`/v1/oauth/connections/${g.client.client_id}`, keyB, 'DELETE')).status).toBe(404);
    const del = await v1(`/v1/oauth/connections/${g.client.client_id}`, keyA, 'DELETE');
    expect(del.status).toBe(200);
    expect(await del.json()).toMatchObject({ client_id: g.client.client_id, revoked_keys: 1 });
    expect((await v1('/v1/webinars', r1.body.access_token)).status).toBe(401);
    expect(await token({ grant_type: 'refresh_token', client_id: g.client.client_id, refresh_token: r1.body.refresh_token })).toMatchObject({ status: 400 });
    expect(((await (await v1('/v1/oauth/connections', keyA)).json()) as { data: any[] }).data).toEqual([]);
    expect(((await (await v1('/v1/oauth/connections', keyB)).json()) as { data: any[] }).data).toHaveLength(1);
    expect((await v1('/v1/oauth/connections/wcc_unknown', keyA, 'DELETE')).status).toBe(404);
  });

  it('needs an admin key', async () => {
    const { tokens } = await grant(tenantA, 'write');
    const res = await v1('/v1/oauth/connections', tokens.access_token);
    expect(res.status).toBe(403);
    expect(((await res.json()) as any).error.code).toBe('insufficient_scope');
  });
});

describe('off unless remote MCP and a public URL are configured', () => {
  it('serves no OAuth endpoints without publicUrl or remoteMcp', async () => {
    for (const off of [createApp(sql, { ...cfg, publicUrl: undefined }, deps), createApp(sql, { ...cfg, remoteMcp: false }, deps)]) {
      expect((await off.request('/oauth/authorize')).status).toBe(404);
      expect((await off.request('/oauth/token', { method: 'POST' })).status).toBe(404);
      expect((await off.request('/.well-known/oauth-authorization-server')).status).toBe(404);
    }
  });
});

describe('a real MCP SDK client', () => {
  it('discovers, registers, gets consent, exchanges the code and lists tools through OAuth', async () => {
    const b = await session(tenantA);
    const appFetch: typeof fetch = async (input, init) => app.fetch(new Request(input, init));
    let info: OAuthClientInformationMixed | undefined, saved: OAuthTokens | undefined, verifier = '', authUrl: URL | undefined;
    const provider: OAuthClientProvider = {
      get redirectUrl() { return REDIRECT; },
      get clientMetadata() { return { client_name: 'SDK client', redirect_uris: [REDIRECT], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' }; },
      clientInformation: () => info,
      saveClientInformation: (i) => { info = i; },
      tokens: () => saved,
      saveTokens: (t) => { saved = t; },
      redirectToAuthorization: (u) => { authUrl = u; },
      saveCodeVerifier: (v) => { verifier = v; },
      codeVerifier: () => verifier,
      state: () => 'sdk-state',
    };
    const transport = () => new StreamableHTTPClientTransport(new URL(`${PUB}/mcp`), { fetch: appFetch, authProvider: provider });
    const client = new Client({ name: 'oauth-test', version: '0' });
    await expect(client.connect(transport())).rejects.toThrow(); // 401 -> discovery -> DCR -> redirect to authorize
    expect(info?.client_id).toMatch(/^wcc_/);
    expect(authUrl!.origin + authUrl!.pathname).toBe(`${PUB}/oauth/authorize`);
    expect(authUrl!.searchParams.get('resource')).toBe(`${PUB}/mcp`);

    // The user, logged in, sees the consent page for that URL and allows read access.
    const page = await (await app.request(authUrl!.pathname + authUrl!.search, { headers: { Cookie: b.cookie } })).text();
    const res = await postConsent(b, { ...hiddenFields(page), decision: 'allow', scope: 'read' });
    const code = new URL(res.headers.get('Location')!).searchParams.get('code')!;
    expect(await auth(provider, { serverUrl: `${PUB}/mcp`, authorizationCode: code, fetchFn: appFetch })).toBe('AUTHORIZED');
    expect(saved?.access_token).toMatch(/^wc_live_/);

    const c2 = new Client({ name: 'oauth-test', version: '0' });
    await c2.connect(transport());
    const names = (await c2.listTools()).tools.map((t) => t.name);
    expect(names).toContain('list_webinars');
    expect(names).not.toContain('create_webinar');
    await c2.close();
  });
});

describe('review fixes (security M1, L3, L4, L6, L11)', () => {
  const audit = async (tenant: string) => sql<{ event: string | null; actor: string; oauth_client_id: string | null; status: number; ip: string | null; path: string }[]>`
    select event, actor, oauth_client_id, status, ip, path from audit_log where tenant_id = ${tenant} order by id`;

  it('an OAuth token cannot create API keys or webhooks (403 oauth_not_allowed), and MCP hides those tools', async () => {
    const { tokens } = await grant(tenantA, 'admin');
    for (const path of ['/v1/keys', '/v1/webhooks']) {
      const res = await app.request(path, { method: 'POST', headers: { Authorization: `Bearer ${tokens.access_token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(path === '/v1/keys' ? { scope: 'admin' } : { url: 'https://hook.example/x', events: ['registration.created'] }) });
      expect(res.status, path).toBe(403);
      expect(((await res.json()) as any).error.code).toBe('oauth_not_allowed');
    }
    expect(await sql`select 1 from api_keys where oauth_client_id is null and tenant_id = ${tenantA} and id <> (select id from api_keys where key_hash = ${hashKey(keyA)})`).toHaveLength(0);
    expect(await sql`select 1 from webhooks`).toHaveLength(0);
    // Revoking a key still works (it only lowers privilege); the tools that mint are not listed.
    const { names } = await mcpTools(tokens.access_token);
    expect(names).toContain('revoke_key');
    expect(names).not.toContain('create_key');
    expect(names).not.toContain('create_webhook');
    // A plain admin API key keeps both.
    expect((await mcpTools(keyA)).names).toEqual(expect.arrayContaining(['create_key', 'create_webhook']));
  });

  it('a reused code revokes the tokens its first exchange issued, and is logged', async () => {
    const c = await newClient();
    const b = await session(tenantA);
    const p = pkce();
    const code = await getCode(b, c.client_id, p.challenge, 'read');
    const first = await exchange(c.client_id, code, p.verifier);
    expect(first.status).toBe(200);
    expect((await v1('/v1/webinars', first.body.access_token)).status).toBe(200);
    expect(await exchange(c.client_id, code, p.verifier)).toMatchObject({ status: 400, body: { error: 'invalid_grant' } });
    expect((await v1('/v1/webinars', first.body.access_token)).status).toBe(401);
    expect((await token({ grant_type: 'refresh_token', client_id: c.client_id, refresh_token: first.body.refresh_token })).status).toBe(400);
    expect((await audit(tenantA)).map((r) => r.event)).toEqual(['oauth_grant', 'oauth_token', 'oauth_code_reuse']);
  });

  it('logs consent, token, refresh reuse and revoke with the client and the caller address; routine refreshes are not logged', async () => {
    const { client, tokens } = await grant(tenantA, 'read');
    const [cl] = await sql<{ id: string }[]>`select id from oauth_clients where client_id = ${client.client_id}`;
    const r1 = await token({ grant_type: 'refresh_token', client_id: client.client_id, refresh_token: tokens.refresh_token });
    expect(r1.status).toBe(200);
    expect((await token({ grant_type: 'refresh_token', client_id: client.client_id, refresh_token: tokens.refresh_token })).status).toBe(400); // reuse
    const g2 = await grant(tenantA, 'read');
    const rv = await app.request('/oauth/revoke', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Forwarded-For': '203.0.113.7' }, body: new URLSearchParams({ client_id: g2.client.client_id, token: g2.tokens.refresh_token }).toString() });
    expect(rv.status).toBe(200);
    const rows = await audit(tenantA);
    expect(rows.map((r) => r.event)).toEqual(['oauth_grant', 'oauth_token', 'oauth_refresh_reuse', 'oauth_grant', 'oauth_token', 'oauth_revoke']);
    expect(rows[0]).toMatchObject({ actor: 'session', oauth_client_id: cl!.id, path: '/oauth/authorize', status: 303 });
    expect(rows[2]).toMatchObject({ actor: 'oauth', oauth_client_id: cl!.id, status: 400 });
    expect(rows[5]).toMatchObject({ actor: 'oauth', path: '/oauth/revoke', ip: '203.0.113.7' });
    // GET /v1/audit shows them, with event and ip.
    const listed = ((await (await v1('/v1/audit', keyA)).json()) as any).data;
    expect(listed[0]).toMatchObject({ event: 'oauth_revoke', ip: '203.0.113.7' });
  });

  it('the consent page marks a self-registered client unverified with its registration date, unless it returns to a known app', async () => {
    const b = await session(tenantA);
    const c = await newClient({ client_name: 'Claude' });
    const page = await (await getAuthorize(authorizeQuery(c.client_id, pkce().challenge), b)).text();
    expect(page).toContain('data-unverified');
    expect(page).toContain(new Date().toISOString().slice(0, 10));
    expect(page).toContain('client.example');
    const known = 'https://claude.ai/api/mcp/auth_callback';
    const k = await newClient({ client_name: 'Claude', redirect_uris: [known] });
    const page2 = await (await getAuthorize(authorizeQuery(k.client_id, pkce().challenge, { redirect_uri: known }), b)).text();
    expect(page2).not.toContain('data-unverified');
    for (const lang of ['en', 'nl'] as const) expect(OAUTH_COPY[lang].consent_unverified).toContain('{date}');
  });

  it('binds the RFC 8707 resource to the grant: token and refresh with another resource are refused', async () => {
    const c = await newClient();
    const b = await session(tenantA);
    const p = pkce();
    const code = await getCode(b, c.client_id, p.challenge, 'read', { resource: `${PUB}/mcp` });
    expect(await exchange(c.client_id, code, p.verifier, { resource: 'https://evil.example/mcp' })).toMatchObject({ status: 400, body: { error: 'invalid_target' } });
    const p2 = pkce();
    const code2 = await getCode(b, c.client_id, p2.challenge, 'read', { resource: `${PUB}/mcp` });
    const t = await exchange(c.client_id, code2, p2.verifier, { resource: `${PUB}/mcp` });
    expect(t.status).toBe(200);
    expect((await sql<{ resource: string }[]>`select resource from oauth_refresh_tokens where token_hash = ${hashKey(t.body.refresh_token)}`)[0]!.resource).toBe(`${PUB}/mcp`);
    expect(await token({ grant_type: 'refresh_token', client_id: c.client_id, refresh_token: t.body.refresh_token, resource: PUB })).toMatchObject({ status: 400, body: { error: 'invalid_target' } });
    expect((await token({ grant_type: 'refresh_token', client_id: c.client_id, refresh_token: t.body.refresh_token, resource: `${PUB}/mcp` })).status).toBe(200);
  });
});
