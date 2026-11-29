import type { Context, Hono } from 'hono';
import { z } from 'zod';
import type { AgenticCtx } from './agentic.js';
import { UUID } from './app.js';
import { err, invalid, parseBody, type Env } from './http.js';
import { mailCopyFor, type MailKind } from './mail-templates.js';
import { MERGE_KEYS, merge, mergePage, mergeVars, type WebinarRow } from './page.js';

/**
 * Registrant mail texts per webinar (PLAN.md section 2, owner WP3): GET/PATCH /v1/webinars/:id/emails read and write
 * page.mail (the same overrides PATCH /v1/webinars/:id/page takes, validated by mergePage), and
 * POST /v1/webinars/:id/emails/test sends one sample to the account owner's own address (tenants.billing_email), never
 * to an address from the request.
 */

export const MAIL_KINDS = ['confirmation', 'reminder_24h', 'reminder_1h', 'live'] as const satisfies readonly MailKind[];
/** Minutes relative to the webinar start; null = right after registration. Same schedule as src/mail.ts DUE. */
const OFFSET_MIN: Record<(typeof MAIL_KINDS)[number], number | null> = { confirmation: null, reminder_24h: -24 * 60, reminder_1h: -60, live: 0 };
export const TEST_MAILS_PER_HOUR = 10;

type Webinar = WebinarRow & { emails_enabled: boolean };
const textPatch = z.object({ subject: z.string().nullable().optional(), intro: z.string().nullable().optional() }).strict();
const emailsPatch = z.object(Object.fromEntries(MAIL_KINDS.map((k) => [k, textPatch.nullable().optional()])) as Record<(typeof MAIL_KINDS)[number], z.ZodOptional<z.ZodNullable<typeof textPatch>>>)
  .strict().refine((b) => Object.keys(b).length > 0, `give at least one of ${MAIL_KINDS.join(', ')}`);
const testBody = z.object({ kind: z.enum(MAIL_KINDS) }).strict();

/** What GET answers: per kind the effective text (override or default template), the default, and a preview. */
export function emailTexts(w: Webinar, host: string) {
  const t = mailCopyFor(w.page.language);
  const vars = mergeVars(w, host); // no person: {first_name} and friends show their fallback
  const field = (own: string | undefined, def: string) => {
    const effective = own ?? def;
    return { effective, default: def, overridden: own !== undefined, preview: merge(effective, vars) };
  };
  return {
    webinar_id: w.id,
    language: w.page.language ?? 'en',
    emails_enabled: w.emails_enabled,
    merge_fields: [...MERGE_KEYS, ...(w.page.fields ?? []).map((f) => f.key)],
    kinds: MAIL_KINDS.map((kind) => {
      const own = w.page.mail?.[kind];
      const off = OFFSET_MIN[kind];
      return {
        kind,
        send: {
          when: off === null ? 'on_registration' : off < 0 ? 'before_start' : 'at_start',
          offset_minutes: off,
          scheduled_at: off === null ? null : new Date(w.starts_at.getTime() + off * 60_000).toISOString(),
        },
        subject: field(own?.subject, t[`subject_${kind}`]),
        intro: field(own?.intro, t[`intro_${kind}`]),
      };
    }),
  };
}

