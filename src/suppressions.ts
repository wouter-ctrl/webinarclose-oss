import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Hono } from 'hono';
import type { Sql } from './db.js';
import { err, type Env } from './http.js';

const SIGNATURE_TOLERANCE_S = 300;

export interface SvixHeaders { id?: string; timestamp?: string; signature?: string }

/** Svix key: the part after whsec_, base64. */
const svixKey = (secret: string) => Buffer.from(secret.startsWith('whsec_') ? secret.slice(6) : secret, 'base64');

/**
 * Verifies a Resend (Svix) webhook: HMAC-SHA256 over `${svix-id}.${svix-timestamp}.${rawBody}` with the
 * base64 secret, base64 signatures `v1,<sig>` separated by spaces, constant-time compare, 5 min tolerance.
 */
export function verifySvixSignature(rawBody: string, h: SvixHeaders, secret: string, now = Date.now()): boolean {
  if (!h.id || !h.timestamp || !h.signature) return false;
  const t = Number(h.timestamp);
  if (!Number.isInteger(t) || Math.abs(Math.floor(now / 1000) - t) > SIGNATURE_TOLERANCE_S) return false;
  const expected = createHmac('sha256', svixKey(secret)).update(`${h.id}.${t}.${rawBody}`).digest();
  return h.signature.split(' ').some((part) => {
    const [v, sig] = part.split(',');
    if (v !== 'v1' || !sig) return false;
    const got = Buffer.from(sig, 'base64');
    return got.length === expected.length && timingSafeEqual(got, expected);
  });
}

/** Test helper and docs: Svix headers for a body. */
export function signSvixPayload(rawBody: string, secret: string, id: string, t = Math.floor(Date.now() / 1000)): Record<string, string> {
  const sig = createHmac('sha256', svixKey(secret)).update(`${id}.${t}.${rawBody}`).digest('base64');
  return { 'svix-id': id, 'svix-timestamp': String(t), 'svix-signature': `v1,${sig}` };
}

/** "Ann <ann@x.example>" or "ann@x.example" -> "ann@x.example". */
const address = (s: unknown) => (typeof s === 'string' ? (/<([^>]+)>/.exec(s)?.[1] ?? s).trim().toLowerCase() : '');

interface ResendEvent { type?: string; data?: { email_id?: string; to?: unknown; bounce?: { type?: string } } }

/**
 * POST /resend/webhook: email.bounced (hard) and email.complained go into mail_suppressions.
 * A hard bounce is global (the mailbox does not exist, for anyone). A complaint is about the tenant that sent
 * that mail (found by the Resend email id), so only that tenant stops mailing the address; global when the mail is unknown.
 * The outbox worker skips suppressed addresses (status skipped, last_error suppressed).
 */
export function registerResendWebhook(app: Hono<Env>, sql: Sql, secret: string | undefined, now: () => Date) {
  app.post('/resend/webhook', async (c) => {
    if (!secret) return err(c, 503, 'webhook_not_configured', 'RESEND_WEBHOOK_SECRET is not set on this server');
    const raw = await c.req.text();
    const h = { id: c.req.header('svix-id'), timestamp: c.req.header('svix-timestamp'), signature: c.req.header('svix-signature') };
    if (!verifySvixSignature(raw, h, secret, now().getTime())) return err(c, 401, 'invalid_signature', 'Webhook signature invalid');
    let ev: ResendEvent;
    try { ev = JSON.parse(raw) as ResendEvent; } catch { return err(c, 400, 'invalid_request', 'Body is not JSON'); }

    const reason = ev.type === 'email.complained' ? 'complaint' as const : ev.type === 'email.bounced' ? 'bounce' as const : undefined;
    if (!reason) return c.json({ ok: true, ignored: true });
    // email.bounced is a permanent rejection; newer payloads say so in bounce.type. Soft bounces are retried by Resend, not suppressed.
    if (reason === 'bounce' && /transient|undetermined/i.test(ev.data?.bounce?.type ?? '')) return c.json({ ok: true, ignored: true, reason: 'soft_bounce' });
    const emails = [...new Set((Array.isArray(ev.data?.to) ? ev.data.to : [ev.data?.to]).map(address).filter((e) => e.includes('@')))];
    const providerId = typeof ev.data?.email_id === 'string' ? ev.data.email_id : null;

    const outcome = await sql.begin(async (tx) => {
      // Only the Resend email id goes into events, never the address.
      const logged = await tx`
        insert into events (type, source_id, payload) values (${`resend:${ev.type}`}, ${`resend:${h.id}`}, ${tx.json({ email_id: providerId })})
        on conflict (source_id) do nothing returning id`;
      if (!logged.length) return { duplicate: true };
      const [m] = providerId ? await tx<{ tenant_id: string }[]>`select tenant_id from mail_outbox where provider_id = ${providerId} limit 1` : [];
      const tenantId = reason === 'complaint' ? m?.tenant_id ?? null : null;
      for (const email of emails) {
        if (tenantId) {
          await tx`insert into mail_suppressions (tenant_id, email, reason, provider_id) values (${tenantId}, ${email}, ${reason}, ${providerId})
                   on conflict (tenant_id, email) where tenant_id is not null do nothing`;
        } else {
          await tx`insert into mail_suppressions (tenant_id, email, reason, provider_id) values (null, ${email}, ${reason}, ${providerId})
                   on conflict (email) where tenant_id is null do nothing`;
        }
      }
      return { suppressed: emails.length, scope: tenantId ? 'tenant' : 'global' };
    });
    return c.json({ ok: true, ...outcome });
  });
}
