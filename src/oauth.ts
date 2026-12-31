import type { Context, Hono } from 'hono';
import { getCookie, setCookie } from 'hono/cookie';
import { cors } from 'hono/cors';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { OAuthClientMetadataSchema } from '@modelcontextprotocol/sdk/shared/auth.js';
import type { AgenticCtx } from './agentic.js';
import type { TransactionSql } from 'postgres';
import type { Sql } from './db.js';
import { err, type Env } from './http.js';
import { hashKey, mintKey } from './keys.js';
import { clientIpOf, limiter } from './embed.js';
import { langOf } from './host.js';
import { hostCopyFor } from './host-copy.js';
import { messagePage, type Nav } from './host-views.js';
import { APP_LOGIN_STATUSES } from './plans.js';
import { SCOPES, isScope, scopeAtLeast, type Scope } from './scopes.js';
import { csrfToken, csrfValid, currentSession, newToken, sameOrigin, type Session } from './session.js';
import { oauthCopyFor, type OAuthCopy } from './oauth-copy.js';
import { consentPage, loginFirstPage, sendOAuthPage } from './oauth-views.js';
import { auditOAuth } from './audit.js';

/**
 * OAuth 2.1 for remote MCP (PLAN.md sections 0.7 and 2): /oauth/register (RFC 7591), /oauth/authorize (consent),
 * /oauth/token (PKCE S256, refresh rotation), /oauth/revoke (RFC 7009), and GET/DELETE /v1/oauth/connections.
 * The /oauth endpoints exist only when cfg.remoteMcp and cfg.publicUrl are set; the /v1 routes always (empty list).
 *
 * Access tokens are API keys: the token endpoint mints an api_keys row (scope from consent, expires_at +1 h,
 * oauth_client_id) and returns its plaintext as access_token, so /v1 auth and /mcp need no new token type.
 * Codes, refresh tokens and client secrets are stored as sha256 hashes only.
 */

export const OAUTH_RETURN_COOKIE = 'wc_oauth_next';
const CODE_TTL_MS = 10 * 60_000;
const RETURN_TTL_S = 30 * 60; // the login-return cookie outlives a magic link (15 min)
const ACCESS_TTL_S = 3600;
const REFRESH_TTL_MS = 30 * 86_400_000;
const REGISTER_PER_HOUR = 20;
const HOUR = 3_600_000;
const LOOPBACK = new Set(['127.0.0.1', '[::1]', 'localhost']);
const CHALLENGE = /^[A-Za-z0-9_-]{43}$/; // base64url(sha256(verifier)), no padding
const VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/; // RFC 7636 section 4.1
/**
 * Redirect hosts of known MCP clients (claude.ai, ChatGPT). Only that host can receive the code, so a client that
 * returns there is that app whatever name it registered; any other self-registered client is marked unverified.
 */
const KNOWN_REDIRECT_HOSTS = new Set(['claude.ai', 'claude.com', 'chatgpt.com']);

/** https anywhere, or http on a loopback host (native apps, RFC 8252). No fragment, no credentials. */
export function redirectUriOk(u: string): boolean {
  if (u.length > 500 || !URL.canParse(u)) return false;
  const x = new URL(u);
  if (x.hash || u.includes('#') || x.username || x.password) return false;
  return x.protocol === 'https:' || (x.protocol === 'http:' && LOOPBACK.has(x.hostname));
}

const s256 = (verifier: string) => createHash('sha256').update(verifier).digest('base64url');
const sameHash = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const str = (v: unknown) => (typeof v === 'string' && v !== '' ? v : undefined);
const topScope = (list: Scope[]) => list.reduce<Scope>((a, b) => (scopeAtLeast(a, b) ? a : b), 'read');

/**
 * For host login: the /oauth/authorize URL saved in the wc_oauth_next cookie (cleared when read), so login returns
 * to the consent screen. Undefined when there is none or it is not an /oauth/authorize path (no open redirect).
 */
