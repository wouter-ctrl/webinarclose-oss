/** Plans, prices and the money-back rule. All money math lives here, in integer cents. */
export const PLANS = ['starter', 'pro', 'business', 'scale'] as const;
export type Plan = (typeof PLANS)[number];

export const PLAN_PRICE_CENTS: Record<Plan, number> = { starter: 500, pro: 1500, business: 3900, scale: 7900 };
export const CURRENCY = 'eur';

export const REFUND_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;
/** Highest EU VAT rate (Hungary, 27%): a charge above price * this factor is not ours to auto-refund. */
export const MAX_TAX_FACTOR = 1.27;
/** Within 14 days a buyer has paid once; allow one renewal-edge extra charge, never more. */
export const MAX_AUTO_REFUND_CHARGES = 2;

export const isPlan = (v: unknown): v is Plan => typeof v === 'string' && (PLANS as readonly string[]).includes(v);

export type RefundDecision = 'eligible' | 'window_expired' | 'not_active' | 'not_stripe_tenant';

export function refundDecision(t: { billing_status: string; paid_at: Date | null }, now: Date): RefundDecision {
  if (t.billing_status === 'manual' || !t.paid_at) return 'not_stripe_tenant';
  if (t.billing_status !== 'active') return 'not_active';
  return now.getTime() - t.paid_at.getTime() <= REFUND_WINDOW_MS ? 'eligible' : 'window_expired';
}

export const refundableUntil = (paidAt: Date) => new Date(paidAt.getTime() + REFUND_WINDOW_MS);

export interface ChargeLike { id: string; amount: number; currency: string; paid: boolean; refunded: boolean; status: string }
export type RefundGuard = { ok: true; charges: ChargeLike[]; totalCents: number } | { ok: false; reason: 'no_charge' | 'too_many_charges' | 'charge_out_of_bounds' };

/**
 * Outbound guard for refunds: only refund what this plan can plausibly have charged. addonCents: the net price of
 * add-on items on the same invoice (the agent add-on, STRIPE_AGENT_ADDON_CENTS), so plan + add-on still auto-refunds.
 */
export function planRefund(plan: Plan, charges: ChargeLike[], addonCents = 0): RefundGuard {
  const open = charges.filter((c) => c.paid && !c.refunded && c.status === 'succeeded');
  if (!open.length) return { ok: false, reason: 'no_charge' };
  if (open.length > MAX_AUTO_REFUND_CHARGES) return { ok: false, reason: 'too_many_charges' };
  const max = Math.ceil((PLAN_PRICE_CENTS[plan] + Math.max(0, Math.floor(addonCents))) * MAX_TAX_FACTOR);
  if (open.some((c) => c.currency !== CURRENCY || !Number.isInteger(c.amount) || c.amount <= 0 || c.amount > max)) {
    return { ok: false, reason: 'charge_out_of_bounds' };
  }
  return { ok: true, charges: open, totalCents: open.reduce((s, c) => s + c.amount, 0) };
}

/**
 * Viewers per webinar per plan. Sized for one 8 vCPU, 16 GB server: 300 simulated viewers
 * used LiveKit at about 270% of 800% CPU. 750 is not measured yet.
 * The server-wide cap (WC_MAX_CONCURRENT_VIEWERS) protects the box whatever the plans say.
 */
export const PLAN_MAX_VIEWERS: Record<Plan, number> = { starter: 20, pro: 100, business: 300, scale: 750 };
/** Viewers on one server at once. Sized for 8 vCPU, 16 GB: measured at 300 viewers (LiveKit 270% of 800% CPU); 750 not yet measured. */
export const DEFAULT_MAX_CONCURRENT_VIEWERS = 750;

