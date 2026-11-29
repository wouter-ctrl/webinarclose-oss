import type { Sql } from './db.js';

/**
 * The live event stream (PLAN.md section 0.5, table live_events from migration 014): cursor queries, the payloads
 * sent to LiveKit clients (section 5) and the poll results math. Triggers append registration, funnel and webinar
 * status events; src/live-agent.ts inserts chat, offer, pin, poll and notice events itself.
 */

export const EVENT_TYPES = [
  'registration.created', 'webinar.live', 'webinar.ended', 'viewer.joined', 'viewer.left', 'cta.clicked',
  'chat.message', 'chat.hidden', 'message.pinned', 'offer.shown', 'offer.hidden', 'poll.started',
  'poll.answered', 'poll.ended', 'host.notice', 'followup.sent',
] as const;
export type EventType = (typeof EVENT_TYPES)[number];
export type EventActor = 'viewer' | 'host' | 'assistant' | 'api' | 'system';
export type ChatRole = 'viewer' | 'host' | 'assistant';

export interface LiveEvent {
  id: number; type: EventType; actor: EventActor; registration_id: string | null; data: Record<string, unknown>; created_at: Date;
}
export interface ChatMessage { id: number; created_at: Date; name: string; role: ChatRole; text: string; hidden: boolean; registration_id: string | null }
export interface LiveState {
  offer?: { cta_key: string; headline: string | null; shown_at: string } | null;
  pinned?: { event_id: number; text: string; name: string; role: ChatRole } | null;
  poll_id?: string | null;
}
export interface PollRow { id: string; question: string; options: string[]; multi: boolean; status: 'open' | 'closed'; created_at: Date; closed_at: Date | null }
export interface PollResults { counts: number[]; pct: number[]; total: number }

type Row = Omit<LiveEvent, 'id'> & { id: string | number };
const toEvent = (r: Row): LiveEvent => ({ ...r, id: Number(r.id) }); // bigint arrives as a string

/** Appends one event and returns it. */
export async function insertEvent(sql: Sql, e: { tenantId: string; webinarId: string; registrationId?: string | null; type: EventType; actor: EventActor; data: Record<string, unknown> }): Promise<LiveEvent> {
  const [r] = await sql<Row[]>`
    insert into live_events (tenant_id, webinar_id, registration_id, type, actor, data)
    values (${e.tenantId}, ${e.webinarId}, ${e.registrationId ?? null}, ${e.type}, ${e.actor}, ${sql.json(e.data as never)})
    returning id, type, actor, registration_id, data, created_at`;
  return toEvent(r!);
}

/** Events of one webinar after a cursor (event id), oldest first, optionally only some types. */
export async function listEvents(sql: Sql, tenantId: string, webinarId: string, o: { after: number; types?: readonly string[]; limit: number }): Promise<LiveEvent[]> {
  const rows = await sql<Row[]>`
    select id, type, actor, registration_id, data, created_at from live_events
    where tenant_id = ${tenantId} and webinar_id = ${webinarId} and id > ${o.after}
      ${o.types?.length ? sql`and type in ${sql(o.types as string[])}` : sql``}
    order by id limit ${o.limit}`;
  return rows.map(toEvent);
}

/** Chat messages of one webinar after a cursor, oldest first. */
export async function listChat(sql: Sql, tenantId: string, webinarId: string, o: { after: number; limit: number; includeHidden: boolean }): Promise<ChatMessage[]> {
  const rows = await sql<Row[]>`
    select id, type, actor, registration_id, data, created_at from live_events
    where tenant_id = ${tenantId} and webinar_id = ${webinarId} and type = 'chat.message' and id > ${o.after}
      ${o.includeHidden ? sql`` : sql`and coalesce((data->>'hidden')::boolean, false) = false`}
    order by id limit ${o.limit}`;
  return rows.map((r) => chatMessage(toEvent(r)));
}