export function takeOAuthReturn(c: Context): string | undefined {
  const v = getCookie(c, OAUTH_RETURN_COOKIE);
  if (v === undefined) return undefined;
  setCookie(c, OAUTH_RETURN_COOKIE, '', { httpOnly: true, secure: true, sameSite: 'Lax', path: '/', maxAge: 0 });
  return v.length <= 4000 && /^\/oauth\/authorize\?[\x21-\x7e]*$/.test(v) && !v.includes('\\') ? v : undefined;
}

/**
 * Signup source for a visitor who came from the MCP connect page: 'mcp:<host>' for a known client, else 'mcp:other'.
 * Only our own list ends up in Stripe and events, never the text a client registered. Does not clear the cookie.
 */
export function oauthSignupSource(c: Context): string | undefined {
  const v = getCookie(c, OAUTH_RETURN_COOKIE);
  if (!v?.startsWith('/oauth/authorize?')) return undefined;
  const redirect = new URLSearchParams(v.slice(v.indexOf('?'))).get('redirect_uri') ?? '';
  const host = URL.canParse(redirect) ? new URL(redirect).hostname : '';
  return `mcp:${KNOWN_REDIRECT_HOSTS.has(host) ? host : 'other'}`;
}

type Q = Sql | TransactionSql; // works inside sql.begin() too

type ClientRow = {
  id: string; client_id: string; client_secret_hash: string | null; name: string; redirect_uris: string[];
  client_uri: string | null; token_endpoint_auth_method: 'none' | 'client_secret_post'; created_at: Date;
};

/** A validated authorize request. requested: the highest scope asked for (no scope parameter: up to admin). */
interface AuthReq { client: ClientRow; redirectUri: string; challenge: string; state?: string; resource?: string; scopeParam: string; requested: Scope }
type Checked =
  | { ok: true; req: AuthReq }
  | { ok: false; page: 'err_client' | 'err_redirect' }
  | { ok: false; redirect: string };

const findClient = async (sql: Sql, clientId: string | undefined) => {
  if (!clientId || clientId.length > 100) return undefined;
  const [cl] = await sql<ClientRow[]>`
    select id, client_id, client_secret_hash, name, redirect_uris, client_uri, token_endpoint_auth_method, created_at
    from oauth_clients where client_id = ${clientId}`;
  return cl;
};