/** "starter=20,pro=100,business=300,scale=750" (WC_PLAN_MAX_VIEWERS) over the defaults; unknown plans or bad numbers throw. */
export function planMaxViewers(spec?: string): Record<Plan, number> {
  const out = { ...PLAN_MAX_VIEWERS };
  for (const part of (spec ?? '').split(',').map((s) => s.trim()).filter(Boolean)) {
    const [plan, n] = part.split('=');
    if (!isPlan(plan) || !/^\d+$/.test(n ?? '') || Number(n) < 1) throw new Error(`WC_PLAN_MAX_VIEWERS: bad entry "${part}"`);
    out[plan] = Number(n);
  }
  return out;
}

/** Highest max_viewers a tenant may set: its plan cap (no plan: none) and never above the server cap. */
export const maxViewersFor = (plan: string | null | undefined, plans: Record<Plan, number> = PLAN_MAX_VIEWERS, server = DEFAULT_MAX_CONCURRENT_VIEWERS) =>
  Math.min(isPlan(plan) ? plans[plan] : Infinity, server);

/**
 * Billing states that may log in to the host app: working accounts and those that can still fix billing
 * (trialing, past_due, unpaid; a gated account sees read-only /v1, writes 402, and reaches the billing portal).
 * canceled and refunded stay out of the app; a canceled tenant keeps read-only API keys for its export.
 */
export const APP_LOGIN_STATUSES = ['manual', 'active', 'trialing', 'past_due', 'unpaid'] as const;

/** The badge is on unless a pro, business or scale tenant switched it off. No plan (manual tenant) counts as starter. */
export const canHideBadge = (plan: Plan | null | undefined) => plan === 'pro' || plan === 'business' || plan === 'scale';
export const badgeOn = (t: { plan?: Plan | null; hide_badge?: boolean }) => !(canHideBadge(t.plan) && t.hide_badge);

// ---------- abuse caps and the billing gate ----------

/** Default numbers. Mails sent per tenant per UTC day; the rest waits in the outbox for the next day. */
export const MAIL_DAILY_CAP: Record<Plan, number> = { starter: 2_000, pro: 10_000, business: 30_000, scale: 60_000 };
/** DRAFT numbers. New registrations per tenant per 24 h through the API (POST /v1/webinars/{id}/registrations). */
export const API_REG_DAILY_CAP: Record<Plan, number> = { starter: 2_000, pro: 10_000, business: 30_000, scale: 60_000 };
/** Manual tenants (no plan, self-hosted or set up by hand) get the business caps. */
export const mailDailyCap = (plan: Plan | null | undefined) => MAIL_DAILY_CAP[plan ?? 'business'];
export const apiRegDailyCap = (plan: Plan | null | undefined) => API_REG_DAILY_CAP[plan ?? 'business'];

export const PAST_DUE_GRACE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Whether a tenant may send mail, take registrations and keep its public pages up.
 * active, trialing and manual always; past_due for 7 days after the first failed payment; never otherwise.
 */
export function billingOk(t: { billing_status: string; past_due_since?: Date | null }, now: Date): boolean {
  if (['active', 'trialing', 'manual'].includes(t.billing_status)) return true;
  if (t.billing_status === 'past_due') return !t.past_due_since || now.getTime() - t.past_due_since.getTime() < PAST_DUE_GRACE_MS;
  return false;
}

// ---------- recording retention ----------

/**
 * Days a recording is kept, per plan. null = kept while the subscription is active;
 * on cancel the account grace applies (src/retention.ts TENANT_GRACE_DAYS), then the purge deletes it.
 */
export const RECORDING_RETENTION_DAYS: Record<Plan, number | null> = { starter: 30, pro: 365, business: null, scale: null };
/** The host gets a warning mail this many days before a recording expires. */
export const RECORDING_NOTICE_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;

/** When a recording made at createdAt expires under plan. No plan (manual tenant) = business = scale = no expiry. */
export function recordingExpiresAt(plan: Plan | null | undefined, createdAt: Date): Date | null {
  const days = isPlan(plan) ? RECORDING_RETENTION_DAYS[plan] : null;
  return days === null ? null : new Date(createdAt.getTime() + days * DAY_MS);
}
