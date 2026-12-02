import type { Context } from 'hono';
import { getCookie, setCookie } from 'hono/cookie';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Sql } from './db.js';
import { hashKey } from './keys.js';
import { LOGIN_TTL_MS } from './mail.js';
import { APP_LOGIN_STATUSES } from './plans.js';

// Host app auth: magic links and API-key login create a browser session. Only hashes are stored.

export const SESSION_COOKIE = '__Host-wc_session';
export const CSRF_COOKIE = '__Host-wc_csrf'; // pre-login forms (login, magic-link confirm)
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export const newToken = () => randomBytes(32).toString('base64url');
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
export const isToken = (t: string | undefined): t is string => !!t && TOKEN.test(t);

/** Single-use magic-link token for a tenant. Returns the plaintext (it goes into the mail, never into a table). */
export async function createLoginToken(sql: Sql, tenantId: string, now: Date) {
  const token = newToken();
  await sql`insert into app_login_tokens (token_hash, tenant_id, expires_at)
            values (${hashKey(token)}, ${tenantId}, ${new Date(now.getTime() + LOGIN_TTL_MS)})`;
  return token;
}

export type TokenState = { ok: true; tenantId: string } | { ok: false; reason: 'invalid' | 'expired' | 'used' };

/** Looks at a magic-link token without using it (the GET confirm page). */
export async function peekLoginToken(sql: Sql, token: string, now: Date): Promise<TokenState> {
  if (!isToken(token)) return { ok: false, reason: 'invalid' };
  const [t] = await sql<{ tenant_id: string; expires_at: Date; used_at: Date | null }[]>`
    select tenant_id, expires_at, used_at from app_login_tokens where token_hash = ${hashKey(token)}`;
  if (!t) return { ok: false, reason: 'invalid' };
  if (t.used_at) return { ok: false, reason: 'used' };
  if (t.expires_at.getTime() <= now.getTime()) return { ok: false, reason: 'expired' };
  return { ok: true, tenantId: t.tenant_id };
}

/** Uses a magic-link token: one atomic update, so two clicks at once cannot both log in. */
export async function consumeLoginToken(sql: Sql, token: string, now: Date): Promise<TokenState> {
  if (!isToken(token)) return { ok: false, reason: 'invalid' };
  const [t] = await sql<{ tenant_id: string }[]>`
    update app_login_tokens set used_at = ${now}
    where token_hash = ${hashKey(token)} and used_at is null and expires_at > ${now} returning tenant_id`;
  if (t) {
    // Other open links for this tenant are now pointless; close them so a forwarded old mail cannot be used.
    await sql`update app_login_tokens set used_at = ${now} where tenant_id = ${t.tenant_id} and used_at is null`;
    return { ok: true, tenantId: t.tenant_id };
  }
  const peek = await peekLoginToken(sql, token, now);
  return peek.ok ? { ok: false, reason: 'used' } : peek;
}

const cookieOpts = (maxAgeS: number) => ({ httpOnly: true, secure: true, sameSite: 'Lax' as const, path: '/', maxAge: maxAgeS });

/**
 * New session for a tenant; sets the cookie. The session in the incoming cookie, if any, is revoked first, so it does
 * not stay valid in the database. apiKeyId: the key used to log in; the session ends when that key is revoked.
 */
export async function startSession(c: Context, sql: Sql, tenantId: string, via: 'magic_link' | 'api_key' | 'claim', now: Date, apiKeyId?: string) {
  const old = getCookie(c, SESSION_COOKIE);
  if (isToken(old)) await sql`update app_sessions set revoked_at = ${now} where token_hash = ${hashKey(old)} and revoked_at is null`;
  const token = newToken();
  await sql`insert into app_sessions (token_hash, tenant_id, via, api_key_id, created_at, expires_at)
            values (${hashKey(token)}, ${tenantId}, ${via}, ${apiKeyId ?? null}, ${now}, ${new Date(now.getTime() + SESSION_TTL_MS)})`;
  setCookie(c, SESSION_COOKIE, token, cookieOpts(SESSION_TTL_MS / 1000));
  return token;
}

export interface Session {
  tokenHash: string; tenantId: string; tenantName: string; plan: string | null; billingStatus: string; email: string | null;
  /** Mode of the /v1 calls this session makes: the login key's mode, or live for a magic link or claim (it proves the mailbox or the checkout). */
  keyMode: 'live' | 'test';
  /** When this login happened: deleting the account needs a recent one (src/host.ts). */
  loggedInAt: Date;
}

