import { z } from 'zod';

/**
 * Per-mail on/off and timing (host app round 2, migrations/021). Stored as jsonb on webinars.mail_schedule (what the
 * scheduler in src/mail.ts follows) and tenants.mail_schedule (the default copied into new webinars). A kind that is
 * not in the object keeps the default, so {} (every existing webinar) is today's schedule: 24 h, 1 h and at the start.
 * The confirmation is always sent right after registration and is not part of the schedule.
 */
export const SCHEDULE_KINDS = ['reminder_24h', 'reminder_1h', 'live'] as const;
export type ScheduleKind = (typeof SCHEDULE_KINDS)[number];
/** Minutes relative to the start; negative = before. */
export const DEFAULT_OFFSET: Record<ScheduleKind, number> = { reminder_24h: -24 * 60, reminder_1h: -60, live: 0 };
export const MIN_BEFORE = 5, MAX_BEFORE = 7 * 24 * 60; // reminders: 5 minutes to 7 days before the start

const reminder = z.object({
  enabled: z.boolean(),
  offset_minutes: z.number().int().min(-MAX_BEFORE, 'at most 7 days (10080 minutes) before the start').max(-MIN_BEFORE, 'at least 5 minutes before the start'),
}).partial().strict();
// The "starting now" mail goes at the start: it can only be switched off.
const atStart = z.object({ enabled: z.boolean() }).strict();
export const mailSchedule = z.object({ reminder_24h: reminder, reminder_1h: reminder, live: atStart }).partial().strict();
export type MailSchedule = z.infer<typeof mailSchedule>;

export interface Slot { enabled: boolean; offset_minutes: number }
/** The effective schedule. A stored value that does not parse (never written by this code) counts as the default. */
export function scheduleOf(stored: unknown): Record<ScheduleKind, Slot> {
  const p = mailSchedule.safeParse(stored ?? {});
  const s: MailSchedule = p.success ? p.data : {};
  return Object.fromEntries(SCHEDULE_KINDS.map((k) => {
    const x = s[k] as { enabled?: boolean; offset_minutes?: number } | undefined;
    return [k, { enabled: x?.enabled ?? true, offset_minutes: x?.offset_minutes ?? DEFAULT_OFFSET[k] }];
  })) as Record<ScheduleKind, Slot>;
}
export const isScheduleKind = (k: string): k is ScheduleKind => (SCHEDULE_KINDS as readonly string[]).includes(k);

/** Enabled reminders with their offset in ms from the start, for enqueue and reschedule. */
export const dueOf = (stored: unknown): [ScheduleKind, number][] =>
  Object.entries(scheduleOf(stored)).flatMap(([k, s]) => (s.enabled ? [[k as ScheduleKind, s.offset_minutes * 60_000] as [ScheduleKind, number]] : []));

/** Patch semantics (PATCH /emails, PATCH /v1/tenant): a field overrides, a kind set to null goes back to the default. */
export function applySchedule(stored: unknown, patch: Partial<Record<ScheduleKind, Record<string, unknown> | null>>): MailSchedule {
  const cur = mailSchedule.safeParse(stored ?? {});
  const out: Record<string, Record<string, unknown>> = structuredClone(cur.success ? cur.data : {}) as never;
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) continue;
    if (v === null) { delete out[k]; continue; }
    const next = { ...out[k], ...v };
    // Values equal to the default are not stored: the webinar then follows the default again.
    if (next.enabled === true) delete next.enabled;
    if (next.offset_minutes === DEFAULT_OFFSET[k as ScheduleKind]) delete next.offset_minutes;
    if (Object.keys(next).length) out[k] = next; else delete out[k];
  }
  return out as MailSchedule;
}

/** Two reminders that are both on at the same moment would send the same mail twice: refused (code review L1). */
export const sameTimeReminders = (s: Record<ScheduleKind, Slot>) =>
  s.reminder_24h.enabled && s.reminder_1h.enabled && s.reminder_24h.offset_minutes === s.reminder_1h.offset_minutes
    ? 'reminder_24h and reminder_1h cannot go at the same time' : undefined;

/** Mail copy for a reminder slot: the fixed "tomorrow" / "in 1 hour" texts only when the timing matches them. */
export const copyKindOf = (kind: string, stored: unknown): string => {
  if (kind !== 'reminder_24h' && kind !== 'reminder_1h') return kind;
  const off = scheduleOf(stored)[kind].offset_minutes;
  return off === DEFAULT_OFFSET.reminder_24h ? 'reminder_24h' : off === DEFAULT_OFFSET.reminder_1h ? 'reminder_1h' : 'reminder_custom';
};

// ---------- sender settings (Settings > Email) ----------
// These end up in mail headers (From display name, Reply-To): no control characters (CR/LF = header injection), and
// no characters that would let a display name look like an address ("support@bank.example" <noreply@...>).

// Also format characters (bidi overrides, zero width) and the fullwidth @ look-alikes; NFKC first folds most
// other look-alikes into plain characters. Our own brand is reserved: a tenant mail signed by our domain must
// not claim to come from Webinarclose (security review M1).
const noCtrl = (s: string) => !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(s);
export const fromName = z.string().trim().transform((s) => s.normalize('NFKC')).pipe(z.string().min(1).max(60)
  .refine(noCtrl, 'one line, no control characters')
  .refine((s) => !/[<>"@\\\uFF20\uFE6B]/.test(s), 'no < > " @ or \\ (it is a name, not an address)')
  .refine((s) => !/webinar\W*close/i.test(s), 'this name is reserved'));
export const replyTo = z.string().trim().max(254).refine(noCtrl, 'one line, no control characters').pipe(z.email('must be a valid email address'));
export const mailFooter = z.string().trim().min(1).max(500); // plain text in the mail body, escaped; line breaks allowed

/**
 * From header with the tenant's display name and our own address. Cleans again (defence in depth: a value from an old
 * row or a direct SQL write still cannot add a header line or break out of the quotes).
 */
export function fromHeader(base: string, name: string | null | undefined): string {
  const clean = (name ?? '').normalize('NFKC').replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}"\\<>@\uFF20\uFE6B]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
  if (!clean) return base;
  const addr = /<([^<>\s]+@[^<>\s]+)>\s*$/.exec(base)?.[1] ?? base.trim();
  return `"${clean}" <${addr}>`;
}
/** Reply-To: the tenant's own address when it is a clean single address, else the fallback (the account email). */
export const replyToHeader = (own: string | null | undefined, fallback: string | null | undefined): string | undefined => {
  const p = own ? replyTo.safeParse(own) : undefined;
  return p?.success ? p.data : fallback ?? undefined;
};
