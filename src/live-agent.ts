import type { Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { streamSSE } from 'hono/streaming';
import { z } from 'zod';
import { DataPacket_Kind, TokenVerifier } from 'livekit-server-sdk';
import type { AgenticCtx } from './agentic.js';
import type { Sql } from './db.js';
import { err, errorLog, invalid, parseBody, type Env } from './http.js';
import { roomName } from './live.js';
import { copyFor, type Page } from './page.js';
import {
  EVENT_TYPES, chatMessage, chatPayload, cleanName, cleanText, hidePayload, insertEvent, listChat, listEvents, offerPayload,
  pinPayload, pollEndPayload, pollResults, pollStartPayload, recentChat, viewersNow,
  type ChatRole, type EventActor, type LiveEvent, type LiveState, type PollRow,
} from './live-events.js';
import { presenterRevoked } from './presenters.js';

/**
 * Live webinar agent hooks (PLAN.md sections 2 and 5, owner WP2). Agents act through /v1 (API key, scope checked by
 * src/safety.ts): post chat as the labelled assistant or as the host, show/hide an offer, pin a message, run a poll,
 * notify the host. Viewers and hosts chat and answer polls through /live/* with their LiveKit JWT as Bearer.
 * Every action is stored in live_events first (history is truth), then relayed with RoomService.sendData; clients
 * accept chat/offer/poll/pin data only when it is server-sent, so an assistant label cannot be forged.
 */

/**
 * Stream and long-poll timing and the limits; tests shorten these. Open SSE streams per account: API keys and host app
 * sessions have separate budgets, so a looping agent never locks the studio out. Long polls (wait > 0) in flight per
 * account. Live writes over /v1 per key (or per host session) in a sliding window. Viewer chat per webinar per second,
 * on top of one message per 2 s per identity, so many free registrations cannot flood a room.
 */
export const LIVE_TIMING = {
  pollMs: 1000, heartbeatMs: 15_000, viewersMs: 10_000, maxStreamMs: 30 * 60_000, longPollStepMs: 500,
  maxStreamsPerTenant: 10, maxHostStreamsPerTenant: 10, maxLongPollsPerTenant: 10,
  agentWrites: 30, agentWriteWindowMs: 10_000, webinarChatPerSecond: 20,
};
const CHAT_GAP_MS = 2000; // one chat message per 2 s per identity
/** Answer field when the action is saved but LiveKit did not take it (H2): a success, so nobody retries it. */
export const RELAY_WARNING = 'Saved, but LiveKit could not deliver it to the room right now. Do not retry (that would do it twice); viewers who reconnect get the saved state.';
const RECENT_CHAT = 50;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EVENT_ID = /^\d{1,18}$/;

type W = {
  id: string; tenant_id: string; status: 'scheduled' | 'live' | 'ended'; page: Page; live_state: LiveState;
  tenant_name: string; assistant_name: string | null;
};
type Viewer = { w: W; role: 'host' | 'viewer'; identity: string; name: string; reg?: { id: string; join_token: string } };

const text = (max: number) => z.string().max(max * 4).transform(cleanText).pipe(z.string().min(1).max(max));
const eventId = z.union([z.number().int().positive(), z.string().regex(EVENT_ID).transform(Number)]);
const bool = z.enum(['true', 'false']).transform((v) => v === 'true');
const int = (min: number, max: number) => z.coerce.number().int().min(min).max(max);

const chatBody = z.object({ text: text(500), as: z.enum(['assistant', 'host']).optional() }).strict();
const offerBody = z.object({ cta_key: z.string().regex(/^[a-z0-9-]{1,32}$/), headline: text(80).optional() }).strict();
const pinBody = z.object({ event_id: eventId.nullable() }).strict();
const pollBody = z.object({
  question: text(200),
  options: z.array(text(80)).min(2).max(6).refine((o) => new Set(o).size === o.length, 'options must be different'),
  multi: z.boolean().optional(),
}).strict();
const noticeBody = z.object({ text: text(300), level: z.enum(['info', 'warning']).optional() }).strict();
const viewerChatBody = z.object({ id: z.string().regex(/^[A-Za-z0-9]{8,16}$/), text: text(500) }).strict();
const answerBody = z.object({ choices: z.array(z.number().int().min(0).max(5)).min(1).max(6) }).strict();

const eventsQuery = z.object({
  after: int(0, Number.MAX_SAFE_INTEGER).optional(),
  types: z.array(z.enum(EVENT_TYPES)).optional(),
  limit: int(1, 200).optional(),
  wait: int(0, 20).optional(),
}).strict();
const streamQuery = eventsQuery.omit({ limit: true, wait: true });
const chatQuery = z.object({ after: int(0, Number.MAX_SAFE_INTEGER).optional(), limit: int(1, 200).optional(), include_hidden: bool.optional() }).strict();

/** Strict query parsing; `arrays` keys may repeat (?types=a&types=b) or be comma separated. */
function parseQuery<T extends z.ZodType>(c: Context, schema: T, arrays: string[] = []) {
  const q: Record<string, unknown> = { ...c.req.query() };
  for (const k of arrays) {
    const v = c.req.queries(k);
    if (v) q[k] = v.flatMap((x) => x.split(',')).filter(Boolean);
  }
  const p = schema.safeParse(q);
  return p.success ? { ok: true as const, data: p.data as z.infer<T> } : { ok: false as const, res: invalid(c, p.error) };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, Math.max(0, ms)));
