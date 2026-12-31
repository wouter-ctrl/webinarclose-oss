import { createHmac, randomBytes } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP } from 'node:net';
import type { Hono } from 'hono';
import { z } from 'zod';
import type { AgenticCtx } from './agentic.js';
import type { Sql } from './db.js';
import { err, errorLog, invalid, parseBody, type Env } from './http.js';

/**
 * Outbound webhooks (PLAN.md section 6): GET/POST/DELETE /v1/webhooks, GET /v1/webhooks/:id/deliveries, the signer,
 * the URL guard and the delivery worker. Deliveries are created by the live_events trigger (migration 016) in the
 * same transaction as the event, so a rollback or a dry run never delivers. The payload is built from the event at
 * send time, so an erasure (cascade on live_events) removes it.
 */

/**
 * The public event types a webhook can subscribe to: a subset of live_events.type, plus attendee.summary (one per
 * registration, sent when the webinar ends; migration 025).
 */
export const WEBHOOK_EVENTS = [
  'registration.created', 'webinar.live', 'webinar.ended', 'cta.clicked', 'chat.message', 'poll.answered', 'followup.sent',
  'attendee.summary',
] as const;
/** Body format: standard (envelope with data) or ghl (one flat JSON object, for a GoHighLevel Inbound Webhook). */
export const WEBHOOK_FORMATS = ['standard', 'ghl'] as const;
export const MAX_WEBHOOKS = 10;
export const MAX_ATTEMPTS = 8;
/** Wait after failed attempt n (1-based): 1 min, 5 min, 30 min, 2 h, 6 h, 12 h, 24 h; attempt 8 failing gives up. */
export const BACKOFF_MS = [60_000, 300_000, 1_800_000, 7_200_000, 21_600_000, 43_200_000, 86_400_000];
/** Deliveries in a row that ended failed (all attempts spent) before the webhook is disabled. */
export const DISABLE_AFTER = 20;
/** A claimed row stays leased this long; a pass stops starting new sends well before it ends (see GROUP_BUDGET_MS). */
const LEASE_MS = 120_000;
const TIMEOUT_MS = 10_000;
const LOOKUP_TIMEOUT_MS = 5_000;
/** A webhook's rows are sent one after another; rows not started within this budget go back to the queue unsent. */
const GROUP_BUDGET_MS = 60_000;
/** Webhooks sent to in parallel in one pass. */
const CONCURRENCY = 8;

// Not imported from app.ts: the MCP tool definitions import this module and must stay light.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const allowPrivate = () => process.env.WC_WEBHOOKS_ALLOW_PRIVATE === '1';

// Addresses a webhook may never reach: this host, private networks, link-local (cloud metadata at 169.254.169.254 and
// fd00:ec2::254), CGNAT, multicast, documentation, benchmarking, relay and reserved ranges.
// Two lists: a BlockList also matches IPv4 addresses against IPv4-mapped IPv6 subnets such as ::ffff:0:0/96.
const blocked4 = new BlockList(), blocked6 = new BlockList();
for (const [net, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4]] as const) {
  blocked4.addSubnet(net, bits, 'ipv4');
}
// ::/96 IPv4-compatible (includes :: and ::1), ::ffff:0:0/96 IPv4-mapped, NAT64, discard, Teredo, ORCHID, documentation,
// 6to4, unique local, site-local, link-local and multicast.
for (const [net, bits] of [['::', 96], ['::ffff:0:0', 96], ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['100::', 64],
  ['2001::', 32], ['2001:10::', 28], ['2001:20::', 28], ['2001:db8::', 32], ['2002::', 16], ['fc00::', 7], ['fec0::', 10],
  ['fe80::', 10], ['ff00::', 8]] as const) {
  blocked6.addSubnet(net, bits, 'ipv6');
}

/** True for an address in a private, loopback, link-local or reserved range (IPv4-mapped IPv6 checked as IPv4). */
export function isPrivateAddress(ip: string): boolean {
  const bare = ip.replace(/^\[|\]$/g, '').replace(/%.*$/, '');
  if (/^::ffff:\d+\.\d+\.\d+\.\d+$/i.test(bare)) return true; // IPv4-mapped (the hex form is in ::ffff:0:0/96)
  const v = isIP(bare);
  return v === 4 ? blocked4.check(bare, 'ipv4') : v === 6 ? blocked6.check(bare, 'ipv6') : true;
}

