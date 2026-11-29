import { TrackType, type RoomServiceClient } from 'livekit-server-sdk';
import type { Sql } from './db.js';
import { errorLog } from './http.js';
import { recordWatched } from './funnel.js';

/** A webinar whose host is away this long (room closed, or no host in the room) ends for good. */
export const RESUME_WINDOW_MS = 30 * 60_000;
export type Rooms = Pick<RoomServiceClient, 'deleteRoom' | 'listParticipants'>;

export const roomName = (tenantId: string, webinarId: string) => `${tenantId}:${webinarId}`;
const notFound = (e: unknown) => (e as { status?: number }).status === 404;

/** Ends a webinar for good: deletes the LiveKit room, closes open sessions, records watch time (funnel), logs why. */
export async function endWebinar(sql: Sql, rooms: Pick<Rooms, 'deleteRoom'>, tenantId: string, webinarId: string, reason: 'webinar_ended_api' | 'webinar_ended_no_host') {
  try {
    await rooms.deleteRoom(roomName(tenantId, webinarId));
  } catch (e) {
    // A room that never started (or already closed) is fine; anything else is a real failure.
    if (!notFound(e)) throw e;
  }
  const [ended] = await sql.begin(async (tx) => {
    await tx`update attendance set left_at = now() where webinar_id = ${webinarId} and left_at is null`;
    await recordWatched(tx, webinarId);
    await tx`insert into events (tenant_id, webinar_id, type) values (${tenantId}, ${webinarId}, ${reason})`;
    return tx`update webinars set status = 'ended', ended_at = coalesce(ended_at, now()), paused_at = null
              where id = ${webinarId} and tenant_id = ${tenantId} returning *`;
  });
  return ended;
}

/**
 * One pass over the live webinars, asking LiveKit who is in each room (the webhooks miss a crash or restart).
 * Host in the room: not paused; publishing video: host_track_at = now. No host: paused since now (or earlier),
 * and after RESUME_WINDOW_MS paused the webinar ends. LiveKit unreachable: nothing changes (an outage never ends a webinar).
 */
export async function monitorLive(sql: Sql, rooms: Rooms, now = new Date()) {
  const out = { checked: 0, paused: 0, ended: 0, unreachable: 0 };
  const live = await sql<{ id: string; tenant_id: string; paused_at: Date | null }[]>`
    select id, tenant_id, paused_at from webinars where status = 'live'`;
  for (const w of live) {
    let participants: Awaited<ReturnType<Rooms['listParticipants']>> = [];
    try {
      participants = await rooms.listParticipants(roomName(w.tenant_id, w.id));
    } catch (e) {
      if (!notFound(e)) { out.unreachable++; continue; }
    }
    out.checked++;
    const hosts = participants.filter((p) => p.identity.startsWith('host:'));
    if (hosts.length) {
      const publishing = hosts.some((p) => p.tracks.some((t) => t.type === TrackType.VIDEO && !t.muted));
      await sql`update webinars set paused_at = null, host_track_at = ${publishing ? now : sql`host_track_at`}
                where id = ${w.id} and status = 'live'`;
      continue;
    }
    const since = w.paused_at ?? now;
    if (now.getTime() - since.getTime() >= RESUME_WINDOW_MS) {
      await endWebinar(sql, rooms, w.tenant_id, w.id, 'webinar_ended_no_host');
      out.ended++;
    } else {
      if (!w.paused_at) await sql`update webinars set paused_at = ${now} where id = ${w.id} and status = 'live' and paused_at is null`;
      out.paused++;
    }
  }
  return out;
}

/** Runs monitorLive inside the API process. Passes never overlap. */
export function startLiveMonitor(sql: Sql, rooms: Rooms, everyMs = 30_000): () => void {
  let busy = false;
  const timer = setInterval(async () => {
    if (busy) return;
    busy = true;
    try { await monitorLive(sql, rooms); } catch (e) { console.error('live monitor pass failed', ...errorLog(e)); } finally { busy = false; }
  }, everyMs);
  timer.unref();
  return () => clearInterval(timer);
}
