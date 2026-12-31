import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { serveStatic } from '@hono/node-server/serve-static';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { statfs } from 'node:fs/promises';
import { z } from 'zod';
import { AccessToken, EgressClient, RoomServiceClient, WebhookReceiver } from 'livekit-server-sdk';
import type { Sql } from './db.js';
import { hashKey } from './keys.js';
import { err, errorLog, internalAgent, internalKeyMode, internalTenant, parseBody, type Env } from './http.js';
import type { Actor, Scope } from './scopes.js';
import { registerBilling } from './billing.js';
import { registerEmbed } from './embed.js';
import type { StripeClient, StripeConfig } from './stripe.js';
import { rescheduleReminders, resendReceiver, resendSender, type FetchReceived, type MailConfig, type SendMail } from './mail.js';
import { pageSchema, resolveFields, validateAnswers, type WebinarRow } from './page.js';
import { registerRemoteMcp } from './mcp/http.js';
import { registerApiKeys } from './api-keys.js';
import { registerHostApp } from './host.js';
import { recordWatched, registerFunnel, trackReg } from './funnel.js';
import { endWebinar, roomName } from './live.js';
import { DEFAULT_MAX_CONCURRENT_VIEWERS, PLAN_MAX_VIEWERS, PLANS, billingOk, maxViewersFor, type Plan } from './plans.js';
import { registerResendWebhook } from './suppressions.js';

import { apiRoot, notFoundResponse } from './errors.js';
import { gdprWrite, registerGdpr } from './gdpr.js';
import { PII_KEYS } from './retention.js';
import { registerAgentic, type AgenticCtx } from './agentic.js';
import type { AgentConfig } from './agent.js';
import { registerAgentSafety } from './safety.js';
import { kickPresenter, presenterRevoked, registerPresenters } from './presenters.js';
import { dryRunEgress, dryRunFetch, dryRunRooms, dryRunSend, dryRunSql, dryRunStorage } from './dryrun.js';
import {
  afterCreated, badCursor, cursorField, decodeCursor, encodeCursor, isKnownRegistration, lockApiRegistrations, parseQuery,
  registrationInput, upsertApiRegistration,
} from './registrants.js';

import { applyEgressInfo, registerReplays, startRecording, stopRecordings, type Egress } from './replays.js';
import { storageClient, type Storage, type StorageConfig } from './storage.js';
import { registerRecordingDownload } from './recording-download.js';

export { roomName };

export interface Config {
  livekitUrl: string; // ws(s) URL handed to clients
  livekitApiKey: string;
  livekitApiSecret: string;
  stripe?: StripeConfig; // billing routes answer 503 when unset (self-hosted installs)
  publicUrl?: string; // base for absolute links (join, ICS, OG); falls back to the request origin
  trustProxy?: boolean; // take the client IP from the last X-Forwarded-For hop (set behind our own proxy only)
  mail?: MailConfig; // Resend; without it mails queue up in mail_outbox but the worker does not run
  publicDailyCap?: number; // public registrations per webinar per 24 h, default 5,000
  oauthSignup?: boolean; // WC_OAUTH_SIGNUP=on: the MCP login-first page offers signup, and a fresh claim returns to the consent screen
  remoteMcp?: boolean; // POST /mcp: Streamable HTTP MCP with a tenant key (WC_REMOTE_MCP=1), off by default
  maxConcurrentViewers?: number; // viewers on this server at once, over all webinars (WC_MAX_CONCURRENT_VIEWERS), default 750 (8 vCPU, 16 GB)
  planMaxViewers?: Record<Plan, number>; // max_viewers allowed per plan (WC_PLAN_MAX_VIEWERS), default PLAN_MAX_VIEWERS
  healthToken?: string; // bearer token for GET /health/deep; unset = the route answers 404
  resendWebhookSecret?: string; // Svix secret of the Resend webhook (bounces, complaints, received mail); /resend/webhook answers 503 without it
  supportForwardTo?: string; // WC_SUPPORT_FORWARD_TO: inbound support mail is forwarded here; unset = stored only
  agent?: AgentConfig; // dashboard agent (src/agent.ts): WC_AGENT_KEY_SECRET, platform key, budget; unset = BYOK cannot be saved, no platform mode
  storage?: StorageConfig; // S3-compatible bucket for recordings (WC_S3_*); recording and upload answer 503 without it
}

/** Outbound dependencies, injectable so tests never touch the network. */
export interface Deps {
  // sendData and listParticipants are optional so older mocks still fit; live routes answer 502 livekit_unavailable without them.
  rooms?: Pick<RoomServiceClient, 'deleteRoom'> & Partial<Pick<RoomServiceClient, 'listRooms' | 'listParticipants' | 'sendData' | 'removeParticipant'>>;
  stripe?: StripeClient;
  fetch?: typeof fetch; // outbound HTTP (webhook deliveries); tests inject a mock, never the network
  egress?: Egress;
  storage?: Storage;
  send?: SendMail; // replay test mails; the outbox worker has its own sender
  fetchReceived?: FetchReceived; // Resend Receiving API (support inbox); tests inject a mock
  now?: () => Date;
  statfs?: (path: string) => Promise<{ bavail: number; blocks: number; bsize: number }>; // disk free for /health/deep
  exportBatch?: number; // GET /v1/tenant/export page size (tests use a small one)
}

const TOKEN_TTL = '6h';
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const SLUG = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
/** "Close more deals!" -> "close-more-deals-3f9a1c". The random suffix keeps the global slug unique. */
export const makeSlug = (title: string) =>
  `${title.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '') || 'webinar'}-${randomBytes(3).toString('hex')}`;