/**
 * Why a webhook URL is refused, or null when it is fine: https only, no credentials in the URL, and (unless
 * WC_WEBHOOKS_ALLOW_PRIVATE=1 for self-hosters) no IP literal, localhost or internal-looking host names.
 */
export function urlProblem(raw: string): string | null {
  let u: URL;
  try { u = new URL(raw); } catch { return 'url is not a valid URL'; }
  if (u.protocol !== 'https:') return 'url must start with https://';
  if (u.username || u.password) return 'url must not contain a user name or password';
  if (allowPrivate()) return null;
  const host = u.hostname.toLowerCase().replace(/\.$/, '');
  if (host.startsWith('[') || isIP(host)) return 'url must use a host name, not an IP address';
  if (!host.includes('.') || host === 'localhost' || /\.(localhost|local|internal|lan|home|arpa)$/.test(host)) {
    return 'url must be a public host name';
  }
  return null;
}

/** A webhook URL cut to its origin (scheme, host, port), for callers below admin scope. */
export const redactUrl = (raw: string) => { try { return new URL(raw).origin; } catch { return ''; } };

/** Resolves a host to its addresses (send-time guard against names that point at private networks). */
export type Lookup = (host: string) => Promise<string[]>;
export const dnsLookup: Lookup = async (host) => (await lookup(host, { all: true, verbatim: true })).map((a) => a.address);

