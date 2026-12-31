import type { Hono } from 'hono';
import { z } from 'zod';
import type { Sql } from './db.js';
import { err, parseBody, type Env } from './http.js';
import { UUID, type Config, type Deps } from './app.js';
import { hashKey } from './keys.js';
import { newToken } from './session.js';
import { roomName } from './live.js';

/** Extra presenters per webinar; with the owner that makes 3. */
export const MAX_PRESENTER_LINKS = 2;
const createBody = z.object({ name: z.string().trim().min(1).max(80) }).strict();

type Rooms = NonNullable<Deps['rooms']>;

/** A revoked link's JWT stays valid until it expires: these two close that hole. */
export async function presenterRevoked(sql: Sql, identity: string) {
  const id = identity.startsWith('host:') ? identity.slice(5) : '';
  if (!UUID.test(id)) return false;
  const rows = await sql`select 1 from presenter_links where id = ${id} and revoked_at is not null`;
  return rows.length > 0;
}

export async function kickPresenter(rooms: Rooms, tenantId: string, webinarId: string, identity: string) {
  try {
    await rooms.removeParticipant?.(roomName(tenantId, webinarId), identity);
  } catch { /* not in the room (or no room yet) */ }
}

export function registerPresenters(app: Hono<Env>, sql: Sql, cfg: Config, rooms: Rooms) {
  const webinarOf = async (tenantId: string, id: string) => {
    if (!UUID.test(id)) return undefined;
    const [w] = await sql<{ id: string; status: string }[]>`select id, status from webinars where id = ${id} and tenant_id = ${tenantId}`;
    return w;
  };

  app.get('/v1/webinars/:id/presenters', async (c) => {
    const w = await webinarOf(c.var.tenantId, c.req.param('id'));
    if (!w) return err(c, 404, 'not_found', 'Webinar not found');
    const presenters = await sql`
      select id, name, created_at from presenter_links
      where webinar_id = ${w.id} and tenant_id = ${c.var.tenantId} and revoked_at is null order by created_at, id`;
    return c.json({ presenters });
  });

  app.post('/v1/webinars/:id/presenters', async (c) => {
    const tenantId = c.var.tenantId;
    const w = await webinarOf(tenantId, c.req.param('id'));
    if (!w) return err(c, 404, 'not_found', 'Webinar not found');
    if (w.status === 'ended') return err(c, 409, 'webinar_ended', 'Webinar has ended');
    const body = await parseBody(c, createBody);
    if (!body.ok) return body.res;
    const token = newToken();
    const row = await sql.begin(async (tx) => {
      await tx`select 1 from webinars where id = ${w.id} for update`; // two creates at once must not pass the limit
      const [n] = await tx<{ n: number }[]>`select count(*)::int as n from presenter_links where webinar_id = ${w.id} and revoked_at is null`;
      if (n!.n >= MAX_PRESENTER_LINKS) return undefined;
      const [r] = await tx<{ id: string; name: string; created_at: Date }[]>`
        insert into presenter_links (tenant_id, webinar_id, name, token_hash)
        values (${tenantId}, ${w.id}, ${body.data.name}, ${hashKey(token)}) returning id, name, created_at`;
      return r!;
    });
    if (!row) return err(c, 409, 'presenter_limit', `A webinar has at most ${MAX_PRESENTER_LINKS} presenter links; revoke one first`);
    return c.json({ ...row, url: `${cfg.publicUrl ?? new URL(c.req.url).origin}/studio/${token}` }, 201);
  });

  app.delete('/v1/webinars/:id/presenters/:pid', async (c) => {
    const tenantId = c.var.tenantId;
    const w = await webinarOf(tenantId, c.req.param('id'));
    const pid = c.req.param('pid');
    const [r] = w && UUID.test(pid) ? await sql<{ id: string }[]>`
      update presenter_links set revoked_at = coalesce(revoked_at, now())
      where id = ${pid} and webinar_id = ${w.id} and tenant_id = ${tenantId} returning id` : [];
    if (!r) return err(c, 404, 'not_found', 'Presenter link not found');
    await kickPresenter(rooms, tenantId, w!.id, `host:${r.id}`);
    return c.json({ id: r.id, revoked: true });
  });
}