/** The newest visible chat messages, oldest first (late joiners and reconnects see the recent conversation). */
export async function recentChat(sql: Sql, tenantId: string, webinarId: string, n: number): Promise<ChatMessage[]> {
  const rows = await sql<Row[]>`
    select id, type, actor, registration_id, data, created_at from live_events
    where tenant_id = ${tenantId} and webinar_id = ${webinarId} and type = 'chat.message'
      and coalesce((data->>'hidden')::boolean, false) = false
    order by id desc limit ${n}`;
  return rows.reverse().map((r) => chatMessage(toEvent(r)));
}

export const chatMessage = (e: LiveEvent): ChatMessage => ({
  id: e.id, created_at: e.created_at, name: String(e.data.name ?? ''), role: (e.data.role as ChatRole) ?? 'viewer',
  text: String(e.data.text ?? ''), hidden: e.data.hidden === true, registration_id: e.registration_id,
});

/** Viewers connected right now: open attendance sessions, one per registration. */
export async function viewersNow(sql: Sql, webinarId: string): Promise<number> {
  const [r] = await sql<{ n: number }[]>`
    select count(distinct registration_id)::int as n from attendance where webinar_id = ${webinarId} and left_at is null`;
  return r!.n;
}

/**
 * Poll results from the answers (each a list of option indexes). total = people who answered; pct per option is
 * the share of those people. Single choice: largest remainder, so the percentages add up to exactly 100.
 */
export function pollResults(options: readonly string[], answers: readonly (readonly number[])[], multi: boolean): PollResults {
  const counts = options.map(() => 0);
  for (const a of answers) for (const i of new Set(a)) if (i >= 0 && i < counts.length) counts[i]!++;
  const total = answers.length;
  if (!total) return { counts, pct: counts.map(() => 0), total };
  const exact = counts.map((n) => (n / total) * 100);
  const pct = exact.map(Math.floor);
  if (!multi) {
    let left = 100 - pct.reduce((s, x) => s + x, 0);
    const order = exact.map((x, i) => ({ i, rest: x - Math.floor(x) })).filter((x) => x.rest > 0).sort((a, b) => b.rest - a.rest || a.i - b.i);
    for (const { i } of order) { if (left <= 0) break; pct[i]!++; left--; }
  } else {
    for (let i = 0; i < pct.length; i++) pct[i] = Math.round(exact[i]!);
  }
  return { counts, pct, total };
}

// ---------- LiveKit data payloads (topic -> clients, server-sent only; PLAN.md section 5) ----------

export const chatPayload = (m: Pick<ChatMessage, 'id' | 'text' | 'name' | 'role' | 'created_at'>) =>
  ({ t: 'msg', id: String(m.id), text: m.text, name: m.name, role: m.role, at: m.created_at.toISOString() });
export const hidePayload = (id: number) => ({ t: 'hide', id: String(id) });
export const pinPayload = (p: NonNullable<LiveState['pinned']> | null) =>
  (p ? { t: 'pin', id: String(p.event_id), text: p.text, name: p.name, role: p.role } : { t: 'unpin' });
/** href goes through /c so a click is logged in the funnel; the player appends ?r=<join token>. */
export const offerPayload = (webinarId: string, cta: { key: string; label: string }, headline: string | null) =>
  ({ t: 'show', key: cta.key, label: cta.label, headline, href: `/c/${webinarId}/${cta.key}` });
export const pollStartPayload = (p: Pick<PollRow, 'id' | 'question' | 'options' | 'multi'>) =>
  ({ t: 'start', id: p.id, question: p.question, options: p.options, multi: p.multi });
export const pollEndPayload = (id: string, results: PollResults) => ({ t: 'end', id, results });

/** Strips control and bidi-override characters and trims, like public/assets/chat.js clean(). */
export const cleanText = (s: string) => s.replace(/[\u0000-\u0008\u000B-\u001F\u007F‪-‮⁦-⁩]/g, '').trim();
/** A display name on one line, at most 80 characters. */
export const cleanName = (s: string) => Array.from(cleanText(s).replace(/\s+/g, ' ')).slice(0, 80).join('').trim();