export function registerOAuth(app: Hono<Env>, ctx: AgenticCtx): void {
  const { sql, cfg, now } = ctx;
  registerConnections(app, ctx);
  if (!cfg.remoteMcp || !cfg.publicUrl) return;
  const pub = cfg.publicUrl.replace(/\/+$/, '');
  const resources = new Set([`${pub}/mcp`, pub, `${pub}/`]);

  // Machine endpoints carry no cookies: any origin may call them (browser-based MCP clients).
  for (const p of ['/oauth/register', '/oauth/token', '/oauth/revoke']) app.use(p, cors({ origin: '*', allowMethods: ['POST'], maxAge: 86400 }));

  const oauthError = (c: Context, status: 400 | 401 | 429, error: string, description: string) => {
    c.header('Cache-Control', 'no-store');
    return c.json({ error, error_description: description }, status);
  };
  /** The client's redirect_uri with the given parameters and iss (RFC 9207). */
  const back = (uri: string, params: Record<string, string | undefined>) => {
    const u = new URL(uri);
    for (const [k, v] of Object.entries(params)) if (v !== undefined) u.searchParams.set(k, v);
    u.searchParams.set('iss', pub);
    return u.toString();
  };

  // ---------- RFC 7591 dynamic client registration ----------
  const registerLimit = limiter(REGISTER_PER_HOUR, HOUR);
  app.post('/oauth/register', async (c) => {
    const ip = clientIpOf(c, cfg.trustProxy);
    if (registerLimit.over(ip)) {
      c.header('Retry-After', String(HOUR / 1000));
      return oauthError(c, 429, 'rate_limited', `At most ${REGISTER_PER_HOUR} registrations per hour from one address`);
    }
    registerLimit.hit(ip);
    // The only non-strict body in the API, on purpose: RFC 7591 section 2 says a server ignores client metadata it
    // does not understand, and real clients send plenty (logo_uri, contacts, software_id). The schema strips them.
    const parsed = OAuthClientMetadataSchema.safeParse(await c.req.json().catch(() => undefined));
    if (!parsed.success) return oauthError(c, 400, 'invalid_client_metadata', 'Body must be JSON client metadata with redirect_uris');
    const m = parsed.data;
    if (!m.redirect_uris.length || m.redirect_uris.length > 10) return oauthError(c, 400, 'invalid_redirect_uri', 'Give 1 to 10 redirect_uris');
    const bad = m.redirect_uris.find((u) => !redirectUriOk(u));
    if (bad !== undefined) return oauthError(c, 400, 'invalid_redirect_uri', `Redirect URIs must be https, or http on 127.0.0.1, [::1] or localhost, without a fragment: ${bad.slice(0, 200)}`);
    const method = m.token_endpoint_auth_method ?? 'none';
    if (method !== 'none' && method !== 'client_secret_post') return oauthError(c, 400, 'invalid_client_metadata', 'token_endpoint_auth_method must be none or client_secret_post');
    if (m.grant_types && m.grant_types.some((g) => g !== 'authorization_code' && g !== 'refresh_token')) return oauthError(c, 400, 'invalid_client_metadata', 'grant_types: authorization_code and refresh_token only');
    if (m.response_types && m.response_types.some((r) => r !== 'code')) return oauthError(c, 400, 'invalid_client_metadata', 'response_types: code only');
    const name = (m.client_name ?? '').trim() || 'MCP client';
    if (name.length > 100) return oauthError(c, 400, 'invalid_client_metadata', 'client_name is longer than 100 characters');
    if (m.client_uri !== undefined && (!m.client_uri.startsWith('https://') || m.client_uri.length > 500)) return oauthError(c, 400, 'invalid_client_metadata', 'client_uri must be an https URL');
    const clientId = `wcc_${newToken()}`;
    const secret = method === 'client_secret_post' ? `wcs_${newToken()}` : undefined;
    const [row] = await sql<{ created_at: Date }[]>`
      insert into oauth_clients (client_id, client_secret_hash, name, redirect_uris, client_uri, token_endpoint_auth_method)
      values (${clientId}, ${secret ? hashKey(secret) : null}, ${name}, ${m.redirect_uris}, ${m.client_uri ?? null}, ${method})
      returning created_at`;
    c.header('Cache-Control', 'no-store');
    return c.json({
      client_id: clientId, ...(secret ? { client_secret: secret, client_secret_expires_at: 0 } : {}),
      client_id_issued_at: Math.floor(row!.created_at.getTime() / 1000),
      client_name: name, redirect_uris: m.redirect_uris, token_endpoint_auth_method: method,
      grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'],
      ...(m.client_uri ? { client_uri: m.client_uri } : {}), scope: SCOPES.join(' '),
    }, 201);
  });

  // ---------- authorize ----------
  const checkAuthorize = async (p: Record<string, string | undefined>): Promise<Checked> => {
    const client = await findClient(sql, p.client_id);
    if (!client) return { ok: false, page: 'err_client' };
    // Exact match against a registered URI; it may be left out only when the client registered exactly one.
    const redirectUri = p.redirect_uri ?? (client.redirect_uris.length === 1 ? client.redirect_uris[0] : undefined);
    if (!redirectUri || !client.redirect_uris.includes(redirectUri)) return { ok: false, page: 'err_redirect' };
    const state = p.state;
    const fail = (error: string, description: string) => ({ ok: false as const, redirect: back(redirectUri, { error, error_description: description, state: state && state.length <= 500 ? state : undefined }) });
    if (state !== undefined && state.length > 500) return fail('invalid_request', 'state is longer than 500 characters');
    if (p.response_type !== 'code') return fail('unsupported_response_type', 'response_type must be code');
    if (p.code_challenge_method !== 'S256') return fail('invalid_request', 'PKCE is required with code_challenge_method S256');
    if (!p.code_challenge || !CHALLENGE.test(p.code_challenge)) return fail('invalid_request', 'code_challenge must be a base64url SHA-256 (43 characters)');
    if (p.resource !== undefined && !resources.has(p.resource)) return fail('invalid_target', `resource must be ${pub}/mcp`);
    const scopeParam = (p.scope ?? '').trim();
    const asked = scopeParam.split(/\s+/).filter(isScope);
    if (scopeParam && !asked.length) return fail('invalid_scope', 'scope must contain read, write or admin');
    return { ok: true, req: { client, redirectUri, challenge: p.code_challenge, state, resource: p.resource, scopeParam, requested: asked.length ? topScope(asked) : 'admin' } };
  };

  const nav = (c: Context, s?: Session): Nav => {
    const lang = langOf(c);
    return { lang, t: hostCopyFor(lang), csrf: csrfToken(c), back: '/app', tenantName: s?.tenantName, hideLang: true };
  };
  const errorPage = (c: Context, key: keyof OAuthCopy, status: 400 | 403 = 400) => {
    const oc = oauthCopyFor(langOf(c));
    return sendOAuthPage(c, cfg.livekitUrl, messagePage(nav(c), oc.err_title, oc[key], { href: '/app', label: oc.back_app }), status);
  };
  const loginFirst = (c: Context, req: AuthReq, returnTo: string) => {
    if (returnTo.length <= 4000) setCookie(c, OAUTH_RETURN_COOKIE, returnTo, { httpOnly: true, secure: true, sameSite: 'Lax', path: '/', maxAge: RETURN_TTL_S });
    return sendOAuthPage(c, cfg.livekitUrl, loginFirstPage(nav(c), oauthCopyFor(langOf(c)), req.client.name, !!cfg.oauthSignup && !!cfg.stripe));
  };
  // Sessions are admin (PLAN.md 0.9): the choice is capped at what the client asked for.
  const allowedScopes = (req: AuthReq) => SCOPES.filter((s) => scopeAtLeast(req.requested, s));
  const consent = (c: Context, s: Session, req: AuthReq, selected: Scope, error?: string) => {
    const oc = oauthCopyFor(langOf(c));
    const allowed = allowedScopes(req);
    const hidden: Record<string, string> = {
      response_type: 'code', client_id: req.client.client_id, redirect_uri: req.redirectUri, code_challenge: req.challenge,
      code_challenge_method: 'S256', requested_scope: req.scopeParam,
      ...(req.state !== undefined ? { state: req.state } : {}), ...(req.resource !== undefined ? { resource: req.resource } : {}),
    };
    const redirectHost = new URL(req.redirectUri).host;
    return sendOAuthPage(c, cfg.livekitUrl, consentPage(nav(c, s), oc, {
      client: req.client.name, account: s.tenantName, mode: s.keyMode, redirectHost,
      unverified: KNOWN_REDIRECT_HOSTS.has(new URL(req.redirectUri).hostname) ? undefined : { registered: req.client.created_at.toISOString().slice(0, 10) },
      clientHost: req.client.client_uri ? new URL(req.client.client_uri).host : undefined,
      scopes: allowed, selected: allowed.includes(selected) ? selected : allowed.at(-1)!, hidden, error,
    }), error ? 400 : 200, req.redirectUri);
  };

  app.get('/oauth/authorize', async (c) => {
    const q = c.req.query();
    const checked = await checkAuthorize(q);
    if (!checked.ok) return 'page' in checked ? errorPage(c, checked.page) : c.redirect(checked.redirect, 302);
    const s = await currentSession(c, sql, now());
    const u = new URL(c.req.url);
    if (!s) return loginFirst(c, checked.req, u.pathname + u.search);
    // No scope asked: preselect write, the level most agents need; admin stays a deliberate choice.
    return consent(c, s, checked.req, q.scope ? checked.req.requested : 'write');
  });

  app.post('/oauth/authorize', async (c) => {
    const f = await c.req.parseBody();
    const field = (k: string) => str(f[k]);
    if (!sameOrigin(c, cfg.publicUrl) || !csrfValid(c, field('_csrf'))) return errorPage(c, 'err_csrf', 403);
    const params = {
      client_id: field('client_id'), redirect_uri: field('redirect_uri'), response_type: field('response_type'),
      code_challenge: field('code_challenge'), code_challenge_method: field('code_challenge_method'),
      state: typeof f.state === 'string' ? f.state : undefined, resource: field('resource'), scope: field('requested_scope'),
    };
    const checked = await checkAuthorize(params);
    if (!checked.ok) return 'page' in checked ? errorPage(c, checked.page) : c.redirect(checked.redirect, 303);
    const req = checked.req;
    const s = await currentSession(c, sql, now());
    if (!s) {
      const qs = new URLSearchParams(Object.entries(params).filter((e): e is [string, string] => e[1] !== undefined));
      return loginFirst(c, req, `/oauth/authorize?${qs}`);
    }
    if (field('decision') !== 'allow') return c.redirect(back(req.redirectUri, { error: 'access_denied', error_description: 'The user denied access', state: req.state }), 303);
    const chosen = field('scope');
    if (!isScope(chosen) || !allowedScopes(req).includes(chosen)) return consent(c, s, req, req.requested, oauthCopyFor(langOf(c)).err_scope);
    const code = newToken();
    await sql`
      insert into oauth_codes (code_hash, client_id, tenant_id, mode, scope, redirect_uri, code_challenge, resource, expires_at)
      values (${hashKey(code)}, ${req.client.id}, ${s.tenantId}, ${s.keyMode}, ${chosen}, ${req.redirectUri}, ${req.challenge},
              ${req.resource ?? null}, ${new Date(now().getTime() + CODE_TTL_MS)})`;
    await auditOAuth(sql, { tenantId: s.tenantId, event: 'oauth_grant', actor: 'session', oauthClientId: req.client.id, path: '/oauth/authorize', status: 303, ip: clientIpOf(c, cfg.trustProxy) });
    return c.redirect(back(req.redirectUri, { code, state: req.state }), 303);
  });

  // ---------- token ----------
  /** Client authentication for token and revoke: public clients by client_id, confidential ones by client_secret_post. */
  const authClient = async (c: Context, f: Record<string, unknown>): Promise<ClientRow | Response> => {
    const cl = await findClient(sql, str(f.client_id));
    if (!cl) return oauthError(c, 401, 'invalid_client', 'Unknown client_id');
    if (cl.token_endpoint_auth_method === 'client_secret_post') {
      const secret = str(f.client_secret);
      if (!secret || !cl.client_secret_hash || !sameHash(hashKey(secret), cl.client_secret_hash)) return oauthError(c, 401, 'invalid_client', 'Client authentication failed');
    }
    return cl;
  };
  const tenantOk = async (tx: Q, tenantId: string) =>
    (await tx`select 1 from tenants where id = ${tenantId} and billing_status in ${tx(APP_LOGIN_STATUSES)} and deletion_requested_at is null`).length > 0;

  /** Mints the access key and a refresh token (new family unless given). */
  const issue = async (tx: Q, cl: ClientRow, g: { tenantId: string; mode: 'live' | 'test'; scope: Scope; family: string; resource: string | null }) => {
    const at = now();
    const key = mintKey(g.mode);
    const [k] = await tx<{ id: string }[]>`
      insert into api_keys (tenant_id, mode, key_hash, key_hint, label, scope, expires_at, oauth_client_id)
      values (${g.tenantId}, ${g.mode}, ${hashKey(key)}, ${key.slice(-4)}, ${`OAuth: ${cl.name}`.slice(0, 100)}, ${g.scope},
              ${new Date(at.getTime() + ACCESS_TTL_S * 1000)}, ${cl.id})
      returning id`;
    const refresh = `wcr_${newToken()}`;
    await tx`
      insert into oauth_refresh_tokens (token_hash, family, client_id, tenant_id, api_key_id, scope, mode, resource, expires_at, created_at)
      values (${hashKey(refresh)}, ${g.family}, ${cl.id}, ${g.tenantId}, ${k!.id}, ${g.scope}, ${g.mode}, ${g.resource},
              ${new Date(at.getTime() + REFRESH_TTL_MS)}, ${at})`;
    await tx`update oauth_clients set last_used_at = ${at} where id = ${cl.id}`;
    return { keyId: k!.id, body: { access_token: key, token_type: 'Bearer', expires_in: ACCESS_TTL_S, refresh_token: refresh, scope: g.scope } };
  };

  app.post('/oauth/token', async (c) => {
    const f = await c.req.parseBody().catch(() => ({} as Record<string, unknown>));
    const grant = str(f.grant_type);
    if (grant !== 'authorization_code' && grant !== 'refresh_token') return oauthError(c, 400, grant ? 'unsupported_grant_type' : 'invalid_request', 'grant_type must be authorization_code or refresh_token (form body)');
    const cl = await authClient(c, f);
    if (cl instanceof Response) return cl;
    const at = now();

    if (grant === 'authorization_code') {
      const code = str(f.code), verifier = str(f.code_verifier), redirectUri = str(f.redirect_uri);
      if (!code || !verifier) return oauthError(c, 400, 'invalid_request', 'code and code_verifier are required');
      if (!VERIFIER.test(verifier)) return oauthError(c, 400, 'invalid_request', 'code_verifier must be 43 to 128 unreserved characters');
      const resource = str(f.resource);
      if (resource !== undefined && !resources.has(resource)) return oauthError(c, 400, 'invalid_target', `resource must be ${pub}/mcp`);
      type CodeRow = { tenant_id: string; mode: 'live' | 'test'; scope: Scope; redirect_uri: string; code_challenge: string; resource: string | null; expires_at: Date; used_at: Date | null; family: string | null };
      const out = await sql.begin(async (tx) => {
        // Only the client the code was issued to can spend it, so a stolen code cannot be burned by another client.
        const [row] = await tx<CodeRow[]>`
          select tenant_id, mode, scope, redirect_uri, code_challenge, resource, expires_at, used_at, family
          from oauth_codes where code_hash = ${hashKey(code)} and client_id = ${cl.id} for update`;
        if (!row) return { fail: 'The code is invalid, expired, already used or for another client' };
        // A code coming back means it leaked: revoke what its first exchange issued (RFC 6749 section 4.1.2).
        if (row.used_at) {
          if (row.family) await revokeFamily(tx, row.family, at);
          return { fail: 'The code is invalid, expired, already used or for another client', reused: row.family ? row.tenant_id : undefined };
        }
        // Single use: the code is spent here whatever happens next (the transaction commits), so a failed try cannot be repeated.
        await tx`update oauth_codes set used_at = ${at} where code_hash = ${hashKey(code)}`;
        if (row.expires_at.getTime() <= at.getTime()) return { fail: 'The code is invalid, expired, already used or for another client' };
        if (redirectUri !== undefined && redirectUri !== row.redirect_uri) return { fail: 'redirect_uri does not match the authorization request' };
        if (resource !== undefined && row.resource !== null && resource !== row.resource) return { fail: 'resource does not match the authorization request', error: 'invalid_target' };
        if (!sameHash(s256(verifier), row.code_challenge)) return { fail: 'code_verifier does not match the code_challenge' };
        if (!(await tenantOk(tx, row.tenant_id))) return { fail: 'The account can no longer be used' };
        const family = randomUUID();
        const issued = await issue(tx, cl, { tenantId: row.tenant_id, mode: row.mode, scope: row.scope, family, resource: row.resource ?? resource ?? null });
        await tx`update oauth_codes set family = ${family} where code_hash = ${hashKey(code)}`;
        return { issued, tenantId: row.tenant_id };
      });
      if ('fail' in out) {
        if (out.reused) await auditOAuth(sql, { tenantId: out.reused, event: 'oauth_code_reuse', actor: 'oauth', oauthClientId: cl.id, path: '/oauth/token', status: 400, ip: clientIpOf(c, cfg.trustProxy) });
        return oauthError(c, 400, out.error ?? 'invalid_grant', out.fail!);
      }
      await auditOAuth(sql, { tenantId: out.tenantId, event: 'oauth_token', actor: 'oauth', oauthClientId: cl.id, keyId: out.issued.keyId, path: '/oauth/token', status: 200, ip: clientIpOf(c, cfg.trustProxy) });
      c.header('Cache-Control', 'no-store');
      return c.json(out.issued.body);
    }

    const token = str(f.refresh_token);
    if (!token) return oauthError(c, 400, 'invalid_request', 'refresh_token is required');
    const narrowed = str(f.scope)?.split(/\s+/).filter(isScope);
    const resource = str(f.resource);
    let reusedTenant: string | undefined;
    const out = await sql.begin(async (tx) => {
      const [rt] = await tx<{ family: string; client_id: string; tenant_id: string; api_key_id: string | null; scope: Scope; mode: 'live' | 'test'; resource: string | null; expires_at: Date; used_at: Date | null; revoked_at: Date | null }[]>`
        select family, client_id, tenant_id, api_key_id, scope, mode, resource, expires_at, used_at, revoked_at
        from oauth_refresh_tokens where token_hash = ${hashKey(token)} for update`;
      if (!rt || rt.client_id !== cl.id || rt.revoked_at) return 'invalid' as const;
      // A used refresh token coming back means it leaked (or the client is broken): end the whole grant.
      if (rt.used_at) {
        await revokeFamily(tx, rt.family, at);
        reusedTenant = rt.tenant_id;
        return 'reused' as const;
      }
      // RFC 8707: the grant keeps its resource; a refresh cannot move it to another one.
      if (resource !== undefined && resource !== (rt.resource ?? resource)) return 'target' as const;
      if (rt.expires_at.getTime() <= at.getTime() || !(await tenantOk(tx, rt.tenant_id))) return 'invalid' as const;
      const scope = narrowed?.length ? topScope(narrowed) : rt.scope;
      if (!scopeAtLeast(rt.scope, scope)) return 'scope' as const;
      await tx`update oauth_refresh_tokens set used_at = ${at} where token_hash = ${hashKey(token)}`;
      if (rt.api_key_id) await tx`update api_keys set revoked_at = coalesce(revoked_at, ${at}) where id = ${rt.api_key_id}`;
      return (await issue(tx, cl, { tenantId: rt.tenant_id, mode: rt.mode, scope, family: rt.family, resource: rt.resource })).body;
    });
    if (reusedTenant) await auditOAuth(sql, { tenantId: reusedTenant, event: 'oauth_refresh_reuse', actor: 'oauth', oauthClientId: cl.id, path: '/oauth/token', status: 400, ip: clientIpOf(c, cfg.trustProxy) });
    if (out === 'scope') return oauthError(c, 400, 'invalid_scope', 'A refresh cannot widen the granted scope');
    if (out === 'target') return oauthError(c, 400, 'invalid_target', 'resource does not match the grant');
    if (typeof out === 'string') return oauthError(c, 400, 'invalid_grant', out === 'reused' ? 'Refresh token was already used; the grant is revoked' : 'The refresh token is invalid or expired');
    c.header('Cache-Control', 'no-store');
    return c.json(out);
  });

  // ---------- RFC 7009 revocation ----------
  app.post('/oauth/revoke', async (c) => {
    const f = await c.req.parseBody().catch(() => ({} as Record<string, unknown>));
    const cl = await authClient(c, f);
    if (cl instanceof Response) return cl;
    const token = str(f.token);
    if (!token) return oauthError(c, 400, 'invalid_request', 'token is required');
    const at = now();
    let tenantId: string | undefined;
    if (/^wc_(live|test)_/.test(token)) {
      const [k] = await sql<{ tenant_id: string }[]>`update api_keys set revoked_at = coalesce(revoked_at, ${at})
        where key_hash = ${hashKey(token)} and oauth_client_id = ${cl.id} returning tenant_id`;
      tenantId = k?.tenant_id;
    } else {
      // A refresh token ends its whole grant: every refresh token of the family and the keys minted from it.
      const [rt] = await sql<{ family: string; tenant_id: string }[]>`select family, tenant_id from oauth_refresh_tokens where token_hash = ${hashKey(token)} and client_id = ${cl.id}`;
      if (rt) await sql.begin((tx) => revokeFamily(tx, rt.family, at));
      tenantId = rt?.tenant_id;
    }
    if (tenantId) await auditOAuth(sql, { tenantId, event: 'oauth_revoke', actor: 'oauth', oauthClientId: cl.id, path: '/oauth/revoke', status: 200, ip: clientIpOf(c, cfg.trustProxy) });
    // Unknown or foreign tokens get the same 200 (RFC 7009 section 2.2).
    c.header('Cache-Control', 'no-store');
    return c.body(null, 200);
  });
}

