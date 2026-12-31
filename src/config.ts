import type { Config } from './app.js';
import type { StripeConfig } from './stripe.js';
import { DEFAULT_MAX_CONCURRENT_VIEWERS, planMaxViewers } from './plans.js';
import { storageFromEnv } from './storage.js';
import { EU_REGIONS, PLATFORM_PROVIDERS, type AgentConfig, type BedrockConfig, type PlatformProvider } from './agent.js';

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
    // Optional add-on item on the same subscription: "Webinarclose AI" (tenants.agent_plan = included). No price is created here.
    agentAddonPrice: process.env.STRIPE_PRICE_AGENT_ADDON || undefined,
    // Its net price in cents (approved 2026-11-30: EUR 9 per month excl. VAT), only for the money-back guard (plans.ts planRefund).
    agentAddonCents: Number(process.env.STRIPE_AGENT_ADDON_CENTS) || (process.env.STRIPE_PRICE_AGENT_ADDON ? DEFAULT_AGENT_ADDON_CENTS : undefined),
    automaticTax: process.env.STRIPE_AUTOMATIC_TAX === 'on',
    // Off by default: on asks Checkout for promotions consent and mails one recovery link after an abandoned checkout.
    checkoutRecovery: process.env.WC_CHECKOUT_RECOVERY === 'on',
    publicUrl: need('WC_PUBLIC_URL').replace(/\/$/, ''),
  };
}

/** /health/deep shows cross-tenant data and has no rate limit: refuse a guessable token. */
export function healthToken(v: string | undefined): string | undefined {
  if (!v) return undefined;
  if (v.length < 32) throw new Error('WC_HEALTH_TOKEN must be at least 32 characters (openssl rand -hex 24)');
  return v;
}

export const DEFAULT_AGENT_ADDON_CENTS = 900;

/**
 * "Webinarclose AI" runs on Amazon Bedrock in an EU region only. Keys without a region default to eu-central-1
 * (Frankfurt); a region outside the EU is refused at start, so a typo never sends prompts to the US.
 */
export function bedrockConfig(env: NodeJS.ProcessEnv): BedrockConfig | undefined {
  const accessKeyId = env.WC_AGENT_PLATFORM_BEDROCK_ACCESS_KEY_ID || undefined, secretAccessKey = env.WC_AGENT_PLATFORM_BEDROCK_SECRET_ACCESS_KEY || undefined;
  if (!accessKeyId || !secretAccessKey) return undefined;
  const region = env.WC_AGENT_PLATFORM_BEDROCK_REGION || 'eu-central-1';
  if (!(EU_REGIONS as readonly string[]).includes(region)) throw new Error(`WC_AGENT_PLATFORM_BEDROCK_REGION must be an EU region (${EU_REGIONS.join(', ')})`);
  return { region, accessKeyId, secretAccessKey };
}

/** WC_AGENT_PLATFORM_PROVIDER: mistral | bedrock-eu. No default: unset = the paid mode is off. Anything else stops the server. */
export function platformProvider(v: string | undefined): PlatformProvider | undefined {
  if (!v) return undefined;
  if (!(PLATFORM_PROVIDERS as readonly string[]).includes(v)) throw new Error(`WC_AGENT_PLATFORM_PROVIDER must be one of ${PLATFORM_PROVIDERS.join(', ')}`);
  return v as PlatformProvider;
}

/** Dashboard agent (src/agent.ts). A short WC_AGENT_KEY_SECRET would make the sealed provider keys guessable: refuse it. */
export function agentConfig(env: NodeJS.ProcessEnv = process.env): AgentConfig {
  const secret = env.WC_AGENT_KEY_SECRET || undefined;
  if (secret && secret.length < 32) throw new Error('WC_AGENT_KEY_SECRET must be at least 32 characters (openssl rand -hex 32)');
  return {
    keySecret: secret,
    platformProvider: platformProvider(env.WC_AGENT_PLATFORM_PROVIDER),
    bedrock: bedrockConfig(env),
    mistralKey: env.WC_AGENT_PLATFORM_MISTRAL_KEY || undefined,
    platformModel: env.WC_AGENT_PLATFORM_MODEL || undefined,
    monthlyBudgetCents: Number(env.WC_AGENT_MONTHLY_BUDGET_CENTS) || undefined,
    dailyRuns: Number(env.WC_AGENT_DAILY_RUNS) || undefined,
    firstDaysBudgetCents: Number(env.WC_AGENT_FIRST_DAYS_BUDGET_CENTS) || undefined,
  };
}

export const loadConfig = (): Config => ({
  livekitUrl: need('LIVEKIT_URL'),
  livekitApiKey: need('LIVEKIT_API_KEY'),
  livekitApiSecret: need('LIVEKIT_API_SECRET'),
  stripe: stripeConfig(),
  publicUrl: process.env.WC_PUBLIC_URL?.replace(/\/$/, '') || undefined,
  trustProxy: process.env.WC_TRUST_PROXY === '1',
  remoteMcp: process.env.WC_REMOTE_MCP === '1',
  oauthSignup: process.env.WC_OAUTH_SIGNUP === 'on',
  resendWebhookSecret: process.env.RESEND_WEBHOOK_SECRET || undefined,
  supportForwardTo: process.env.WC_SUPPORT_FORWARD_TO?.trim() || undefined,
  publicDailyCap: Number(process.env.WC_PUBLIC_REG_DAILY_CAP) || undefined,
  maxConcurrentViewers: Number(process.env.WC_MAX_CONCURRENT_VIEWERS) || DEFAULT_MAX_CONCURRENT_VIEWERS,
  planMaxViewers: planMaxViewers(process.env.WC_PLAN_MAX_VIEWERS),
  healthToken: healthToken(process.env.WC_HEALTH_TOKEN),
  storage: storageFromEnv(),
  agent: agentConfig(),
  // Mail is optional: without RESEND_API_KEY registrations still queue mails, but nothing is sent.
  mail: process.env.RESEND_API_KEY
    ? {
      apiKey: process.env.RESEND_API_KEY, from: need('MAIL_FROM'), apiUrl: process.env.RESEND_API_URL || undefined,
      ratePerSec: Number(process.env.RESEND_RATE_PER_SEC) || undefined,
    } : undefined,
});