/** The Webinarclose-Signature header value: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>. */
export function sign(secret: string, body: string, at: Date): string {
  const t = Math.floor(at.getTime() / 1000);
  return `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${body}`).digest('hex')}`;
}

const createSchema = z.object({
  url: z.string().trim().max(500),
  events: z.array(z.enum(WEBHOOK_EVENTS)).min(1).max(WEBHOOK_EVENTS.length)
    .refine((e) => new Set(e).size === e.length, 'events must not repeat'),
  description: z.string().trim().max(200).optional(),
  format: z.enum(WEBHOOK_FORMATS).optional(),
}).strict().refine((b) => b.format !== 'ghl' || (b.events.length === 1 && b.events[0] === 'attendee.summary'),
  { message: 'format ghl sends only attendee.summary: use events ["attendee.summary"]', path: ['format'] });

const pageQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).optional(),
  cursor: z.string().regex(/^[1-9]\d{0,18}$/).optional(),
}).strict();

const HOOK_COLS = 'id, url, events, format, description, active, disabled_at, consecutive_failures, created_at';
// ids as text in both the plain query and json_agg (bigint would be a string in one and a number in the other)
const DELIVERY_COLS = `d.id::text as id, d.event_id::text as event_id,
  case when d.registration_id is null then e.type else 'attendee.summary' end as event_type, d.registration_id, d.status, d.attempts,
  case when d.status = 'pending' then d.next_attempt_at end as next_attempt_at, d.last_status, d.last_error, d.delivered_at, d.created_at`;

export function registerWebhooks(app: Hono<Env>, ctx: AgenticCtx): void {
  const { sql } = ctx;

  app.get('/v1/webhooks', async (c) => {
    const hooks = await sql`
      select ${sql.unsafe(HOOK_COLS)},
        coalesce((select json_agg(x order by x.id::bigint desc) from (
          select ${sql.unsafe(DELIVERY_COLS)} from webhook_deliveries d join live_events e on e.id = d.event_id
          where d.webhook_id = h.id and d.tenant_id = ${c.var.tenantId} order by d.id desc limit 10) x), '[]') as recent_deliveries
      from webhooks h where h.tenant_id = ${c.var.tenantId} order by h.created_at, h.id`;
    // Receivers often put a token in the path or query: only admin callers see the full URL.
    return c.json({ data: c.var.scope === 'admin' ? hooks : hooks.map((h) => ({ ...h, url: redactUrl(h.url as string), url_redacted: true })) });
  });

  app.post('/v1/webhooks', async (c) => {
    const body = await parseBody(c, createSchema);
    if (!body.ok) return body.res;
    const b = body.data;
    const problem = urlProblem(b.url);
    if (problem) return err(c, 400, 'invalid_request', problem, { field: 'url' });
    const tenantId = c.var.tenantId;
    const secret = `whsec_${randomBytes(24).toString('base64url')}`;
    const out = await sql.begin(async (tx) => {
      await tx`select pg_advisory_xact_lock(hashtext(${`webhooks:${tenantId}`}))`;
      const [count] = await tx<{ n: number }[]>`select count(*)::int as n from webhooks where tenant_id = ${tenantId}`;
      if (count!.n >= MAX_WEBHOOKS) return null;
      const [h] = await tx`
        insert into webhooks (tenant_id, url, events, secret, description, format)
        values (${tenantId}, ${b.url}, ${b.events as string[]}, ${secret}, ${b.description || null}, ${b.format ?? 'standard'})
        returning ${tx.unsafe(HOOK_COLS)}`;
      return h;
    });
    if (!out) return err(c, 409, 'limit_reached', `An account can have at most ${MAX_WEBHOOKS} webhooks; delete one first`);
    // The secret is returned only here; no other response ever contains it.
    return c.json({ ...out, secret }, 201);
  });

  app.delete('/v1/webhooks/:id', async (c) => {
    const id = c.req.param('id');
    if (!UUID.test(id)) return err(c, 404, 'not_found', 'Webhook not found');
    const [h] = await sql`delete from webhooks where id = ${id} and tenant_id = ${c.var.tenantId} returning id`;
    if (!h) return err(c, 404, 'not_found', 'Webhook not found');
    return c.json({ id: h.id, deleted: true });
  });

  app.get('/v1/webhooks/:id/deliveries', async (c) => {
    const id = c.req.param('id');
    const q = pageQuery.safeParse(c.req.query());
    if (!q.success) return invalid(c, q.error);
    if (!UUID.test(id)) return err(c, 404, 'not_found', 'Webhook not found');
    const [h] = await sql`select id from webhooks where id = ${id} and tenant_id = ${c.var.tenantId}`;
    if (!h) return err(c, 404, 'not_found', 'Webhook not found');
    const limit = q.data.limit ?? 50;
    const rows = await sql`
      select ${sql.unsafe(DELIVERY_COLS)} from webhook_deliveries d join live_events e on e.id = d.event_id
      where d.webhook_id = ${id} and d.tenant_id = ${c.var.tenantId} ${q.data.cursor ? sql`and d.id < ${q.data.cursor}` : sql``}
      order by d.id desc limit ${limit + 1}`;
    const more = rows.length > limit;
    const data = rows.slice(0, limit);
    return c.json({ data, next_cursor: more ? String(data[data.length - 1]!.id) : null });
  });
}

export interface WebhookWorkerOpts {
  /** Test seam: when set, deliveries go through this fetch (no address pinning) and DNS is checked only with `lookup`. */
  fetch?: typeof fetch;
  /** Sends one delivery to the checked address. Default: pinnedPost (node:http(s) connected to that address only). */
  post?: Post;
  now?: () => Date;
  batch?: number;
  /** Resolves the host once per delivery. Default dnsLookup, or none when `fetch` or `post` is injected (tests). */
  lookup?: Lookup;
}

/** One outbound POST to `url`, connected to `address` (already checked) with the TLS SNI and Host of the URL's name. */
export type Post = (url: string, address: string | null, headers: Record<string, string>, body: string, signal: AbortSignal) => Promise<number>;

/**
 * The default Post: node:https (node:http for http URLs, only reachable with WC_WEBHOOKS_ALLOW_PRIVATE=1 in tests) whose
 * `lookup` returns only the address the worker checked, so the name is never resolved a second time (no DNS rebinding).
 * The URL's host name stays the Host header and the TLS server name. Redirects are never followed (node:http does not).
 */
export const pinnedPost: Post = (url, address, headers, body, signal) => new Promise((resolve, reject) => {
  const u = new URL(url);
  const family = address ? isIP(address) : 0;
  const req = (u.protocol === 'http:' ? httpRequest : httpsRequest)(u, {
    method: 'POST',
    agent: false,
    signal,
    headers: { ...headers, 'Content-Length': String(Buffer.byteLength(body)) },
    ...(address ? {
      lookup: ((_host: string, opts: { all?: boolean }, cb: (...a: unknown[]) => void) => {
        if (opts?.all) cb(null, [{ address, family }]);
        else cb(null, address, family);
      }) as never,
    } : {}),
  }, (res) => {
    res.resume(); // the response body is ignored
    resolve(res.statusCode ?? 0);
  });
  req.on('error', reject);
  req.end(body);
});

type Claimed = {
  id: string; webhook_id: string; attempts: number; url: string; secret: string; live: boolean; format: string;
  tenant_id: string; summary: boolean; event_id: string; type: string; webinar_id: string; registration_id: string | null; data: Record<string, unknown>; event_at: Date;
};

/** The JSON body of a delivery, built from the live event now (never stored). */
export function payload(r: Pick<Claimed, 'event_id' | 'type' | 'webinar_id' | 'registration_id' | 'data' | 'event_at'>) {
  return {
    id: `evt_${r.event_id}`,
    type: r.type,
    created_at: r.event_at.toISOString(),
    webinar_id: r.webinar_id,
    data: { ...(r.registration_id ? { registration_id: r.registration_id } : {}), ...r.data },
  };
}

const withTimeout = <T>(p: Promise<T>, ms: number): Promise<T> => {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([p, new Promise<T>((_, reject) => { timer = setTimeout(() => reject(new Error('lookup timed out')), ms); })])
    .finally(() => clearTimeout(timer));
};

/**
 * One pass: claims due deliveries (for update skip locked, 2 min lease) of tenants not marked for deletion and sends
 * them. Each webhook's rows go out in event order; up to CONCURRENCY webhooks in parallel. After a timeout or a network
 * error, and once GROUP_BUDGET_MS is spent, that webhook's remaining rows go back to the queue unsent, so one slow
 * endpoint holds up neither the others nor its own lease. Result updates only apply while the row is still ours.
 */
export async function tick(sql: Sql, opts: WebhookWorkerOpts = {}): Promise<{ delivered: number; failed: number; retried: number }> {
  const out = { delivered: 0, failed: 0, retried: 0 };
  const now = (opts.now ?? (() => new Date()))();
  const started = Date.now();
  const resolve = opts.lookup ?? (opts.fetch || opts.post ? null : dnsLookup);
  const post: Post = opts.post ?? (opts.fetch
    ? async (url, _address, headers, body, signal) => {
      const res = await opts.fetch!(url, { method: 'POST', redirect: 'manual', signal, headers, body });
      await res.body?.cancel().catch(() => {}); // the response body is ignored
      return res.status;
    }
    : pinnedPost);
  const claimed = await sql<Claimed[]>`
    with c as (
      update webhook_deliveries set attempts = attempts + 1, next_attempt_at = ${new Date(now.getTime() + LEASE_MS)}
      where id in (select d.id from webhook_deliveries d
                   where d.status = 'pending' and d.next_attempt_at <= ${now}
                     and not exists (select 1 from tenants t where t.id = d.tenant_id and t.deletion_requested_at is not null)
                   order by d.next_attempt_at limit ${opts.batch ?? 50} for update of d skip locked)
      returning id, webhook_id, event_id, registration_id, attempts)
    select c.id, c.webhook_id, c.attempts, h.url, h.secret, h.format, (h.active and h.disabled_at is null) as live,
           e.tenant_id, c.registration_id is not null as summary, e.id as event_id,
           case when c.registration_id is null then e.type else 'attendee.summary' end as type, e.webinar_id,
           coalesce(c.registration_id, e.registration_id) as registration_id, e.data, e.created_at as event_at
    from c join webhooks h on h.id = c.webhook_id join live_events e on e.id = c.event_id
    order by c.id`;

  const disabled = new Set<string>(); // auto-disabled during this pass
  const delivered = async (r: Claimed, status: number) => {
    const done = await sql`update webhook_deliveries set status = 'delivered', delivered_at = ${now}, last_status = ${status}, last_error = null
              where id = ${r.id} and attempts = ${r.attempts}`;
    if (!done.count) return;
    await sql`update webhooks set consecutive_failures = 0 where id = ${r.webhook_id}`;
    out.delivered++;
  };
  const failed = async (r: Claimed, status: number | null, error: string, giveUp = false) => {
    const dead = giveUp || r.attempts >= MAX_ATTEMPTS;
    const done = await sql`update webhook_deliveries set status = ${dead ? 'failed' : 'pending'}, last_status = ${status},
              last_error = ${error.slice(0, 300)}, next_attempt_at = ${new Date(now.getTime() + (dead ? 0 : BACKOFF_MS[r.attempts - 1]!))}
              where id = ${r.id} and attempts = ${r.attempts}`;
    if (!done.count) return;
    if (!dead) { out.retried++; return; }
    out.failed++;
    if (!r.live || disabled.has(r.webhook_id)) return;
    const [h] = await sql<{ consecutive_failures: number }[]>`
      update webhooks set consecutive_failures = consecutive_failures + 1,
        disabled_at = case when consecutive_failures + 1 >= ${DISABLE_AFTER} then ${now}::timestamptz else disabled_at end
      where id = ${r.webhook_id} returning consecutive_failures`;
    if (h && h.consecutive_failures >= DISABLE_AFTER) {
      disabled.add(r.webhook_id);
      await sql`update webhook_deliveries set status = 'failed', last_error = 'webhook disabled after repeated failures'
                where webhook_id = ${r.webhook_id} and status = 'pending'`;
    }
  };
  // Back to the queue as if never claimed (attempt not counted), due at once.
  const release = async (rows: Claimed[]) => {
    for (const r of rows) {
      await sql`update webhook_deliveries set attempts = attempts - 1, next_attempt_at = ${now}
                where id = ${r.id} and attempts = ${r.attempts} and status = 'pending'`;
    }
  };

  /** Sends one row; true when the endpoint was slow or unreachable (the rest of its rows wait for a later pass). */
  const send = async (r: Claimed): Promise<boolean> => {
    if (!r.live || disabled.has(r.webhook_id)) { await failed(r, null, 'webhook disabled', true); return false; }
    const problem = urlProblem(r.url);
    if (problem) { await failed(r, null, problem, true); return false; }
    const host = new URL(r.url).hostname.replace(/^\[|\]$/g, '');
    let address: string | null = null;
    if (resolve) {
      let addrs: string[];
      try { addrs = isIP(host) ? [host] : await withTimeout(resolve(host), LOOKUP_TIMEOUT_MS); } catch {
        await failed(r, null, `could not resolve ${host}`);
        return true;
      }
      // Every address is checked, then the connection goes to the first one only (pinned).
      if (!addrs.length || (!allowPrivate() && addrs.some(isPrivateAddress))) {
        await failed(r, null, `${host} resolves to a private address`, true);
        return false;
      }
      address = addrs[0]!;
    }
    let body: string;
    if (r.summary) {
      // Built now from the call-list scoring (lazy import: this module stays light for the MCP tool definitions).
      const { attendeeSummary } = await import('./followups.js');
      const data = await attendeeSummary(sql, r.tenant_id, r.webinar_id, r.registration_id!, now);
      if (!data) { await failed(r, null, 'registration or webinar no longer exists', true); return false; }
      const id = `evt_${r.event_id}_${r.registration_id}`;
      body = JSON.stringify(r.format === 'ghl'
        ? { event: r.type, event_id: id, ...data }
        : { ...payload({ ...r, registration_id: null, data }), id });
    } else body = JSON.stringify(payload(r));
    let status: number;
    try {
      status = await post(r.url, address, {
        'Content-Type': 'application/json',
        'User-Agent': 'Webinarclose-Webhooks/1',
        'Webinarclose-Event': r.type,
        'Webinarclose-Delivery': String(r.id),
        'Webinarclose-Signature': sign(r.secret, body, now),
      }, body, AbortSignal.timeout(TIMEOUT_MS));
    } catch (e) {
      const name = (e as Error)?.name;
      await failed(r, null, name === 'TimeoutError' || name === 'AbortError' ? 'timed out after 10 s' : `request failed: ${(e as Error)?.message ?? e}`);
      return true;
    }
    if (status >= 200 && status < 300) await delivered(r, status);
    else await failed(r, status, status >= 300 && status < 400 ? `HTTP ${status} (redirects are not followed)` : `HTTP ${status}`);
    return false;
  };

  // Deliveries of one webhook go out in event order; different webhooks in parallel, at most CONCURRENCY at a time.
  const byHook = new Map<string, Claimed[]>();
  for (const r of claimed) byHook.set(r.webhook_id, [...(byHook.get(r.webhook_id) ?? []), r]);
  const groups = [...byHook.values()];
  const worker = async () => {
    for (let rows = groups.shift(); rows; rows = groups.shift()) {
      for (let i = 0; i < rows.length; i++) {
        const r = rows[i]!;
        if (Date.now() - started > GROUP_BUDGET_MS) { await release(rows.slice(i)); break; }
        let slow = false;
        try { slow = await send(r); } catch (e) { console.error(`webhook delivery ${r.id} failed`, ...errorLog(e)); }
        if (slow) { await release(rows.slice(i + 1)); break; }
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, groups.length) }, worker));
  return out;
}

/** Runs tick every everyMs inside the API process (passes never overlap); returns a stop function. */
export function startWebhooks(sql: Sql, opts: WebhookWorkerOpts = {}, everyMs = 5000): () => void {
  let busy = false;
  const timer = setInterval(async () => {
    if (busy) return;
    busy = true;
    try { await tick(sql, opts); } catch (e) { console.error('webhook tick failed', ...errorLog(e)); } finally { busy = false; }
  }, everyMs);
  timer.unref();
  return () => clearInterval(timer);
}
