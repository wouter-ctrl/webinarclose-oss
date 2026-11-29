import type { Context, Hono } from 'hono';
import type { TransactionSql } from 'postgres';
import { z } from 'zod';
import type { AgenticCtx } from './agentic.js';
import type { Sql } from './db.js';
import { err, invalid, parseBody, type Env } from './http.js';
import { UUID, withRefCodeRetry } from './app.js';
import { answersField, sourceFields, trackReg } from './funnel.js';
import { enqueueRegistration } from './mail.js';
import { resolveFields, validateAnswers, type WebinarRow } from './page.js';
import { apiRegDailyCap, type Plan } from './plans.js';
import { csvCell } from './host.js';
import { scopeAtLeast } from './scopes.js';

type Q = Sql | TransactionSql;

// ---------- shared helpers (also used by src/app.ts) ----------

/** Strict query string: unknown parameters are a 400 like unknown body fields. */
export function parseQuery<T extends z.ZodType>(c: Context, schema: T) {
  const parsed = schema.safeParse(c.req.query());
  return parsed.success
    ? { ok: true as const, data: parsed.data as z.infer<T> }
    : { ok: false as const, res: invalid(c, parsed.error) };
}

/**
 * Opaque keyset cursor: base64url of [sort key, id]. The sort key is the timestamp as Postgres prints it
 * (to_json, microseconds kept), so a page boundary never repeats or skips a row the way a JS Date (ms) would.
 */
export const encodeCursor = (key: string, id: string) => Buffer.from(JSON.stringify([key, id])).toString('base64url');
export function decodeCursor(s: string): { key: string; id: string } | undefined {
  try {
    const v = JSON.parse(Buffer.from(s, 'base64url').toString('utf8')) as unknown;
    if (!Array.isArray(v) || v.length !== 2 || typeof v[0] !== 'string' || typeof v[1] !== 'string') return undefined;
    if (!UUID.test(v[1]) || Number.isNaN(Date.parse(v[0]))) return undefined;
    return { key: v[0], id: v[1] };
  } catch { return undefined; }
}
export const badCursor = (c: Context) =>
  err(c, 400, 'invalid_request', 'cursor is invalid; pass next_cursor from the previous page unchanged', { fieldErrors: { cursor: ['invalid cursor'] } });

export const cursorField = z.string().min(1).max(500);
export const boolParam = z.enum(['true', 'false']).transform((v) => v === 'true');

/** Body of one API registration (POST .../registrations and each import row). */
export const registrationInput = z.object({
  email: z.email().max(320).transform((e) => e.toLowerCase()),
  name: z.string().trim().min(1).max(200),
  notify: z.boolean().optional(), // false: no Webinarclose mails for this registrant (you send your own)
  answers: answersField, // custom fields (page.fields), validated against the webinar
  ...sourceFields,
}).strict();
export type RegistrationInput = z.infer<typeof registrationInput>;

/**
 * Takes the per-tenant advisory lock for new API registrations and answers how many were made in the last 24 h
 * and the plan's cap (plans.ts). Count and insert run under this lock, so parallel requests cannot all pass the count.
 */
export async function lockApiRegistrations(tx: Q, tenantId: string) {
  await tx`select pg_advisory_xact_lock(hashtext(${`apireg:${tenantId}`}))`;
  const [r] = await tx<{ n: number; plan: Plan | null }[]>`
    select (select count(*)::int from registrations where tenant_id = ${tenantId} and source = 'api'
              and created_at > now() - interval '24 hours') as n, -- db clock, like created_at
           (select plan from tenants where id = ${tenantId}) as plan`;
  return { used: r!.n, cap: apiRegDailyCap(r!.plan) };
}

export const isKnownRegistration = async (tx: Q, tenantId: string, webinarId: string, email: string) =>
  (await tx`select 1 from registrations where tenant_id = ${tenantId} and webinar_id = ${webinarId} and email = ${email}`).length > 0;

type RegRow = Record<string, unknown> & { id: string; tenant_id: string; webinar_id: string; join_token: string; notify: boolean; utm: Record<string, string>; ref: string | null };

