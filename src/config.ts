import type { Config } from './app.js';
import type { StripeConfig } from './stripe.js';
import { DEFAULT_MAX_CONCURRENT_VIEWERS, planMaxViewers } from './plans.js';
import { storageFromEnv } from './storage.js';

function need(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is not set (see .env.example)`);
  return v;
}

/** Billing is optional: without STRIPE_SECRET_KEY a self-hosted install runs with manual tenants only. */
function stripeConfig(): StripeConfig | undefined {
  if (!process.env.STRIPE_SECRET_KEY) return undefined;
  return {
    secretKey: need('STRIPE_SECRET_KEY'),
    webhookSecret: need('STRIPE_WEBHOOK_SECRET'),
    prices: {
      starter: need('STRIPE_PRICE_STARTER'), pro: need('STRIPE_PRICE_PRO'), business: need('STRIPE_PRICE_BUSINESS'),
      // Optional: without it the other plans work and a scale checkout answers 503 plan_unavailable.
      ...(process.env.STRIPE_PRICE_SCALE ? { scale: process.env.STRIPE_PRICE_SCALE } : {}),
    },
    publicUrl: need('WC_PUBLIC_URL').replace(/\/$/, ''),
  };
}

/** /health/deep shows cross-tenant data and has no rate limit: refuse a guessable token. */
export function healthToken(v: string | undefined): string | undefined {
  if (!v) return undefined;
  if (v.length < 32) throw new Error('WC_HEALTH_TOKEN must be at least 32 characters (openssl rand -hex 24)');
  return v;
}

export const loadConfig = (): Config => ({
  livekitUrl: need('LIVEKIT_URL'),
  livekitApiKey: need('LIVEKIT_API_KEY'),
  livekitApiSecret: need('LIVEKIT_API_SECRET'),
  stripe: stripeConfig(),
  publicUrl: process.env.WC_PUBLIC_URL?.replace(/\/$/, '') || undefined,
  trustProxy: process.env.WC_TRUST_PROXY === '1',
  remoteMcp: process.env.WC_REMOTE_MCP === '1',
  resendWebhookSecret: process.env.RESEND_WEBHOOK_SECRET || undefined,
  publicDailyCap: Number(process.env.WC_PUBLIC_REG_DAILY_CAP) || undefined,
  maxConcurrentViewers: Number(process.env.WC_MAX_CONCURRENT_VIEWERS) || DEFAULT_MAX_CONCURRENT_VIEWERS,
  planMaxViewers: planMaxViewers(process.env.WC_PLAN_MAX_VIEWERS),
  healthToken: healthToken(process.env.WC_HEALTH_TOKEN),
  storage: storageFromEnv(),
  // Mail is optional: without RESEND_API_KEY registrations still queue mails, but nothing is sent.
  mail: process.env.RESEND_API_KEY
    ? {
      apiKey: process.env.RESEND_API_KEY, from: need('MAIL_FROM'), apiUrl: process.env.RESEND_API_URL || undefined,
      ratePerSec: Number(process.env.RESEND_RATE_PER_SEC) || undefined,
    } : undefined,
});