const publicEvent = (e: LiveEvent) => ({ id: e.id, type: e.type, actor: e.actor, registration_id: e.registration_id, created_at: e.created_at, data: e.data });
const publicChat = (m: ReturnType<typeof chatMessage>) => ({ id: m.id, created_at: m.created_at, name: m.name, role: m.role, text: m.text, hidden: m.hidden, registration_id: m.registration_id });

export function registerLiveAgent(app: Hono<Env>, ctx: AgenticCtx): void {
  const { sql, rooms, cfg } = ctx;
  const verifier = new TokenVerifier(cfg.livekitApiKey, cfg.livekitApiSecret);
  const lastChat = new Map<string, number>();
  const streams = new Map<string, number>(); // "<tenant>:api" | "<tenant>:host" -> open SSE streams
  const longPolls = new Map<string, number>(); // tenant -> long polls in flight
  const agentWrites = new Map<string, number[]>(); // key id or "session:<tenant>" -> recent live write times
  const webinarChat = new Map<string, { at: number; n: number }>(); // webinar -> viewer messages in the current second

  const webinarOf = async (tenantId: string, id: string) => {
    if (!UUID.test(id) || !UUID.test(tenantId)) return undefined;
    const [w] = await sql<W[]>`
      select w.id, w.tenant_id, w.status, w.page, w.live_state, t.name as tenant_name, t.assistant_name
      from webinars w join tenants t on t.id = w.tenant_id
      where w.id = ${id} and w.tenant_id = ${tenantId} and t.deletion_requested_at is null`;
    return w;
  };
  const assistantName = (w: W) => w.assistant_name ?? copyFor(w.page.language).assistant;
  const hostName = (w: W) => w.page.hosts?.[0]?.name ?? w.tenant_name;
  /** Who acts through /v1: the host app session counts as the host, an API key as api. */
  const actorOf = (c: Context<Env>): 'host' | 'api' => (c.var.actor === 'session' ? 'host' : 'api');
  /**
   * A live_state change and its event in one transaction (L3). The update locks the webinar row, so concurrent changes
   * are ordered and the last event always matches the state. null when the webinar is no longer live.
   */
  const changeState = (w: W, patch: LiveState, e: Omit<Parameters<typeof insertEvent>[1], 'tenantId' | 'webinarId'>) =>
    sql.begin(async (tx) => {
      const [row] = await tx`update webinars set live_state = live_state || ${tx.json(patch as never)}
                             where id = ${w.id} and tenant_id = ${w.tenant_id} and status = 'live' returning id`;
      if (!row) return null;
      return insertEvent(tx as unknown as Sql, { tenantId: w.tenant_id, webinarId: w.id, ...e });
    });
  const inc = (m: Map<string, number>, k: string, by: number) => {
    const n = (m.get(k) ?? 0) + by;
    if (n > 0) m.set(k, n); else m.delete(k);
  };

  /** Relays a payload to the room (or only to some identities). false when LiveKit did not take it. */
  const send = async (w: W, topic: 'chat' | 'offer' | 'poll' | 'notice', payload: unknown, destinationIdentities?: string[]) => {
    if (!rooms.sendData) return false;
    try {
      await rooms.sendData(roomName(w.tenant_id, w.id), new TextEncoder().encode(JSON.stringify(payload)), DataPacket_Kind.RELIABLE,
        { topic, ...(destinationIdentities ? { destinationIdentities } : {}) });
      return true;
    } catch (e) {
      console.error('livekit sendData failed', ...errorLog(e));
      return false;
    }
  };
  /** The answer of a saved action: delivered true, or false with a warning when LiveKit did not take it (never a 5xx). */
  const relayed = <T extends object>(out: T, ok: boolean) => (ok ? { ...out, delivered: true } : { ...out, delivered: false, warning: RELAY_WARNING });
  const notLive = (c: Context, w: W) => err(c, 409, 'not_live', `The webinar is not live (status ${w.status}); live actions work only while it is live`);

  const offerView = (w: W) => {
    const o = w.live_state.offer;
    const cta = o && w.page.ctas?.find((x) => x.key === o.cta_key);
    if (!o || !cta) return null;
    const { t: _t, ...rest } = offerPayload(w.id, cta, o.headline);
    return rest;
  };

  const loadV1 = async (c: Context<Env>) => {
    const w = await webinarOf(c.var.tenantId, c.req.param('id') ?? '');
    return w ? { w } : { res: err(c, 404, 'not_found', 'Webinar not found') };
  };

  // ---------- reads: event stream, long poll, chat history ----------

  app.get('/v1/webinars/:id/live/events', async (c) => {
    const l = await loadV1(c);
    if (!l.w) return l.res;
    const q = parseQuery(c, eventsQuery, ['types']);
    if (!q.ok) return q.res;
    const { after = 0, types, limit = 100, wait = 0 } = q.data;
    const tenantId = c.var.tenantId, w = l.w;
    let events = await listEvents(sql, tenantId, w.id, { after, types, limit });
    // Long poll: wait up to `wait` seconds for the first new event. An ended webinar gets nothing new, so no wait.
    const waits = wait > 0 && !events.length && w.status !== 'ended';
    if (waits && (longPolls.get(tenantId) ?? 0) >= LIVE_TIMING.maxLongPollsPerTenant) {
      c.header('Retry-After', '1');
      return err(c, 429, 'rate_limited', `At most ${LIVE_TIMING.maxLongPollsPerTenant} waiting live/events calls at a time per account; wait for one to return, or use wait=0`);
    }
    if (waits) inc(longPolls, tenantId, 1);
    try {
      const deadline = Date.now() + wait * 1000;
      while (waits && !events.length && Date.now() < deadline && !c.req.raw.signal.aborted) {
        await sleep(Math.min(LIVE_TIMING.longPollStepMs, deadline - Date.now()));
        events = await listEvents(sql, tenantId, w.id, { after, types, limit });
      }
    } finally {
      if (waits) inc(longPolls, tenantId, -1);
    }
    const [now] = await sql<{ status: W['status'] }[]>`select status from webinars where id = ${w.id} and tenant_id = ${tenantId}`;
    return c.json({ events: events.map(publicEvent), cursor: events.at(-1)?.id ?? after, viewers_now: await viewersNow(sql, w.id), status: now!.status });
  });

  app.get('/v1/webinars/:id/live/stream', async (c) => {
    const l = await loadV1(c);
    if (!l.w) return l.res;
    const q = parseQuery(c, streamQuery, ['types']);
    if (!q.ok) return q.res;
    const tenantId = c.var.tenantId, w = l.w, types = q.data.types;
    const lastId = c.req.header('Last-Event-ID');
    let cursor: number;
    if (lastId !== undefined && EVENT_ID.test(lastId)) cursor = Number(lastId);
    else if (q.data.after !== undefined) cursor = q.data.after;
    else {
      // No cursor: new events only.
      const [m] = await sql<{ id: string | null }[]>`select max(id) as id from live_events where tenant_id = ${tenantId} and webinar_id = ${w.id}`;
      cursor = Number(m!.id ?? 0);
    }
    // Host app sessions and API keys have separate budgets: agents can never fill the studio's.
    const host = c.var.actor === 'session';
    const bucket = `${tenantId}:${host ? 'host' : 'api'}`, cap = host ? LIVE_TIMING.maxHostStreamsPerTenant : LIVE_TIMING.maxStreamsPerTenant;
    if ((streams.get(bucket) ?? 0) >= cap) return err(c, 429, 'rate_limited', `At most ${cap} open live streams per account; close one or use GET /v1/webinars/{id}/live/events`);
    inc(streams, bucket, 1);
    const keyId = c.var.keyId;
    /** The key (if any) still works and the account is not marked for deletion: re-checked with every viewers update. */
    const stillAllowed = async () => (await sql`
      select 1 from tenants t where t.id = ${tenantId} and t.deletion_requested_at is null
        ${keyId ? sql`and exists (select 1 from api_keys k where k.id = ${keyId} and k.tenant_id = t.id and k.revoked_at is null
                                  and (k.expires_at is null or k.expires_at > now()))` : sql``}`).length > 0;
    c.header('X-Accel-Buffering', 'no');
    return streamSSE(c, async (stream) => {
      let aborted = false;
      stream.onAbort(() => { aborted = true; });
      const status = async () => (await sql<{ status: W['status'] }[]>`select status from webinars where id = ${w.id} and tenant_id = ${tenantId}`)[0]?.status ?? 'ended';
      const viewers = async (s: W['status']) => stream.writeSSE({ event: 'viewers', data: JSON.stringify({ viewers_now: await viewersNow(sql, w.id), status: s }) });
      try {
        const started = Date.now();
        let lastBeat = started, lastViewers = started, ended = (await status()) === 'ended', reason: 'ended' | 'timeout' | 'revoked' | null = null;
        await viewers(ended ? 'ended' : await status());
        while (!aborted) {
          const events = await listEvents(sql, tenantId, w.id, { after: cursor, types, limit: 200 });
          for (const e of events) {
            await stream.writeSSE({ id: String(e.id), event: e.type, data: JSON.stringify(publicEvent(e)) });
            cursor = e.id;
            if (e.type === 'webinar.ended') ended = true;
          }
          if (events.length === 200) continue; // more waiting: send them before anything else
          if (ended) { reason = 'ended'; break; }
          const now = Date.now();
          if (now - started >= LIVE_TIMING.maxStreamMs) { reason = 'timeout'; break; }
          if (now - lastViewers >= LIVE_TIMING.viewersMs) {
            if (!(await stillAllowed())) { reason = 'revoked'; break; }
            const s = await status();
            await viewers(s);
            lastViewers = now;
            if (s === 'ended') ended = true; // also when the types filter hides webinar.ended
            continue;
          }
          if (now - lastBeat >= LIVE_TIMING.heartbeatMs) { await stream.write(': heartbeat\n\n'); lastBeat = now; }
          await stream.sleep(LIVE_TIMING.pollMs);
        }
        if (!aborted && reason) await stream.writeSSE({ event: 'close', data: JSON.stringify({ reason, cursor }) });
      } finally {
        inc(streams, bucket, -1);
      }
    }, async (e) => { console.error('live stream failed', ...errorLog(e)); });
  });

  app.get('/v1/webinars/:id/chat', async (c) => {
    const l = await loadV1(c);
    if (!l.w) return l.res;
    const q = parseQuery(c, chatQuery);
    if (!q.ok) return q.res;
    const { after = 0, limit = 100, include_hidden = false } = q.data;
    const rows = await listChat(sql, c.var.tenantId, l.w.id, { after, limit, includeHidden: include_hidden });
    return c.json({ data: rows.map(publicChat), next_cursor: rows.length === limit ? rows.at(-1)!.id : null });
  });

  // ---------- live actions (API key or host session) ----------

  // Live writes over /v1: at most LIVE_TIMING.agentWrites per key (or host session) per window (security M3).
  app.use('/v1/webinars/:id/live/*', async (c, next) => {
    if (c.req.method === 'GET') return next();
    const k = c.var.keyId ?? `session:${c.var.tenantId}`, now = Date.now();
    const recent = (agentWrites.get(k) ?? []).filter((t) => now - t < LIVE_TIMING.agentWriteWindowMs);
    if (recent.length >= LIVE_TIMING.agentWrites) {
      c.header('Retry-After', String(Math.max(1, Math.ceil((recent[0]! + LIVE_TIMING.agentWriteWindowMs - now) / 1000))));
      return err(c, 429, 'rate_limited', `At most ${LIVE_TIMING.agentWrites} live actions per ${LIVE_TIMING.agentWriteWindowMs / 1000} seconds per key; slow down`);
    }
    recent.push(now);
    agentWrites.set(k, recent);
    if (agentWrites.size > 10_000) for (const [x, ts] of agentWrites) if (!ts.some((t) => now - t < LIVE_TIMING.agentWriteWindowMs)) agentWrites.delete(x);
    return next();
  });

  app.post('/v1/webinars/:id/live/chat', async (c) => {
    const l = await loadV1(c);
    if (!l.w) return l.res;
    const w = l.w;
    const body = await parseBody(c, chatBody);
    if (!body.ok) return body.res;
    if (w.status !== 'live') return notLive(c, w);
    const role: ChatRole = body.data.as === 'host' ? 'host' : 'assistant';
    const actor: EventActor = role === 'assistant' ? 'assistant' : actorOf(c);
    // as: host from an API key (an agent) keeps the host badge but is always labelled as AI in the name (security L1);
    // only the host app session posts as the plain host.
    const viaAi = role === 'host' && actor === 'api';
    const name = role === 'assistant' ? assistantName(w) : viaAi ? `${hostName(w)} (${copyFor(w.page.language).chat_ai})` : hostName(w);
    const e = await insertEvent(sql, {
      tenantId: w.tenant_id, webinarId: w.id, type: 'chat.message', actor,
      data: { text: body.data.text, name, role, hidden: false, ...(viaAi ? { via: 'assistant' } : {}) },
    });
    const out = publicChat(chatMessage(e));
    return c.json(relayed(out, await send(w, 'chat', chatPayload(out))), 201);
  });

  app.post('/v1/webinars/:id/live/offer', async (c) => {
    const l = await loadV1(c);
    if (!l.w) return l.res;
    const w = l.w;
    const body = await parseBody(c, offerBody);
    if (!body.ok) return body.res;
    const cta = w.page.ctas?.find((x) => x.key === body.data.cta_key);
    if (!cta) {
      const known = (w.page.ctas ?? []).map((x) => x.key);
      return err(c, 400, 'invalid_request', `Unknown cta_key "${body.data.cta_key}"; this webinar's page.ctas keys: ${known.join(', ') || '(none, add one with update_page)'}`, { known_cta_keys: known });
    }
    if (w.status !== 'live') return notLive(c, w);
    const headline = body.data.headline ?? null;
    const offer = { cta_key: cta.key, headline, shown_at: ctx.now().toISOString() };
    const e = await changeState(w, { offer }, { type: 'offer.shown', actor: actorOf(c), data: { cta_key: cta.key, label: cta.label, headline } });
    if (!e) return notLive(c, { ...w, status: 'ended' });
    const payload = offerPayload(w.id, cta, headline);
    const { t: _t, ...view } = payload;
    return c.json(relayed({ event_id: e.id, offer: view }, await send(w, 'offer', payload)), 201);
  });

  app.delete('/v1/webinars/:id/live/offer', async (c) => {
    const l = await loadV1(c);
    if (!l.w) return l.res;
    const w = l.w;
    if (w.status !== 'live') return notLive(c, w);
    const was = w.live_state.offer?.cta_key ?? null;
    const e = await changeState(w, { offer: null }, { type: 'offer.hidden', actor: actorOf(c), data: { cta_key: was } });
    if (!e) return notLive(c, { ...w, status: 'ended' });
    return c.json(relayed({ event_id: e.id, offer: null, hidden_cta_key: was }, await send(w, 'offer', { t: 'hide' })));
  });

  app.put('/v1/webinars/:id/live/pin', async (c) => {
    const l = await loadV1(c);
    if (!l.w) return l.res;
    const w = l.w;
    const body = await parseBody(c, pinBody);
    if (!body.ok) return body.res;
    if (w.status !== 'live') return notLive(c, w);
    let pinned: LiveState['pinned'] = null;
    if (body.data.event_id !== null) {
      const [m] = await listChatById(w, body.data.event_id);
      if (!m || m.hidden) return err(c, 404, 'not_found', 'No visible chat message with this event_id in this webinar (ids come from get_chat_history or watch_live)');
      pinned = { event_id: m.id, text: m.text, name: m.name, role: m.role };
    }
    const e = await changeState(w, { pinned }, { type: 'message.pinned', actor: actorOf(c), data: { event_id: pinned?.event_id ?? null } });
    if (!e) return notLive(c, { ...w, status: 'ended' });
    return c.json(relayed({ event_id: e.id, pinned }, await send(w, 'chat', pinPayload(pinned))));
  });

  const listChatById = async (w: W, id: number) => {
    const rows = await sql<LiveEvent[]>`
      select id, type, actor, registration_id, data, created_at from live_events
      where id = ${id} and tenant_id = ${w.tenant_id} and webinar_id = ${w.id} and type = 'chat.message'`;
    return rows.map((r) => chatMessage({ ...r, id: Number(r.id) }));
  };

  app.post('/v1/webinars/:id/live/polls', async (c) => {
    const l = await loadV1(c);
    if (!l.w) return l.res;
    const w = l.w;
    const body = await parseBody(c, pollBody);
    if (!body.ok) return body.res;
    if (w.status !== 'live') return notLive(c, w);
    const b = body.data, actor = actorOf(c);
    let started: { poll: PollRow; e: LiveEvent } | null;
    try {
      started = await sql.begin(async (tx) => {
        const [live] = await tx`select id from webinars where id = ${w.id} and tenant_id = ${w.tenant_id} and status = 'live' for update`;
        if (!live) return null;
        const [p] = await tx<PollRow[]>`
          insert into polls (tenant_id, webinar_id, question, options, multi, actor)
          values (${w.tenant_id}, ${w.id}, ${b.question}, ${b.options}::text[], ${b.multi ?? false}, ${actor})
          returning id, question, options, multi, status, created_at, closed_at`;
        await tx`update webinars set live_state = live_state || ${tx.json({ poll_id: p!.id })} where id = ${w.id} and tenant_id = ${w.tenant_id}`;
        const e = await insertEvent(tx as unknown as Sql, { tenantId: w.tenant_id, webinarId: w.id, type: 'poll.started', actor, data: { poll_id: p!.id, question: p!.question, options: p!.options, multi: p!.multi } });
        return { poll: p!, e };
      });
    } catch (e) {
      if ((e as { code?: string }).code === '23505') return err(c, 409, 'poll_open', 'A poll is already open in this webinar; end it first (end_poll)');
      throw e;
    }
    if (!started) return notLive(c, { ...w, status: 'ended' });
    const { poll, e } = started;
    const out = { event_id: e.id, poll_id: poll.id, question: poll.question, options: poll.options, multi: poll.multi, status: poll.status, created_at: poll.created_at };
    return c.json(relayed(out, await send(w, 'poll', pollStartPayload(poll))), 201);
  });

  // Ending works after the webinar ended too, so the results can still be read; the room only hears it while live.
  // The close is atomic (update ... where status = 'open'): only the call that closes it appends poll.ended and relays;
  // any later or concurrent call gets the same results with event_id null. Results are counted after the close, and an
  // answer locks the poll row (for share), so no answer can land after the results were counted.
  app.post('/v1/webinars/:id/live/polls/:poll_id/end', async (c) => {
    const l = await loadV1(c);
    if (!l.w) return l.res;
    const w = l.w, pollId = c.req.param('poll_id');
    const [p] = UUID.test(pollId) ? await sql<PollRow[]>`
      select id, question, options, multi, status, created_at, closed_at from polls where id = ${pollId} and webinar_id = ${w.id} and tenant_id = ${w.tenant_id}` : [];
    if (!p) return err(c, 404, 'not_found', 'Poll not found in this webinar');
    const ended = await sql.begin(async (tx) => {
      const [u] = await tx<{ closed_at: Date }[]>`
        update polls set status = 'closed', closed_at = now() where id = ${p.id} and tenant_id = ${w.tenant_id} and status = 'open' returning closed_at`;
      const answers = await tx<{ choices: number[] }[]>`select choices from poll_answers where poll_id = ${p.id} and tenant_id = ${w.tenant_id}`;
      const results = pollResults(p.options, answers.map((a) => a.choices), p.multi);
      if (!u) {
        const [cur] = await tx<{ closed_at: Date | null }[]>`select closed_at from polls where id = ${p.id}`;
        return { results, closedAt: cur?.closed_at ?? p.closed_at, eventId: null };
      }
      await tx`update webinars set live_state = live_state || '{"poll_id":null}'::jsonb
               where id = ${w.id} and tenant_id = ${w.tenant_id} and live_state->>'poll_id' = ${p.id}`;
      const e = await insertEvent(tx as unknown as Sql, { tenantId: w.tenant_id, webinarId: w.id, type: 'poll.ended', actor: actorOf(c), data: { poll_id: p.id, question: p.question, options: p.options, results } });
      return { results, closedAt: u.closed_at, eventId: e.id };
    });
    const { results } = ended;
    const out = {
      event_id: ended.eventId, poll_id: p.id, question: p.question, multi: p.multi, status: 'closed' as const, closed_at: ended.closedAt, total: results.total,
      results: p.options.map((option, index) => ({ index, option, count: results.counts[index]!, pct: results.pct[index]! })),
    };
    if (ended.eventId === null || w.status !== 'live') return c.json(out);
    return c.json(relayed(out, await send(w, 'poll', pollEndPayload(p.id, results))));
  });

  app.post('/v1/webinars/:id/live/notices', async (c) => {
    const l = await loadV1(c);
    if (!l.w) return l.res;
    const w = l.w;
    const body = await parseBody(c, noticeBody);
    if (!body.ok) return body.res;
    if (w.status !== 'live') return notLive(c, w);
    const level = body.data.level ?? 'info', from = assistantName(w);
    const e = await insertEvent(sql, { tenantId: w.tenant_id, webinarId: w.id, type: 'host.notice', actor: actorOf(c), data: { text: body.data.text, level, from } });
    // Only host identities get it: listed by LiveKit, sent with destinationIdentities. Viewers never receive a notice.
    let hosts: string[] = [];
    let reachable = !!rooms.listParticipants;
    if (rooms.listParticipants) {
      try {
        hosts = (await rooms.listParticipants(roomName(w.tenant_id, w.id))).map((p) => p.identity).filter((i) => i.startsWith('host:'));
      } catch (x) {
        if ((x as { status?: number }).status !== 404) { reachable = false; console.error('livekit listParticipants failed', ...errorLog(x)); }
      }
    }
    const out = { event_id: e.id, text: body.data.text, level, from, delivered_to: hosts.length };
    const ok = reachable && (!hosts.length || (await send(w, 'notice', { t: 'notice', id: String(e.id), text: body.data.text, level, from }, hosts)));
    return c.json(relayed(ok ? out : { ...out, delivered_to: 0 }, ok), 201);
  });

  // ---------- /live/*: viewers and hosts with their LiveKit JWT ----------

  app.use('/live/*', bodyLimit({ maxSize: 16 * 1024, onError: (c) => err(c, 413, 'payload_too_large', 'Request body is larger than 16 KB') }));

  /** Identity, room and name from the LiveKit JWT (signed by us); the webinar and registration must still exist. */
  const viewerAuth = async (c: Context): Promise<Viewer | Response> => {
    const token = c.req.header('Authorization')?.match(/^Bearer (\S+)$/)?.[1];
    if (!token) return err(c, 401, 'unauthorized', 'Missing LiveKit token (Authorization: Bearer <token>)');
    let claims: Awaited<ReturnType<TokenVerifier['verify']>>;
    try { claims = await verifier.verify(token); } catch { return err(c, 401, 'unauthorized', 'Invalid or expired LiveKit token'); }
    const identity = claims.sub ?? '';
    const [tenantId = '', webinarId = ''] = (claims.video?.room ?? '').split(':');
    const role = identity.startsWith('host:') ? 'host' : identity.startsWith('viewer:') ? 'viewer' : null;
    if (!claims.video?.roomJoin || !role) return err(c, 401, 'unauthorized', 'This token is not a webinar viewer or host token');
    const w = await webinarOf(tenantId, webinarId);
    if (!w) return err(c, 404, 'not_found', 'Webinar not found');
    if (role === 'host' && await presenterRevoked(sql, identity)) return err(c, 401, 'unauthorized', 'This presenter link was revoked');
    if (role === 'host') return { w, role, identity, name: cleanName(claims.name ?? '') || hostName(w) };
    const regId = identity.slice(7);
    const [reg] = UUID.test(regId) ? await sql<{ id: string; name: string; join_token: string }[]>`
      select id, name, join_token from registrations where id = ${regId} and webinar_id = ${w.id} and tenant_id = ${w.tenant_id}` : [];
    if (!reg) return err(c, 401, 'unauthorized', 'This registration no longer exists');
    return { w, role, identity, name: cleanName(reg.name) || 'viewer', reg: { id: reg.id, join_token: reg.join_token } };
  };

  app.get('/live/state', async (c) => {
    const v = await viewerAuth(c);
    if (v instanceof Response) return v;
    const { w } = v;
    let poll: Record<string, unknown> | null = null;
    if (w.live_state.poll_id) {
      const [p] = await sql<PollRow[]>`select id, question, options, multi, status from polls where id = ${w.live_state.poll_id} and tenant_id = ${w.tenant_id} and status = 'open'`;
      if (p) {
        const [a] = v.reg ? await sql<{ choices: number[] }[]>`select choices from poll_answers where poll_id = ${p.id} and registration_id = ${v.reg.id}` : [];
        poll = { id: p.id, question: p.question, options: p.options, multi: p.multi, answered: a ? a.choices : null };
      }
    }
    const pinned = w.live_state.pinned ? pinPayload(w.live_state.pinned) : null;
    const chat = (await recentChat(sql, w.tenant_id, w.id, RECENT_CHAT)).map((m) => chatPayload(m));
    c.header('Cache-Control', 'no-store');
    return c.json({
      status: w.status, role: v.role, identity: v.identity, assistant_name: assistantName(w),
      r: v.reg?.join_token ?? null, // the viewer's own join token, appended to offer links (/c/...?r=) so clicks count in the funnel
      offer: offerView(w), pinned, poll, chat,
    });
  });

  app.post('/live/chat', async (c) => {
    const v = await viewerAuth(c);
    if (v instanceof Response) return v;
    const body = await parseBody(c, viewerChatBody);
    if (!body.ok) return body.res;
    if (v.w.status !== 'live') return notLive(c, v.w);
    const now = Date.now(), last = lastChat.get(v.identity) ?? 0;
    if (now - last < CHAT_GAP_MS) {
      c.header('Retry-After', '2');
      return err(c, 429, 'rate_limited', 'One message per 2 seconds');
    }
    // A ceiling per webinar too (security L7): many registrations of one person cannot flood the room. Hosts are exempt.
    if (v.role === 'viewer') {
      const sec = Math.floor(now / 1000), cur = webinarChat.get(v.w.id);
      const n = cur && cur.at === sec ? cur.n : 0;
      if (n >= LIVE_TIMING.webinarChatPerSecond) {
        c.header('Retry-After', '1');
        return err(c, 429, 'rate_limited', 'The chat is busy; try again in a moment');
      }
      webinarChat.set(v.w.id, { at: sec, n: n + 1 });
      if (webinarChat.size > 10_000) for (const [k, x] of webinarChat) if (x.at !== sec) webinarChat.delete(k);
    }
    lastChat.set(v.identity, now);
    if (lastChat.size > 10_000) for (const [k, t] of lastChat) if (now - t > CHAT_GAP_MS) lastChat.delete(k);
    const role: ChatRole = v.role;
    const e = await insertEvent(sql, {
      tenantId: v.w.tenant_id, webinarId: v.w.id, registrationId: v.reg?.id ?? null, type: 'chat.message', actor: role,
      data: { text: body.data.text, name: v.name, role, hidden: false },
    });
    const m = chatMessage(e);
    const out = { id: m.id, client_id: body.data.id, text: m.text, name: m.name, role: m.role, created_at: m.created_at };
    return c.json(relayed(out, await send(v.w, 'chat', chatPayload(m))), 201);
  });

  app.post('/live/chat/:event_id/hide', async (c) => {
    const v = await viewerAuth(c);
    if (v instanceof Response) return v;
    if (v.role !== 'host') return err(c, 403, 'host_only', 'Only a host can hide a message');
    const id = c.req.param('event_id');
    if (!EVENT_ID.test(id)) return err(c, 404, 'not_found', 'Message not found');
    const { w } = v;
    // Hide, its event and (a hidden message cannot stay pinned) the unpin in one transaction.
    const done = await sql.begin(async (tx) => {
      const hidden = await tx`
        update live_events set data = data || '{"hidden":true}'::jsonb
        where id = ${Number(id)} and tenant_id = ${w.tenant_id} and webinar_id = ${w.id} and type = 'chat.message' returning id`;
      if (!hidden.length) return null;
      await insertEvent(tx as unknown as Sql, { tenantId: w.tenant_id, webinarId: w.id, type: 'chat.hidden', actor: 'host', data: { event_id: Number(id) } });
      const unpinned = await tx`
        update webinars set live_state = live_state || '{"pinned":null}'::jsonb
        where id = ${w.id} and tenant_id = ${w.tenant_id} and (live_state->'pinned'->>'event_id') = ${String(Number(id))} returning id`;
      if (unpinned.length) await insertEvent(tx as unknown as Sql, { tenantId: w.tenant_id, webinarId: w.id, type: 'message.pinned', actor: 'host', data: { event_id: null } });
      return { unpinned: unpinned.length > 0 };
    });
    if (!done) return err(c, 404, 'not_found', 'Message not found');
    let ok = await send(w, 'chat', hidePayload(Number(id)));
    if (done.unpinned) ok = (await send(w, 'chat', pinPayload(null))) && ok;
    return c.json(relayed({ id: Number(id), hidden: true }, ok));
  });

  app.post('/live/polls/:poll_id/answer', async (c) => {
    const v = await viewerAuth(c);
    if (v instanceof Response) return v;
    if (v.role !== 'viewer' || !v.reg) return err(c, 403, 'viewer_only', 'Only viewers answer polls');
    const body = await parseBody(c, answerBody);
    if (!body.ok) return body.res;
    const pollId = c.req.param('poll_id'), { w } = v;
    const [p] = UUID.test(pollId) ? await sql<PollRow[]>`
      select id, question, options, multi, status from polls where id = ${pollId} and webinar_id = ${w.id} and tenant_id = ${w.tenant_id}` : [];
    if (!p) return err(c, 404, 'not_found', 'Poll not found');
    if (w.status !== 'live') return notLive(c, w); // no answers after the end (M6)
    if (p.status !== 'open') return err(c, 409, 'poll_closed', 'This poll is closed');
    const choices = [...new Set(body.data.choices)].sort((a, b) => a - b);
    if (choices.length !== body.data.choices.length || choices.some((i) => i >= p.options.length) || (!p.multi && choices.length !== 1)) {
      return err(c, 400, 'invalid_request', p.multi ? `choices: one or more different option indexes 0-${p.options.length - 1}` : `choices: exactly one option index 0-${p.options.length - 1}`);
    }
    const reg = v.reg;
    // The poll row is locked for share: end_poll (update ... where status = 'open') waits for this answer or comes
    // first, in which case the poll reads closed here. So an answer is never stored after the results were counted.
    const res = await sql.begin(async (tx) => {
      const [open] = await tx`select 1 from polls where id = ${p.id} and tenant_id = ${w.tenant_id} and status = 'open' for share`;
      if (!open) return 'closed' as const;
      const ins = await tx`
        insert into poll_answers (poll_id, tenant_id, registration_id, choices)
        values (${p.id}, ${w.tenant_id}, ${reg.id}, ${choices}::smallint[])
        on conflict (poll_id, registration_id) do nothing returning poll_id`;
      if (!ins.length) return 'answered' as const;
      await insertEvent(tx as unknown as Sql, { tenantId: w.tenant_id, webinarId: w.id, registrationId: reg.id, type: 'poll.answered', actor: 'viewer', data: { poll_id: p.id, choices } });
      return 'ok' as const;
    });
    if (res === 'closed') return err(c, 409, 'poll_closed', 'This poll is closed');
    if (res === 'answered') return err(c, 409, 'already_answered', 'You already answered this poll');
    return c.json({ poll_id: p.id, choices }, 201);
  });
}