export const isUniqueViolation = (e: unknown) => (e as { code?: string }).code === '23505';

const serverCap = (cfg: Config) => cfg.maxConcurrentViewers ?? DEFAULT_MAX_CONCURRENT_VIEWERS;

/**
 * ref_code defaults to 10 random hex chars, so two registrations can (rarely) draw the same one.
 * On that unique violation, retry with a fresh code instead of answering 500.
 */
export async function withRefCodeRetry<T>(insert: (refCode: string | undefined) => Promise<T>, tries = 4): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await insert(i ? randomBytes(5).toString('hex') : undefined);
    } catch (e) {
      const refClash = isUniqueViolation(e) && (e as { constraint_name?: string }).constraint_name === 'registrations_ref_code_key';
      if (!refClash || i + 1 >= tries) throw e;
    }
  }
}

/** Viewer LiveKit token for a registration; 'full' when max_viewers are connected, 'server_full' when the server is at its cap. */
export async function mintViewerToken(
  sql: Sql, cfg: Config, tenantId: string, w: { id: string; max_viewers: number }, reg: { id: string; name: string },
): Promise<string | 'full' | 'server_full'> {
  // Live viewers = open attendance rows (from webhooks). A rejoin by the same registration does not count.
  // shortcut: tokens issued but not yet connected are not counted, so a burst can overshoot by a few;
  // upgrade to a reservation row or LiveKit room max_participants when that matters.
  const [live] = await sql<{ n: number }[]>`
    select count(distinct registration_id)::int as n from attendance
    where webinar_id = ${w.id} and left_at is null and registration_id <> ${reg.id}`;
  if (live!.n >= w.max_viewers) return 'full';
  const [all] = await sql<{ n: number }[]>`
    select count(distinct registration_id)::int as n from attendance where left_at is null and registration_id <> ${reg.id}`;
  if (all!.n >= serverCap(cfg)) return 'server_full';
  const at = new AccessToken(cfg.livekitApiKey, cfg.livekitApiSecret, {
    // Identity is stable per registration, so LiveKit replaces a second connection instead of doubling it.
    identity: `viewer:${reg.id}`, name: reg.name, ttl: TOKEN_TTL, metadata: JSON.stringify({ role: 'viewer' }),
  });
  // No data publishing: chat, polls and offers go through the server (/live/*, src/live-agent.ts), which stores and relays
  // them, so a viewer cannot forge an assistant or host message by publishing LiveKit data.
  at.addGrant({ roomJoin: true, room: roomName(tenantId, w.id), canPublish: false, canSubscribe: true, canPublishData: false });
  return at.toJwt();
}

const webinarFields = z.object({
  title: z.string().trim().min(1).max(200),
  starts_at: z.iso.datetime({ offset: true }).optional(), // required unless on_demand
  duration_min: z.number().int().min(1).max(24 * 60).optional(), // required unless on_demand (then taken from the recording)
  max_viewers: z.number().int().min(1).max(100_000),
  slug: z.string().regex(SLUG).optional(),
  emails_enabled: z.boolean().optional(), // false: Webinarclose sends no confirmation or reminders for this webinar
  link_delivery: z.enum(['instant', 'email_only']).optional(), // email_only: public callers never see the link, it only goes by mail
  page: pageSchema.optional(), // same fields as PATCH /v1/webinars/{id}/page, so one call sets up a webinar in any language
  record: z.boolean().optional(), // default true: LiveKit egress records the room when the host goes live
  on_demand: z.boolean().optional(), // true: no live session, the webinar only hosts an uploaded recording (replay page + gated registration)
}).strict(); // unknown fields are a 400, not silently ignored (a dropped `page` once left a Dutch webinar in English)
const createWebinar = webinarFields
  .refine((b) => b.on_demand || (b.starts_at && b.duration_min), 'starts_at and duration_min are required unless on_demand is true');
const updateWebinar = z.object({
  title: webinarFields.shape.title, starts_at: z.iso.datetime({ offset: true }), duration_min: z.number().int().min(1).max(24 * 60),
  max_viewers: webinarFields.shape.max_viewers, emails_enabled: z.boolean(), link_delivery: z.enum(['instant', 'email_only']), record: z.boolean(),
}).partial().strict()
  .refine((b) => Object.keys(b).length > 0, 'give at least one of title, starts_at, duration_min, max_viewers, emails_enabled, link_delivery, record');
/** email_only with mails off would leave a registrant without any way to get their link. */
const deadEnd = (w: { emails_enabled: boolean; link_delivery: string }) => w.link_delivery === 'email_only' && !w.emails_enabled;
const duplicateWebinar = z.object({
  starts_at: z.iso.datetime({ offset: true }), title: webinarFields.shape.title.optional(),
  duration_min: z.number().int().min(1).max(24 * 60).optional(), slug: z.string().regex(SLUG).optional(),
}).strict();
const listWebinarsQuery = z.object({
  status: z.enum(['scheduled', 'live', 'ended']).optional(),
  from: z.iso.datetime({ offset: true }).optional(), // starts_at >= from
  to: z.iso.datetime({ offset: true }).optional(), // starts_at < to
  limit: z.coerce.number().int().min(1).max(100).optional(),
  cursor: cursorField.optional(),
}).strict();
const joinBody = z.discriminatedUnion('role', [
  z.object({ role: z.literal('host'), name: z.string().trim().min(1).max(200).optional() }).strict(),
  z.object({ role: z.literal('viewer'), join_token: z.uuid() }).strict(),
]);