/**
 * The logged-in tenant, or undefined. Canceled and refunded accounts have no session (their keys are revoked too),
 * and neither has a session started with a key that is revoked since.
 */
export async function currentSession(c: Context, sql: Sql, now: Date): Promise<Session | undefined> {
  const token = getCookie(c, SESSION_COOKIE);
  if (!isToken(token)) return undefined;
  const [s] = await sql<{ token_hash: string; tenant_id: string; name: string; plan: string | null; billing_status: string; billing_email: string | null; via: string; key_mode: 'live' | 'test' | null; created_at: Date }[]>`
    select s.created_at, s.token_hash, s.tenant_id, t.name, t.plan, t.billing_status, t.billing_email, s.via, k.mode as key_mode
    from app_sessions s join tenants t on t.id = s.tenant_id left join api_keys k on k.id = s.api_key_id
    where s.token_hash = ${hashKey(token)} and s.revoked_at is null and s.expires_at > ${now}
      and t.billing_status in ${sql(APP_LOGIN_STATUSES)} and t.deletion_requested_at is null and (s.api_key_id is null or k.revoked_at is null)`;
  return s && { tokenHash: s.token_hash, tenantId: s.tenant_id, tenantName: s.name, plan: s.plan, billingStatus: s.billing_status, email: s.billing_email,
    keyMode: s.via === 'api_key' ? s.key_mode ?? 'test' : 'live', loggedInAt: s.created_at };
}

/** Log out everywhere: every open session of the tenant, this browser's included. */
export async function endAllSessions(c: Context, sql: Sql, tenantId: string, now: Date) {
  await sql`update app_sessions set revoked_at = ${now} where tenant_id = ${tenantId} and revoked_at is null`;
  setCookie(c, SESSION_COOKIE, '', cookieOpts(0));
}

export async function endSession(c: Context, sql: Sql, now: Date) {
  const token = getCookie(c, SESSION_COOKIE);
  if (isToken(token)) await sql`update app_sessions set revoked_at = ${now} where token_hash = ${hashKey(token)} and revoked_at is null`;
  setCookie(c, SESSION_COOKIE, '', cookieOpts(0));
}

// ---------- CSRF: same-origin check plus a token ----------
// Logged in: the token is derived from the session cookie (sha256), so nothing extra is stored.
// Before login: double-submit with a random __Host- cookie.

const derive = (sessionToken: string) => createHash('sha256').update(`wc-csrf:${sessionToken}`).digest('base64url');

/** Token for forms and fetch headers on this request. Sets the pre-login cookie when there is none yet. */
export function csrfToken(c: Context): string {
  const s = getCookie(c, SESSION_COOKIE);
  if (isToken(s)) return derive(s);
  let pre = getCookie(c, CSRF_COOKIE);
  if (!isToken(pre)) {
    pre = newToken();
    setCookie(c, CSRF_COOKIE, pre, cookieOpts(24 * 60 * 60));
  }
  return pre;
}
/** Token right after a new session cookie was set in this response (the request still has the old cookie). */
export const csrfForSession = derive;

const same = (a: string, b: string) => {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

/**
 * Origin must be this site. Browsers send `Origin: null` from a page with Referrer-Policy no-referrer (the magic-link
 * confirm and claim pages), even to their own origin; then, and without an Origin, only Sec-Fetch-Site: same-origin counts.
 */
export function sameOrigin(c: Context, publicUrl?: string): boolean {
  const origin = c.req.header('Origin');
  const own = new Set([new URL(c.req.url).origin, ...(publicUrl ? [new URL(publicUrl).origin] : [])]);
  if (origin && origin !== 'null') return own.has(origin);
  return c.req.header('Sec-Fetch-Site') === 'same-origin';
}

/** True when the given token matches what this request's cookies allow. */
export function csrfValid(c: Context, given: string | undefined): boolean {
  if (!given) return false;
  const s = getCookie(c, SESSION_COOKIE);
  if (isToken(s) && same(given, derive(s))) return true;
  const pre = getCookie(c, CSRF_COOKIE);
  return isToken(pre) && same(given, pre);
}