/**
 * Insert one API registration, idempotent on (webinar, email). onDuplicate 'update' (POST behaviour): the name is
 * replaced, notify only when given, answers merge; the source (utm, ref, referrer) is first touch and never
 * overwritten. 'skip': an existing registration is left as it is. Savepoint: a ref_code clash retries inside the
 * caller's transaction. created_at is clock_timestamp(), not now(): an import inserts all rows in one transaction, and
 * with one shared now() the list order (created_at, id) of those rows would follow the random uuid, not the file.
 */
export async function upsertApiRegistration(tx: TransactionSql, tenantId: string, webinarId: string,
  b: Omit<RegistrationInput, 'answers'> & { answers: Record<string, unknown> }, onDuplicate: 'update' | 'skip'): Promise<{ row: RegRow; created: boolean }> {
  const [row] = await withRefCodeRetry((refCode) => tx.savepoint((sp) => sp<(RegRow & { created: boolean })[]>`
    insert into registrations (tenant_id, webinar_id, email, name, notify, answers, utm, ref, referrer, ref_code, created_at)
    values (${tenantId}, ${webinarId}, ${b.email}, ${b.name}, ${b.notify ?? true}, ${sp.json(b.answers as never)}, ${sp.json((b.utm ?? {}) as never)}, ${b.ref ?? null}, ${b.referrer ?? null}, ${refCode ?? sp`default`}, clock_timestamp())
    ${onDuplicate === 'update'
      ? sp`on conflict (webinar_id, email) do update set name = excluded.name, notify = coalesce(${b.notify ?? null}::boolean, registrations.notify),
           answers = registrations.answers || excluded.answers`
      : sp`on conflict (webinar_id, email) do nothing`}
    returning *, (xmax = 0) as created`));
  if (row) {
    const { created, ...rest } = row;
    return { row: rest as RegRow, created };
  }
  const [existing] = await tx<RegRow[]>`select * from registrations where tenant_id = ${tenantId} and webinar_id = ${webinarId} and email = ${b.email}`;
  return { row: existing!, created: false };
}

/** Mails (unless off for the webinar or the registrant) and the funnel event for a new registration. */
export async function afterCreated(sql: Sql, reg: RegRow, w: WebinarRow, now: Date, surface: 'api' | 'import') {
  await enqueueRegistration(sql, reg as never, w, now);
  await trackReg(sql, reg as never, 'registered', { surface });
}

// ---------- routes ----------

const listQuery = z.object({
  q: z.string().trim().min(1).max(200).optional(), // substring of email or name, case-insensitive
  attended: boolParam.optional(),
  source: z.enum(['api', 'public']).optional(),
  utm_source: z.string().min(1).max(200).optional(),
  limit: z.coerce.number().int().min(1).max(5000).optional(),
  cursor: cursorField.optional(),
}).strict();

export const IMPORT_MAX_ROWS = 500;
const importBody = z.object({
  rows: z.array(z.unknown()).min(1).max(IMPORT_MAX_ROWS),
  on_duplicate: z.enum(['skip', 'update']).optional(),
}).strict();
export const EXPORT_MAX_ROWS = 5000;
const exportQuery = z.object({ format: z.enum(['json', 'csv']).optional() }).strict();

type ImportResult = {
  index: number; email: string | null; status: 'created' | 'updated' | 'skipped' | 'invalid' | 'capped';
  registration_id?: string; error?: { code: string; message: string; details?: unknown };
};