export function registerEmailsApi(app: Hono<Env>, ctx: AgenticCtx): void {
  const { sql, now } = ctx;
  const load = async (c: Context<Env>) => {
    const id = c.req.param('id') ?? '';
    if (!UUID.test(id)) return undefined;
    const [w] = await sql<(Webinar & { tenant_name: string })[]>`
      select w.*, t.name as tenant_name from webinars w join tenants t on t.id = w.tenant_id where w.id = ${id} and w.tenant_id = ${c.var.tenantId}`;
    return w;
  };

  app.get('/v1/webinars/:id/emails', async (c) => {
    const w = await load(c);
    return w ? c.json(emailTexts(w, w.tenant_name)) : err(c, 404, 'not_found', 'Webinar not found');
  });

  // Per kind: a field set to a string overrides, null resets that field to the default; a kind set to null resets both.
  app.patch('/v1/webinars/:id/emails', async (c) => {
    const w = await load(c);
    if (!w) return err(c, 404, 'not_found', 'Webinar not found');
    const body = await parseBody(c, emailsPatch);
    if (!body.ok) return body.res;
    // Read-modify-write under a row lock (code review L8): a concurrent PATCH /page or /emails is never lost.
    const res = await sql.begin(async (tx) => {
      const [cur] = await tx<Webinar[]>`select * from webinars where id = ${w.id} and tenant_id = ${c.var.tenantId} for update`;
      if (!cur) return { missing: true as const };
      const out = applyMail(cur, body.data);
      if (!out.success) return { error: out.error };
      const [u] = await tx<Webinar[]>`update webinars set page = ${tx.json(out.data as never)}
                                      where id = ${w.id} and tenant_id = ${c.var.tenantId} returning *`;
      return { row: u! };
    });
    if ('missing' in res) return err(c, 404, 'not_found', 'Webinar not found');
    if ('error' in res) return invalid(c, res.error!);
    return c.json(emailTexts(res.row, w.tenant_name));
  });

  /** page.mail with the PATCH applied, validated like PATCH /v1/webinars/:id/page (lengths, one-line subjects, merge fields). */
  const applyMail = (w: Webinar, patch: z.infer<typeof emailsPatch>) => {
    const mail: Record<string, Record<string, string>> = structuredClone(w.page.mail ?? {}) as never;
    for (const [kind, p] of Object.entries(patch)) {
      if (p === undefined) continue;
      if (p === null) { delete mail[kind]; continue; }
      const next = { ...mail[kind] };
      for (const [f, v] of Object.entries(p)) {
        if (v === null) delete next[f];
        else if (v !== undefined) next[f] = v;
      }
      if (Object.keys(next).length) mail[kind] = next;
      else delete mail[kind];
    }
    return mergePage(w.page, { mail: Object.keys(mail).length ? mail : null });
  };

  app.post('/v1/webinars/:id/emails/test', async (c) => {
    const w = await load(c);
    if (!w) return err(c, 404, 'not_found', 'Webinar not found');
    const body = await parseBody(c, testBody);
    if (!body.ok) return body.res;
    const t = c.var.tenantId;
    const [tenant] = await sql<{ billing_email: string | null }[]>`select billing_email from tenants where id = ${t}`;
    const to = tenant?.billing_email?.trim().toLowerCase();
    if (!to) return err(c, 409, 'no_account_email', 'This account has no email address, so test mails have nowhere to go. It is set by the Stripe checkout.');
    const at = now();
    // Count and insert under a per-tenant advisory lock (code review L7): parallel requests cannot pass the limit together.
    const m = await sql.begin(async (tx) => {
      await tx`select pg_advisory_xact_lock(hashtext(${`testmail:${t}`}))`;
      const [sent] = await tx<{ n: number }[]>`
        select count(*)::int as n from mail_outbox where tenant_id = ${t} and kind = 'test' and created_at > ${new Date(at.getTime() - 3_600_000)}`;
      if (sent!.n >= TEST_MAILS_PER_HOUR) return null;
      const [row] = await tx<{ id: string }[]>`
        insert into mail_outbox (tenant_id, kind, to_email, lang, send_at, next_attempt_at, meta, created_at)
        values (${t}, 'test', ${to}, ${w.page.language === 'nl' ? 'nl' : 'en'}, ${at}, ${at}, ${tx.json({ webinar_id: w.id, kind: body.data.kind })}, ${at})
        returning id`;
      return row!;
    });
    if (!m) return err(c, 429, 'rate_limited', `At most ${TEST_MAILS_PER_HOUR} test mails per hour; try again later`);
    return c.json({ queued: true, id: m.id, kind: body.data.kind, to, webinar_id: w.id }, 202);
  });
}