async function revokeFamily(tx: Q, family: string, at: Date) {
  await tx`update api_keys set revoked_at = coalesce(revoked_at, ${at})
           where id in (select api_key_id from oauth_refresh_tokens where family = ${family} and api_key_id is not null)`;
  await tx`update oauth_refresh_tokens set revoked_at = coalesce(revoked_at, ${at}) where family = ${family}`;
}

/** GET/DELETE /v1/oauth/connections: the apps with an active grant on this tenant (admin). */
function registerConnections(app: Hono<Env>, { sql, now }: AgenticCtx) {
  // src/safety.ts enforces ROUTE_SCOPES too; this keeps the credential surface closed on its own.
  const adminOnly = (c: Context<Env>) =>
    scopeAtLeast(c.var.scope ?? 'admin', 'admin') ? undefined : err(c, 403, 'insufficient_scope', 'This needs an admin key', { required: 'admin' });

  app.get('/v1/oauth/connections', async (c) => {
    const denied = adminOnly(c);
    if (denied) return denied;
    const t = c.var.tenantId;
    const rows = await sql<{ id: string; client_id: string; name: string; client_uri: string | null; scopes: Scope[]; modes: ('live' | 'test')[]; grants: number; connected_at: Date }[]>`
      with active as (
        select client_id, family, scope, mode from oauth_refresh_tokens
        where tenant_id = ${t} and revoked_at is null and used_at is null and expires_at > ${now()}
      ), started as (
        select family, min(created_at) as at from oauth_refresh_tokens
        where tenant_id = ${t} and family in (select family from active) group by family
      )
      select c.id, c.client_id, c.name, c.client_uri, array_agg(distinct a.scope) as scopes, array_agg(distinct a.mode) as modes,
             count(*)::int as grants, min(s.at) as connected_at
      from active a join started s on s.family = a.family join oauth_clients c on c.id = a.client_id
      group by c.id order by min(s.at), c.client_id`;
    const used = await sql<{ oauth_client_id: string; last_used_at: Date | null }[]>`
      select oauth_client_id, max(last_used_at) as last_used_at from api_keys
      where tenant_id = ${t} and oauth_client_id is not null group by oauth_client_id`;
    const lastUsed = new Map(used.map((u) => [u.oauth_client_id, u.last_used_at]));
    return c.json({
      data: rows.map((r) => ({
        client_id: r.client_id, name: r.name, client_uri: r.client_uri, scope: topScope(r.scopes), modes: [...r.modes].sort(),
        grants: r.grants, connected_at: r.connected_at, last_used_at: lastUsed.get(r.id) ?? null,
      })),
    });
  });

  app.delete('/v1/oauth/connections/:client_id', async (c) => {
    const denied = adminOnly(c);
    if (denied) return denied;
    const t = c.var.tenantId, at = now();
    const cl = await findClient(sql, c.req.param('client_id'));
    const [had] = cl ? await sql`select 1 from oauth_refresh_tokens where tenant_id = ${t} and client_id = ${cl.id} limit 1` : [];
    if (!cl || !had) return err(c, 404, 'not_found', 'No connection with this client_id');
    const tokens = await sql`update oauth_refresh_tokens set revoked_at = ${at} where tenant_id = ${t} and client_id = ${cl.id} and revoked_at is null returning 1`;
    const keys = await sql`update api_keys set revoked_at = ${at} where tenant_id = ${t} and oauth_client_id = ${cl.id} and revoked_at is null returning 1`;
    return c.json({ client_id: cl.client_id, revoked_refresh_tokens: tokens.length, revoked_keys: keys.length });
  });
}