/** Registrant list filters + cursor paging, import and export (PLAN.md section 2, owner WPB). */
export function registerRegistrants(app: Hono<Env>, ctx: AgenticCtx): void {
  const { sql } = ctx;
  const owned = async (c: Context<Env>) => {
    const id = c.req.param('id') ?? '';
    if (!UUID.test(id)) return undefined;
    const [w] = await sql<WebinarRow[]>`select * from webinars where id = ${id} and tenant_id = ${c.var.tenantId}`;
    return w;
  };

  // Without limit and cursor: every registration, oldest first (the original behaviour, used by the host app).
  app.get('/v1/webinars/:id/registrations', async (c) => {
    const w = await owned(c);
    if (!w) return err(c, 404, 'not_found', 'Webinar not found');
    const query = parseQuery(c, listQuery);
    if (!query.ok) return query.res;
    const f = query.data;
    const cur = f.cursor ? decodeCursor(f.cursor) : undefined;
    if (f.cursor && !cur) return badCursor(c);
    const limit = f.limit ?? (cur ? EXPORT_MAX_ROWS : undefined);
    const t = c.var.tenantId;
    const rows = await sql<(Record<string, unknown> & { id: string; _k: string })[]>`
      select r.*, to_json(r.created_at)#>>'{}' as _k from registrations r
      where r.webinar_id = ${w.id} and r.tenant_id = ${t}
        ${f.q ? sql`and (position(lower(${f.q}) in lower(r.email)) > 0 or position(lower(${f.q}) in lower(r.name)) > 0)` : sql``}
        ${f.attended === undefined ? sql`` : sql`and ${f.attended ? sql`` : sql`not`} exists (select 1 from attendance a where a.registration_id = r.id and a.tenant_id = ${t})`}
        ${f.source ? sql`and r.source = ${f.source}` : sql``}
        ${f.utm_source ? sql`and r.utm->>'source' = ${f.utm_source}` : sql``}
        ${cur ? sql`and (r.created_at, r.id) > (${cur.key}::timestamptz, ${cur.id}::uuid)` : sql``}
      order by r.created_at, r.id
      ${limit ? sql`limit ${limit + 1}` : sql``}`;
    const more = limit !== undefined && rows.length > limit;
    const page = more ? rows.slice(0, limit) : rows;
    const last = page.at(-1);
    // join_token and unsub_token let whoever holds them join or unsubscribe as the person: write scope and up only
    // (a read key is for reporting). The host app (a session, admin) does not use them either.
    const tokens = scopeAtLeast(c.var.scope, 'write');
    const view = ({ _k, join_token, unsub_token, ...r }: Record<string, unknown>) => (tokens ? { ...r, join_token, unsub_token } : r);
    return c.json({ data: page.map(view), next_cursor: more && last ? encodeCursor(last._k, last.id) : null });
  });

  app.post('/v1/webinars/:id/registrations/import', async (c) => {
    const w = await owned(c);
    if (!w) return err(c, 404, 'not_found', 'Webinar not found');
    const body = await parseBody(c, importBody);
    if (!body.ok) return body.res;
    const onDuplicate = body.data.on_duplicate ?? 'skip';
    const fieldsDef = resolveFields(w.page);
    const t = c.var.tenantId;
    const created: RegRow[] = [];
    const { results, cap } = await sql.begin(async (tx) => {
      const budget = await lockApiRegistrations(tx, t);
      const out: ImportResult[] = [];
      for (const [index, raw] of body.data.rows.entries()) {
        const rawEmail = raw && typeof raw === 'object' && typeof (raw as { email?: unknown }).email === 'string' ? (raw as { email: string }).email : null;
        const parsed = registrationInput.safeParse(raw);
        if (!parsed.success) {
          const unknown = parsed.error.issues.flatMap((i) => (i.code === 'unrecognized_keys' ? i.keys : []));
          out.push({ index, email: rawEmail, status: 'invalid', error: { code: 'invalid_request',
            message: unknown.length ? `Unknown field(s): ${unknown.join(', ')}` : 'Row is invalid', details: z.flattenError(parsed.error) } });
          continue;
        }
        const r = parsed.data;
        const checked = validateAnswers(fieldsDef, r.answers ?? {});
        if (!checked.ok) {
          out.push({ index, email: r.email, status: 'invalid', error: { code: 'invalid_request', message: 'Invalid answers', details: { answers: checked.errors } } });
          continue;
        }
        const known = await isKnownRegistration(tx, t, w.id, r.email);
        if (!known && budget.used >= budget.cap) {
          out.push({ index, email: r.email, status: 'capped', error: { code: 'tenant_daily_cap', message: `Daily cap of ${budget.cap} API registrations (24 h) reached` } });
          continue;
        }
        const res = await upsertApiRegistration(tx, t, w.id, { ...r, answers: checked.answers }, onDuplicate);
        if (res.created) { budget.used++; created.push(res.row); }
        out.push({ index, email: r.email, status: res.created ? 'created' : onDuplicate === 'update' ? 'updated' : 'skipped', registration_id: res.row.id });
      }
      return { results: out, cap: budget };
    });
    // Mails only for new registrations, like POST .../registrations (respects emails_enabled and notify).
    for (const reg of created) await afterCreated(sql, reg, w, ctx.now(), 'import');
    const counts = { created: 0, updated: 0, skipped: 0, invalid: 0, capped: 0 };
    for (const r of results) counts[r.status]++;
    return c.json({ webinar_id: w.id, on_duplicate: onDuplicate, counts, daily_cap: { cap: cap.cap, used: cap.used }, results });
  });

  app.get('/v1/webinars/:id/registrations/export', async (c) => {
    const w = await owned(c);
    if (!w) return err(c, 404, 'not_found', 'Webinar not found');
    const query = parseQuery(c, exportQuery);
    if (!query.ok) return query.res;
    const t = c.var.tenantId;
    // Never join_token or unsub_token: capabilities that would let whoever holds the file act as the registrant.
    const rows = await sql<{ id: string; name: string; email: string; answers: Record<string, unknown>; utm: Record<string, string>;
      source: string; notify: boolean; created_at: Date; unsubscribed_at: Date | null; seconds_watched: number }[]>`
      select r.id, r.name, r.email, r.answers, r.utm, r.source, r.notify, r.created_at, r.unsubscribed_at,
             coalesce(sum(coalesce(a.seconds, extract(epoch from ${ctx.now()}::timestamptz - a.joined_at)::int)), 0)::int as seconds_watched
      from registrations r left join attendance a on a.registration_id = r.id and a.tenant_id = r.tenant_id
      where r.webinar_id = ${w.id} and r.tenant_id = ${t}
      group by r.id order by r.created_at, r.id limit ${EXPORT_MAX_ROWS + 1}`;
    const truncated = rows.length > EXPORT_MAX_ROWS;
    const list = rows.slice(0, EXPORT_MAX_ROWS);
    c.header('Cache-Control', 'no-store');
    if (query.data.format === 'csv') {
      // Same columns as the host app's registrants.csv; cells are quoted and formulas defused (csvCell).
      const keys = [...new Set([...(w.page.fields ?? []).map((f) => f.key), ...list.flatMap((r) => Object.keys(r.answers))])];
      const header = ['name', 'email', ...keys, 'utm_source', 'utm_medium', 'utm_campaign', 'registered_at', 'minutes_watched'];
      const lines = [header, ...list.map((r) => [r.name, r.email, ...keys.map((k) => r.answers[k] ?? ''), r.utm.source ?? '', r.utm.medium ?? '', r.utm.campaign ?? '',
        r.created_at.toISOString(), String(Math.round(r.seconds_watched / 60))])];
      c.header('Content-Type', 'text/csv; charset=utf-8');
      c.header('Content-Disposition', `attachment; filename="${w.slug}-registrants.csv"`);
      if (truncated) c.header('Webinarclose-Truncated', 'true');
      return c.body('﻿' + lines.map((l) => l.map(csvCell).join(',')).join('\r\n') + '\r\n');
    }
    return c.json({
      webinar_id: w.id, count: list.length, truncated,
      data: list.map((r) => ({
        registration_id: r.id, name: r.name, email: r.email, answers: r.answers, utm: r.utm, source: r.source, notify: r.notify,
        unsubscribed: r.unsubscribed_at !== null, registered_at: r.created_at, attended: r.seconds_watched > 0,
        minutes_watched: Math.round(r.seconds_watched / 6) / 10,
      })),
    });
  });
}
