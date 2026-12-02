import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Hono } from 'hono';
import type { Sql } from './db.js';
import { err, errorLog, type Env } from './http.js';
import type { FetchReceived } from './mail.js';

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

interface ResendEvent { type?: string; data?: { email_id?: string; to?: unknown; created_at?: string; bounce?: { type?: string } } }

/** Our own sending domain (of MAIL_FROM): mail from it (or a subdomain) is never forwarded, so a forward can never feed itself. */
const OWN_DOMAIN = address(process.env.MAIL_FROM).split('@')[1] ?? '';
const ownDomain = (email: string) => { const d = email.split('@').pop() ?? ''; return !!OWN_DOMAIN && (d === OWN_DOMAIN || d.endsWith(`.${OWN_DOMAIN}`)); };
export const SUPPORT_FORWARDS_PER_HOUR = 30; // all senders together
export const SUPPORT_FORWARDS_PER_SENDER_HOUR = 5;

export interface SupportInbox { fetchReceived?: FetchReceived; forwardTo?: string }

/**
 * POST /resend/webhook, email.received: Resend Receiving got a mail for an address on your receiving domain. The payload is
 * metadata only, so the mail is fetched from the Receiving API and stored in support_messages, once per Resend email id
 * (a retried or repeated webhook stores and forwards nothing new). A new message is queued as a support_forward to
 * WC_SUPPORT_FORWARD_TO, unless it is unset, the sender is on our own domain (loop guard) or the hourly cap is reached;
 * the message is stored in every case. A failed fetch answers 502, so Resend retries the webhook.
 *
 * POST /resend/webhook: email.bounced (hard) and email.complained go into mail_suppressions.
 * A hard bounce is global (the mailbox does not exist, for anyone). A complaint is about the tenant that sent
 * that mail (found by the Resend email id), so only that tenant stops mailing the address; global when the mail is unknown.
 * The outbox worker skips suppressed addresses (status skipped, last_error suppressed).
 */
export function registerResendWebhook(app: Hono<Env>, sql: Sql, secret: string | undefined, now: () => Date, inbox: SupportInbox = {}) {
  app.post('/resend/webhook', async (c) => {
    if (!secret) return err(c, 503, 'webhook_not_configured', 'RESEND_WEBHOOK_SECRET is not set on this server');
    const raw = await c.req.text();
    const h = { id: c.req.header('svix-id'), timestamp: c.req.header('svix-timestamp'), signature: c.req.header('svix-signature') };
    if (!verifySvixSignature(raw, h, secret, now().getTime())) return err(c, 401, 'invalid_signature', 'Webhook signature invalid');
    let ev: ResendEvent;
    try { ev = JSON.parse(raw) as ResendEvent; } catch { return err(c, 400, 'invalid_request', 'Body is not JSON'); }

    if (ev.type === 'email.received') {
      const emailId = ev.data?.email_id;
      if (typeof emailId !== 'string' || !emailId) return err(c, 400, 'invalid_request', 'data.email_id is missing');
      if (!inbox.fetchReceived) return err(c, 503, 'receiving_not_configured', 'RESEND_API_KEY is not set on this server');
      if ((await sql`select 1 from support_messages where resend_email_id = ${emailId}`).length) return c.json({ ok: true, duplicate: true });
      let m;
      try { m = await inbox.fetchReceived(emailId); } catch (e) {
        console.error('support inbox: fetching a received email failed', ...errorLog(e));
        return err(c, 502, 'fetch_failed', 'Could not fetch the received email from Resend');
      }
      const from = address(m.from);
      const t = now();
      const at = [m.created_at, ev.data?.created_at].map((v) => new Date(v ?? NaN)).find((d) => !Number.isNaN(d.getTime())) ?? t;
      const outcome = await sql.begin(async (tx) => {
        const [row] = await tx<{ id: string }[]>`
          insert into support_messages (resend_email_id, received_at, from_email, from_header, to_emails, subject, text, html)
          values (${emailId}, ${at}, ${from}, ${m.headers?.from ?? m.from},
                  ${m.to.map(address).filter(Boolean)}, ${m.subject ?? ''}, ${m.text ?? null}, ${m.html ?? null})
          on conflict (resend_email_id) do nothing returning id`;
        if (!row) return { duplicate: true };
        const skip = !inbox.forwardTo ? 'no_forward_address' : ownDomain(from) ? 'own_domain' : undefined;
        if (skip) return { stored: true, forwarded: false, reason: skip };
        const [n] = await tx<{ all: number; sender: number }[]>`
          select count(*)::int as all, (count(*) filter (where s.from_email = ${from}))::int as sender
          from mail_outbox o join support_messages s on s.id = o.support_message_id
          where o.kind = 'support_forward' and o.created_at > ${new Date(t.getTime() - 3_600_000)}`;
        if (n!.all >= SUPPORT_FORWARDS_PER_HOUR || n!.sender >= SUPPORT_FORWARDS_PER_SENDER_HOUR) return { stored: true, forwarded: false, reason: 'rate_limited' };
        await tx`insert into mail_outbox (tenant_id, kind, to_email, support_message_id, send_at, next_attempt_at, created_at)
                 values (null, 'support_forward', ${inbox.forwardTo!}, ${row.id}, ${t}, ${t}, ${t})`;
        return { stored: true, forwarded: true };
      });
      return c.json({ ok: true, ...outcome });
    }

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