/** Hosts publish camera, mic and screen; chat and notices are server-relayed like the viewers', so no data publishing. */
export function mintHostToken(cfg: Config, room: string, identity: string, name: string) {
  const at = new AccessToken(cfg.livekitApiKey, cfg.livekitApiSecret, { identity, name, ttl: TOKEN_TTL, metadata: JSON.stringify({ role: 'host' }) });
  at.addGrant({ roomJoin: true, room, canPublish: true, canSubscribe: true, canPublishData: false });
  return at.toJwt();
}

export function createApp(baseSql: Sql, cfg: Config, deps: Deps = {}) {
  // Dry runs (?dry_run=true, src/dryrun.ts): queries go to a transaction that is always rolled back, outbound calls are no-ops.
  const sql = dryRunSql(baseSql);
  const rooms = dryRunRooms(deps.rooms ?? new RoomServiceClient(cfg.livekitUrl, cfg.livekitApiKey, cfg.livekitApiSecret));
  const rawStorage = deps.storage ?? (cfg.storage ? storageClient(cfg.storage) : undefined);
  const storage = rawStorage && dryRunStorage(rawStorage);
  const rawEgress = deps.egress ?? (storage ? new EgressClient(cfg.livekitUrl, cfg.livekitApiKey, cfg.livekitApiSecret) : undefined);
  const egress = rawEgress && dryRunEgress(rawEgress);
  const rawSend = deps.send ?? (cfg.mail ? resendSender(cfg.mail) : undefined);
  const send = rawSend && dryRunSend(rawSend);
  const now = deps.now ?? (() => new Date());
  const agentic: AgenticCtx = { sql, cfg, deps, rooms, fetch: dryRunFetch(deps.fetch ?? fetch), now };
  const receiver = new WebhookReceiver(cfg.livekitApiKey, cfg.livekitApiSecret);
  const app = new Hono<Env>();

  app.onError((e, c) => {
    console.error(...errorLog(e));
    return err(c, 500, 'internal_error', 'Internal error');
  });
  app.notFound(notFoundResponse);

  app.get('/', apiRoot);
  app.get('/health', (c) => c.json({ ok: true }));

  // For the external checker (scripts/uptime-check.ts). Bearer WC_HEALTH_TOKEN; without one configured it does not exist.
  const digest = (s: string) => createHash('sha256').update(s).digest();
  app.get('/health/deep', async (c) => {
    if (!cfg.healthToken) return err(c, 404, 'not_found', 'Not found');
    const given = c.req.header('Authorization')?.match(/^Bearer (\S+)$/)?.[1] ?? '';
    if (!timingSafeEqual(digest(given), digest(cfg.healthToken))) return err(c, 401, 'unauthorized', 'Invalid health token');
    const now = deps.now?.() ?? new Date();
    const timed = <T>(p: Promise<T>) => Promise.race([p, new Promise<never>((_, no) => setTimeout(() => no(new Error('timeout after 5 s')), 5000).unref())]);
    const probe = async <T>(fn: () => Promise<T>) => {
      const t = Date.now();
      try { const value = await timed(fn()); return { ok: true, ms: Date.now() - t, value }; } catch (e) { return { ok: false, ms: Date.now() - t, error: String((e as Error).message ?? e) }; }
    };
    const db = await probe(() => sql`select 1`);
    const livekit = await probe(async () => (rooms.listRooms ? (await rooms.listRooms()).length : 0));
    const outbox = await probe(async () => (await sql<{ failed_24h: number; failed_total: number; backlog: number }[]>`
      select count(*) filter (where status = 'failed' and next_attempt_at > ${now}::timestamptz - interval '24 hours')::int as failed_24h,
             count(*) filter (where status = 'failed')::int as failed_total,
             count(*) filter (where status = 'pending' and next_attempt_at < ${now}::timestamptz - interval '10 minutes')::int as backlog
      from mail_outbox`)[0]!);
    // Ids and the egress/transcode error only, no tenant data. A refused egress start is a failed row too.
    const recordings = await probe(async () => (await sql<{ failed_24h: number; newest_id: string; newest_error: string | null }[]>`
      select count(*) over ()::int as failed_24h, id as newest_id, left(error, 200) as newest_error from recordings
      where status = 'failed' and created_at > ${now}::timestamptz - interval '24 hours'
      order by created_at desc limit 1`)[0] ?? { failed_24h: 0 });
    const disk = await probe(async () => { const f = await (deps.statfs ?? statfs)('/'); return { free_pct: Math.round((f.bavail / f.blocks) * 1000) / 10, free_gb: Math.round((f.bavail * f.bsize) / 1e8) / 10 }; });
    const live = await probe(() => sql<{ id: string; title: string; paused_at: Date | null; host_track_at: Date | null }[]>`
      select id, title, paused_at, host_track_at from webinars where status = 'live' order by starts_at`);
    const webinars = (live.value ?? []).map((w) => {
      const missing = w.host_track_at ? Math.round((now.getTime() - w.host_track_at.getTime()) / 1000) : null;
      // The live monitor refreshes host_track_at every 30 s while the host publishes video.
      return { id: w.id, title: w.title, paused_at: w.paused_at, host_track_missing_s: missing, ok: missing !== null && missing <= 60 };
    });
    const checks = {
      db: { ok: db.ok, ms: db.ms, error: db.error },
      livekit: { ok: livekit.ok, ms: livekit.ms, rooms: livekit.value, error: livekit.error },
      outbox: { ok: outbox.ok && outbox.value!.failed_24h === 0 && outbox.value!.backlog === 0, ...outbox.value, error: outbox.error },
      recordings: { ok: recordings.ok && recordings.value!.failed_24h === 0, ...recordings.value, error: recordings.error },
      disk: { ok: disk.ok && disk.value!.free_pct >= 10, ...disk.value, error: disk.error },
    };
    const ok = Object.values(checks).every((x) => x.ok) && live.ok && webinars.every((w) => w.ok);
    return c.json({ ok, at: now.toISOString(), checks, live: webinars }, ok ? 200 : 503);
  });

  // JSON and form bodies here are small. Webhooks (/livekit, /stripe) are outside these prefixes and keep their raw body.
  const limit = bodyLimit({ maxSize: 64 * 1024, onError: (c) => err(c, 413, 'payload_too_large', 'Request body is larger than 64 KB') });
  // Registrant import (up to 500 rows with answers) gets 1 MB; every other /v1 body stays at 64 KB.
  const importLimit = bodyLimit({ maxSize: 1024 * 1024, onError: (c) => err(c, 413, 'payload_too_large', 'Request body is larger than 1 MB') });
  const isImport = (path: string) => /^\/v1\/webinars\/[^/]+\/registrations\/import$/.test(path);
  app.use('/v1/*', (c, next) => (isImport(c.req.path) ? importLimit(c, next) : limit(c, next)));
  for (const p of ['/public/*', '/w/*', '/mcp', '/app/*', '/billing/*', '/oauth/*', '/replay/*']) app.use(p, limit);
  app.get('/favicon.ico', (c) => c.body(null, 204)); // browsers ask on every page; a 404 shows as a console error
  app.get('/openapi.yaml', serveStatic({ path: './openapi.yaml' }));
  app.get('/brand/*', serveStatic({ root: './public' }));

  const revokeKey = (method: string, path: string) => method === 'DELETE' && /^\/v1\/keys\/[^/]+$/.test(path);
  // Bearer API key -> tenant. Every /v1 query below filters on this tenant_id.
  app.use('/v1/*', async (c, next) => {
    type Row = { tenant_id: string; mode: 'live' | 'test'; billing_status: string; past_due_since: Date | null; deletion_requested_at: Date | null };
    let row: Row | undefined;
    let who: { keyId: string | null; scope: Scope; actor: Actor; oauthClientId: string | null } = { keyId: null, scope: 'admin', actor: 'session', oauthClientId: null };
    const inProcess = internalTenant(c.env); // host app session, see src/host.ts
    if (inProcess) {
      // Same gates as a key below. The mode is the session's (Session.keyMode): the login key's mode, or live for a
      // magic link or claim. DELETE /v1/tenant is not in the host PROXY; only Settings > Privacy calls it, behind a typed
      // DELETE and a login of at most 15 minutes ago (src/host.ts).
      [row] = await sql<Row[]>`
        select id as tenant_id, billing_status, past_due_since, deletion_requested_at from tenants where id = ${inProcess}`;
      if (!row) return err(c, 401, 'unauthorized', 'Unknown tenant');
      row.mode = internalKeyMode(c.env);
      if (internalAgent(c.env)) who = { keyId: null, scope: 'write', actor: 'agent', oauthClientId: null };
    } else {
      const key = c.req.header('Authorization')?.match(/^Bearer (wc_(?:live|test)_\S+)$/)?.[1];
      if (!key) return err(c, 401, 'unauthorized', 'Missing or malformed API key');
      const [k] = await sql<(Row & { id: string; last_used_at: Date | null; scope: Scope; oauth_client_id: string | null; expired: boolean })[]>`
        select k.id, k.tenant_id, k.mode, k.last_used_at, k.scope, k.oauth_client_id, coalesce(k.expires_at <= now(), false) as expired,
               t.billing_status, t.past_due_since, t.deletion_requested_at from api_keys k join tenants t on t.id = k.tenant_id
        where k.key_hash = ${hashKey(key)} and k.revoked_at is null`;
      if (!k) return err(c, 401, 'unauthorized', 'Invalid API key');
      if (k.expired) return err(c, 401, 'unauthorized', 'API key has expired');
      who = { keyId: k.id, scope: k.scope, actor: k.oauth_client_id ? 'oauth' : 'key', oauthClientId: k.oauth_client_id };
      // last used, at most one write a minute per key
      if (!k.last_used_at || Date.now() - k.last_used_at.getTime() > 60_000) {
        await sql`update api_keys set last_used_at = now() where id = ${k.id}`;
      }
      row = k;
    }
    // A tenant marked for deletion is frozen: the key still authenticates, but only the export and the
    // (idempotent) deletion request pass until the retention worker erases it 30 days later.
    if (row.deletion_requested_at) {
      const m = c.req.method, p = c.req.path;
      // Revoking a key passes too: it only lowers privilege, and a leaked key must not keep the export open for 30 days.
      if (!((m === 'GET' && p === '/v1/tenant/export') || (m === 'DELETE' && p === '/v1/tenant') || revokeKey(m, p))) {
        const on = new Date(row.deletion_requested_at.getTime() + 30 * 86_400_000).toISOString().slice(0, 10);
        return err(c, 410, 'tenant_deleted', `This account is scheduled for deletion on ${on}; only GET /v1/tenant/export works`);
      }
    }
    c.set('tenantId', row.tenant_id);
    c.set('keyMode', row.mode);
    c.set('keyId', who.keyId);
    c.set('scope', who.scope);
    c.set('actor', who.actor);
    c.set('oauthClientId', who.oauthClientId);
    c.set('dryRun', false); // src/safety.ts sets it from ?dry_run=true
    const ok = billingOk(row, deps.now?.() ?? new Date());
    c.set('billingOk', ok);
    // Billing gate: reads keep working (export), writes wait until billing is fixed. /v1/billing stays open to fix it,
    // and so do the GDPR erasures: a tenant must be able to delete personal data whatever its billing state.
    // Revoking a key (only lowers privilege), ending a webinar (frees the room, charges nothing) and stopping a recording pass as well.
    if (!ok && c.req.method !== 'GET' && c.req.method !== 'HEAD' && !c.req.path.startsWith('/v1/billing') && !gdprWrite(c.req.method, c.req.path)
      && !revokeKey(c.req.method, c.req.path) && !(c.req.method === 'POST' && /^\/v1\/webinars\/[^/]+\/(end|recording\/stop)$/.test(c.req.path))) {
      return err(c, 402, 'billing_inactive', 'This account has no active subscription, so it takes no changes or registrations. Reading still works; fix billing with POST /v1/billing/portal.');
    }
    await next();
  });

  // Scope check, audit log, Idempotency-Key and ?dry_run=true for every /v1 route below (src/safety.ts).
  registerAgentSafety(app, agentic);

  // Plan cap (#15) for max_viewers: the plan's number (cfg.planMaxViewers overrides), never above the server cap.
  // Manual tenants (no plan) get the server cap only.
  const viewerLimit = async (tenantId: string) => {
    const [t] = await sql<{ plan: Plan | null }[]>`select plan from tenants where id = ${tenantId}`;
    const plans = cfg.planMaxViewers ?? PLAN_MAX_VIEWERS, server = serverCap(cfg);
    const planCap = t!.plan ? plans[t!.plan] : Infinity;
    return { limit: maxViewersFor(t!.plan, plans, server), plan: t!.plan, byPlan: planCap <= server,
      plans: PLANS.map((p) => ({ plan: p, max_viewers: Math.min(plans[p], server) })) };
  };
  const tooManyViewers = (c: Context<Env>, asked: number, cap: Awaited<ReturnType<typeof viewerLimit>>) => {
    const why = cap.byPlan ? `the ${cap.plan} plan allows ${cap.limit}` : `this server carries ${cap.limit} viewers at once`;
    return err(c, 400, 'max_viewers_too_high', `max_viewers ${asked} is too high: ${why}`, { limit: cap.limit, plan: cap.plan, plans: cap.plans });
  };

  const getWebinar = async (tenantId: string, id: string) => {
    if (!UUID.test(id)) return undefined;
    const [w] = await sql`select * from webinars where id = ${id} and tenant_id = ${tenantId}`;
    return w;
  };

  app.post('/v1/webinars', async (c) => {
    const body = await parseBody(c, createWebinar);
    if (!body.ok) return body.res;
    const b = body.data;
    if (deadEnd({ emails_enabled: b.emails_enabled ?? true, link_delivery: b.link_delivery ?? 'instant' })) return err(c, 400, 'invalid_request', 'link_delivery email_only needs emails_enabled');
    const cap = await viewerLimit(c.var.tenantId);
    if (b.max_viewers > cap.limit) return tooManyViewers(c, b.max_viewers, cap);
    const od = b.on_demand === true;
    // Settings > General and Email: account defaults for new webinars. Fields given in the request win.
    const [d] = await sql<{ page_defaults: Record<string, unknown>; mail_schedule: unknown }[]>`select page_defaults, mail_schedule from tenants where id = ${c.var.tenantId}`;
    const pageIn = { ...(d?.page_defaults ?? {}), ...(b.page ?? {}) };
    try {
      const [w] = await sql`
        insert into webinars (tenant_id, title, starts_at, duration_min, max_viewers, slug, emails_enabled, link_delivery, page, record, kind, status, ended_at, mail_schedule)
        values (${c.var.tenantId}, ${b.title}, ${b.starts_at ?? now()}, ${b.duration_min ?? 60}, ${b.max_viewers}, ${b.slug ?? makeSlug(b.title)}, ${b.emails_enabled ?? true}, ${b.link_delivery ?? 'instant'}, ${sql.json(pageIn as never)},
                ${od ? false : b.record ?? true}, ${od ? 'on_demand' : 'live'}, ${od ? 'ended' : 'scheduled'}, ${od ? now() : null}, ${sql.json((d?.mail_schedule ?? {}) as never)})
        returning *`;
      return c.json(w, 201);
    } catch (e) {
      if (isUniqueViolation(e)) return err(c, 409, 'slug_taken', 'This slug is already in use');
      throw e;
    }
  });

  // Newest start first. Without parameters: the newest 100 (the original answer, now with next_cursor).
  app.get('/v1/webinars', async (c) => {
    const query = parseQuery(c, listWebinarsQuery);
    if (!query.ok) return query.res;
    const f = query.data;
    const cur = f.cursor ? decodeCursor(f.cursor) : undefined;
    if (f.cursor && !cur) return badCursor(c);
    const limit = f.limit ?? 100;
    const rows = await sql<(Record<string, unknown> & { id: string; _k: string })[]>`
      select *, to_json(starts_at)#>>'{}' as _k from webinars where tenant_id = ${c.var.tenantId}
        ${f.status ? sql`and status = ${f.status}` : sql``}
        ${f.from ? sql`and starts_at >= ${f.from}::timestamptz` : sql``}
        ${f.to ? sql`and starts_at < ${f.to}::timestamptz` : sql``}
        ${cur ? sql`and (starts_at, id) < (${cur.key}::timestamptz, ${cur.id}::uuid)` : sql``}
      order by starts_at desc, id desc limit ${limit + 1}`;
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return c.json({ data: page.map(({ _k, ...w }) => w), next_cursor: rows.length > limit && last ? encodeCursor(last._k, last.id) : null });
  });

  app.get('/v1/webinars/:id', async (c) => {
    const w = await getWebinar(c.var.tenantId, c.req.param('id'));
    return w ? c.json(w) : err(c, 404, 'not_found', 'Webinar not found');
  });

  app.patch('/v1/webinars/:id', async (c) => {
    const w = await getWebinar(c.var.tenantId, c.req.param('id'));
    if (!w) return err(c, 404, 'not_found', 'Webinar not found');
    const body = await parseBody(c, updateWebinar);
    if (!body.ok) return body.res;
    const b = body.data;
    const next = { emails_enabled: b.emails_enabled ?? w.emails_enabled, link_delivery: b.link_delivery ?? w.link_delivery };
    if (deadEnd(next)) return err(c, 400, 'invalid_request', 'link_delivery email_only needs emails_enabled');
    // Keeping or lowering an over-cap value is fine (it can exist after a plan downgrade); only raising above the cap is refused.
    if (b.max_viewers !== undefined && b.max_viewers > w.max_viewers) {
      const cap = await viewerLimit(c.var.tenantId);
      if (b.max_viewers > cap.limit) return tooManyViewers(c, b.max_viewers, cap);
    }
    const startsAt = b.starts_at ? new Date(b.starts_at) : (w.starts_at as Date);
    const [u] = await sql.begin(async (tx) => {
      const rows = await tx`update webinars set emails_enabled = ${next.emails_enabled}, link_delivery = ${next.link_delivery},
                              title = ${b.title ?? w.title}, starts_at = ${startsAt}, duration_min = ${b.duration_min ?? w.duration_min},
                              max_viewers = ${b.max_viewers ?? w.max_viewers}, record = ${b.record ?? w.record}
                            where id = ${w.id} and tenant_id = ${c.var.tenantId} returning *`;
      // Moved start: reminders move with it, past ones are skipped, missing future ones are added (see mail.ts).
      if (startsAt.getTime() !== (w.starts_at as Date).getTime()) await rescheduleReminders(tx as unknown as Sql, c.var.tenantId, w.id, startsAt, deps.now?.() ?? new Date());
      return rows;
    });
    return c.json(u);
  });

  // A copy with a new date: page, mail texts, mail timing and settings; no registrations, recordings or results.
  // An on-demand source becomes a live webinar (a copy needs its own session). The replay deadline is a date of the
  // old webinar, so it is not copied.
  app.post('/v1/webinars/:id/duplicate', async (c) => {
    const w = await getWebinar(c.var.tenantId, c.req.param('id')) as (WebinarRow & Record<string, unknown>) | undefined;
    if (!w) return err(c, 404, 'not_found', 'Webinar not found');
    const body = await parseBody(c, duplicateWebinar);
    if (!body.ok) return body.res;
    const b = body.data;
    const cap = await viewerLimit(c.var.tenantId);
    const maxViewers = Math.min(w.max_viewers, cap.limit); // after a downgrade the copy follows the current plan
    const page = structuredClone(w.page) as Record<string, any>;
    if (page.replay?.deadline_at) { delete page.replay.deadline_at; }
    const title = b.title ?? w.title;
    try {
      const [u] = await sql`
        insert into webinars (tenant_id, title, starts_at, duration_min, max_viewers, slug, emails_enabled, link_delivery, page, record, kind, status, mail_schedule)
        values (${c.var.tenantId}, ${title}, ${b.starts_at}, ${b.duration_min ?? w.duration_min}, ${maxViewers}, ${b.slug ?? makeSlug(title)},
                ${w.emails_enabled as boolean}, ${w.link_delivery as string}, ${sql.json(page as never)}, ${w.kind === 'on_demand' ? true : w.record as boolean},
                'live', 'scheduled', ${sql.json((w.mail_schedule ?? {}) as never)})
        returning *`;
      return c.json(u, 201);
    } catch (e) {
      if (isUniqueViolation(e)) return err(c, 409, 'slug_taken', 'This slug is already in use');
      throw e;
    }
  });

  app.post('/v1/webinars/:id/registrations', async (c) => {
    const w = await getWebinar(c.var.tenantId, c.req.param('id'));
    if (!w) return err(c, 404, 'not_found', 'Webinar not found');
    const body = await parseBody(c, registrationInput);
    if (!body.ok) return body.res;
    const b = body.data;
    const checked = validateAnswers(resolveFields((w as WebinarRow).page), b.answers ?? {});
    if (!checked.ok) return err(c, 400, 'invalid_request', 'Invalid answers', { answers: checked.errors });
    // Per-tenant daily cap on new API registrations (plans.ts). A re-registration of a known email is not new and still answers.
    const out = await sql.begin(async (tx) => {
      const budget = await lockApiRegistrations(tx, c.var.tenantId);
      if (!(await isKnownRegistration(tx, c.var.tenantId, w.id, b.email)) && budget.used >= budget.cap) return { capped: budget.cap };
      return await upsertApiRegistration(tx, c.var.tenantId, w.id, { ...b, answers: checked.answers }, 'update');
    });
    if ('capped' in out) {
      c.header('Retry-After', '3600');
      return err(c, 429, 'tenant_daily_cap', `This account reached its daily cap of ${out.capped} API registrations (24 h); try again later`);
    }
    const { row: reg, created } = out;
    if (created) await afterCreated(sql, reg, w as WebinarRow, deps.now?.() ?? new Date(), 'api');
    const base = cfg.publicUrl ?? new URL(c.req.url).origin;
    return c.json({ ...reg, join_url: `${base}/w/${w.slug}/join?r=${reg.join_token}` }, created ? 201 : 200);
  });

  // GET /v1/webinars/:id/registrations (filters, cursor paging), import and export: src/registrants.ts.

  app.post('/v1/webinars/:id/join', async (c) => {
    const tenantId = c.var.tenantId;
    const w = await getWebinar(tenantId, c.req.param('id'));
    if (!w) return err(c, 404, 'not_found', 'Webinar not found');
    if (w.status === 'ended') return err(c, 409, 'webinar_ended', 'Webinar has ended');
    const body = await parseBody(c, joinBody);
    if (!body.ok) return body.res;
    const b = body.data;
    const room = roomName(tenantId, w.id);

    if (b.role === 'host') {
      const identity = `host:${randomUUID()}`;
      const token = await mintHostToken(cfg, room, identity, b.name ?? 'Host');
      return c.json({ livekit_url: cfg.livekitUrl, token, room, identity, role: b.role });
    } else {
      const [reg] = await sql<{ id: string; name: string }[]>`
        select id, name from registrations
        where join_token = ${b.join_token} and webinar_id = ${w.id} and tenant_id = ${tenantId}`;
      if (!reg) return err(c, 404, 'registration_not_found', 'No registration with this join_token for this webinar');
      const token = await mintViewerToken(sql, cfg, tenantId, w as never, reg);
      if (token === 'full') return err(c, 409, 'webinar_full', `Webinar is full (max_viewers ${w.max_viewers})`);
      if (token === 'server_full') return err(c, 409, 'server_full', `The server is at its viewer limit (${serverCap(cfg)} at once over all webinars)`);
      return c.json({ livekit_url: cfg.livekitUrl, token, room, identity: `viewer:${reg.id}`, role: b.role });
    }
  });

  app.post('/v1/webinars/:id/end', async (c) => {
    const tenantId = c.var.tenantId;
    const w = await getWebinar(tenantId, c.req.param('id'));
    if (!w) return err(c, 404, 'not_found', 'Webinar not found');
    if (egress) await stopRecordings(sql, egress, tenantId, w.id); // finalise the MP4 before the room goes
    return c.json(await endWebinar(sql, rooms, tenantId, w.id, 'webinar_ended_api'));
  });

  app.get('/v1/webinars/:id/report', async (c) => {
    const tenantId = c.var.tenantId;
    const w = await getWebinar(tenantId, c.req.param('id'));
    if (!w) return err(c, 404, 'not_found', 'Webinar not found');
    // Open sessions count up to now.
    const rows = await sql<{ seconds_watched: number; sessions: number }[]>`
      select r.id as registration_id, r.email, r.name,
             coalesce(sum(coalesce(a.seconds, extract(epoch from now() - a.joined_at)::int)), 0)::int as seconds_watched,
             count(a.id)::int as sessions,
             min(a.joined_at) as first_join,
             max(a.left_at) as last_leave
      from registrations r
      left join attendance a on a.registration_id = r.id and a.tenant_id = r.tenant_id
      where r.webinar_id = ${w.id} and r.tenant_id = ${tenantId}
      group by r.id
      order by seconds_watched desc, r.email`;
    return c.json({
      webinar_id: w.id,
      registered: rows.length,
      // Attended = joined the live room at least once (like the funnel's joined step and ?attended=true), even for 0 s.
      attended: rows.filter((r) => r.sessions > 0).length,
      attendees: rows,
    });
  });

  registerApiKeys(app, sql);
  registerPresenters(app, sql, cfg, rooms);
  registerHostApp(app, sql, cfg, { ...deps, storage });
  registerBilling(app, sql, cfg, deps);
  // Same endpoint for received mail: Resend signs every event of an endpoint with one secret, so one verified route serves them all.
  registerResendWebhook(app, sql, cfg.resendWebhookSecret, deps.now ?? (() => new Date()), {
    fetchReceived: deps.fetchReceived ?? (cfg.mail ? resendReceiver(cfg.mail) : undefined), forwardTo: cfg.supportForwardTo,
  });
  registerEmbed(app, sql, cfg, deps);
  registerFunnel(app, sql, cfg, deps);
  registerGdpr(app, sql, cfg, { ...deps, storage });
  registerReplays(app, sql, cfg, { egress, storage, send, now });
  registerRecordingDownload(app, sql, cfg, { storage, now });
  if (cfg.remoteMcp) registerRemoteMcp(app, sql, cfg);
  registerAgentic(app, agentic);

  app.post('/livekit/webhook', async (c) => {
    const raw = await c.req.text();
    let event;
    try {
      event = await receiver.receive(raw, c.req.header('Authorization'));
    } catch {
      return err(c, 401, 'invalid_signature', 'Webhook signature invalid');
    }
    // Egress events carry the room in egressInfo, not in room.
    const [tenantId, webinarId] = (event.room?.name || event.egressInfo?.roomName || '').split(':');
    if (!tenantId || !webinarId || !UUID.test(tenantId) || !UUID.test(webinarId)) return c.json({ ignored: true });
    const [w] = await sql<{ id: string; tenant_id: string; record: boolean; status: string; billing_status: string; past_due_since: Date | null; deletion_requested_at: Date | null }[]>`
      select w.id, w.tenant_id, w.record, w.status, t.billing_status, t.past_due_since, t.deletion_requested_at
      from webinars w join tenants t on t.id = w.tenant_id where w.id = ${webinarId} and w.tenant_id = ${tenantId}`;
    if (!w) return c.json({ ignored: true });
    const at = event.createdAt > 0n ? new Date(Number(event.createdAt) * 1000) : new Date();
    const identity = event.participant?.identity ?? '';
    const sid = event.participant?.sid ?? null;

    const viewerId = identity.startsWith('viewer:') ? identity.slice(7) : null;

    let hostPublished = false, revokedHost = false;
    const duplicate = await sql.begin(async (tx) => {
      // `for share` orders this with an erasure (which locks the registration for update): either the erasure
      // waits and then scrubs the event stored here, or this sees the registration gone.
      const [reg] = viewerId && UUID.test(viewerId) ? await tx<{ id: string; tenant_id: string; webinar_id: string; utm: Record<string, string>; ref: string | null }[]>`
        select id, tenant_id, webinar_id, utm, ref from registrations
        where id = ${viewerId} and webinar_id = ${webinarId} and tenant_id = ${tenantId} for share` : [];
      const payload = event.toJson() as { participant?: unknown };
      // A viewer whose registration was erased (e.g. during the live webinar) is never stored with PII again.
      const p = payload.participant;
      if (viewerId !== null && !reg && p && typeof p === 'object' && !Array.isArray(p)) {
        for (const k of PII_KEYS) delete (p as Record<string, unknown>)[k];
      }
      const logged = await tx`
        insert into events (tenant_id, webinar_id, type, source_id, payload)
        values (${tenantId}, ${webinarId}, ${event.event}, ${event.id || null}, ${tx.json(payload as never)})
        on conflict (source_id) do nothing returning id`;
      if (!logged.length) return true; // LiveKit retry of an event we already applied
      switch (event.event) {
        case 'room_started':
          await tx`update webinars set status = 'live' where id = ${webinarId} and status = 'scheduled'`;
          // Grace for the host-track alert: counts from the (re)start of the room.
          await tx`update webinars set host_track_at = greatest(host_track_at, ${at}) where id = ${webinarId} and status = 'live'`;
          // A new room while sessions are still open = LiveKit restarted without sending participant_left
          // (seen locally 2026-11-27). Close them, or they count as live viewers forever (false "full").
          await tx`update attendance set left_at = ${at} where webinar_id = ${webinarId} and left_at is null and joined_at < ${at}`;
          break;
        case 'room_finished':
          // Not an end: POST /end already set 'ended'. Otherwise the room closed under us (empty for departure_timeout,
          // LiveKit stopped or crashed): pause, so the host can come back. src/live.ts ends it after 30 minutes away.
          await tx`update attendance set left_at = ${at} where webinar_id = ${webinarId} and left_at is null`;
          await recordWatched(tx, webinarId);
          await tx`update webinars set paused_at = coalesce(paused_at, ${at}) where id = ${webinarId} and status = 'live'`;
          break;
        case 'participant_joined': {
          if (identity.startsWith('host:')) {
            // A revoked presenter who rejoins with a still-valid token is removed again (below, outside the transaction).
            if (await presenterRevoked(tx as unknown as Sql, identity)) { revokedHost = true; break; }
            await tx`update webinars set paused_at = null where id = ${webinarId} and status = 'live'`;
            break;
          }
          if (!reg) break; // other hosts (and erased viewers) are not tracked as attendees
          await tx`insert into attendance (tenant_id, webinar_id, registration_id, participant_sid, joined_at)
                   values (${tenantId}, ${webinarId}, ${reg.id}, ${sid}, ${at})`;
          await trackReg(tx, reg, 'joined');
          break;
        }
        case 'participant_left': {
          // Close by participant sid: a reconnect (new sid) may join before the old session's left arrives.
          const closed = await tx<{ id: string; tenant_id: string; webinar_id: string; utm: Record<string, string>; ref: string | null; seconds: number }[]>`
            update attendance a set left_at = ${at} from registrations r
            where a.webinar_id = ${webinarId} and a.participant_sid = ${sid} and a.left_at is null and r.id = a.registration_id
            returning r.id, r.tenant_id, r.webinar_id, r.utm, r.ref, a.seconds`;
          for (const reg of closed) await trackReg(tx, reg, 'left', { seconds: reg.seconds });
          if (closed.length) await recordWatched(tx, webinarId);
          break;
        }
        case 'track_published':
          hostPublished = identity.startsWith('host:');
          break;
        case 'egress_started':
        case 'egress_updated':
        case 'egress_ended':
          if (event.egressInfo) await applyEgressInfo(tx, event.egressInfo, now());
          break;
      }
      return false;
    });
    if (revokedHost) await kickPresenter(rooms, tenantId, webinarId, identity);
    // The host is on air: record (webinar.record, storage configured). The unique index makes a second start a no-op.
    // No recording (storage cost) for a tenant past the billing gate or marked for deletion.
    if (!duplicate && hostPublished && w.record && w.status !== 'ended' && storage && egress && !w.deletion_requested_at && billingOk(w, now())) {
      await startRecording(sql, egress, storage, w);
    }
    return c.json({ ok: true, duplicate });
  });

  return app;
}
