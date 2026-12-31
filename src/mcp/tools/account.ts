import { z } from 'zod';
import { defineTool, type ToolDef } from '../tool.js';

/** Account group: account summary and settings, billing portal, health (owner WPB). Keys and audit: keys.ts (WP1). */
export const accountTools: ToolDef[] = [
  defineTool({
    name: 'get_account',
    title: 'Get account',
    group: 'Account',
    description: 'This account: plan (starter|pro|business|null), billing {status, ok (false = writes are blocked), portal_available}, '
      + 'badge settings, assistant_name (label of AI messages in the live chat; null = "Assistant"), publishable_key and allowed_origins '
      + 'for embeds, caps (max_viewers, API registrations per day and used in the last 24 h, mails per day) and key {id, scope, mode, actor} '
      + 'of the credential you are using.',
    scope: 'read',
    kind: 'read',
    rest: 'GET /v1/tenant',
    inputSchema: {},
  }),
  defineTool({
    name: 'update_account',
    title: 'Update account settings',
    group: 'Account',
    description: 'Change account settings: hide_badge (pro, business and scale only), assistant_name (1-40 chars, null resets to "Assistant"), '
      + 'allowed_origins (replaces the list of sites that may embed the registration form, exact origins like https://www.example.com, max 20), '
      + 'name (company name in mails and pages), mail_from_name (display name in From; the sending address stays Webinarclose\'s), '
      + 'mail_reply_to (where registrant replies go; default the account email), mail_footer (plain text line under every registrant mail), '
      + 'mail_schedule (default reminder timing for NEW webinars, same shape as update_email_texts timing) and page_defaults '
      + '(logo_url, brand_color, language, timezone for new webinars). null resets a setting. '
      + 'Give only what changes. Needs an admin key. Returns the new values and changes [{field, from, to}].',
    scope: 'admin',
    kind: 'write',
    idempotent: true,
    rest: 'PATCH /v1/tenant',
    diffFrom: 'GET /v1/tenant',
    inputSchema: {
      hide_badge: z.boolean().optional().describe('true hides the "Hosted with Webinarclose" badge on pages and mails (pro, business and scale plans only)'),
      assistant_name: z.string().min(1).max(40).nullable().optional().describe('Name on AI messages in the live chat, 1-40 chars, e.g. "Ava"; null = "Assistant"'),
      allowed_origins: z.array(z.string().max(200)).max(20).optional().describe('Replaces the list: exact origins that may embed the form, e.g. ["https://www.example.com"]'),
      name: z.string().min(1).max(100).optional().describe('Company name, shown as the host in mails and pages'),
      mail_from_name: z.string().min(1).max(60).nullable().optional().describe('From display name, e.g. "Northwind Academy"; no < > " @ \\; null = Webinarclose'),
      mail_reply_to: z.string().max(254).nullable().optional().describe('Reply-To address for registrant mails; null = the account email'),
      mail_footer: z.string().min(1).max(500).nullable().optional().describe('Plain text under every registrant mail, e.g. company address; null = none'),
      mail_schedule: z.object({
        reminder_24h: z.object({ enabled: z.boolean().optional(), offset_minutes: z.number().int().min(-10080).max(-5).optional() }).strict().optional(),
        reminder_1h: z.object({ enabled: z.boolean().optional(), offset_minutes: z.number().int().min(-10080).max(-5).optional() }).strict().optional(),
        live: z.object({ enabled: z.boolean().optional() }).strict().optional(),
      }).strict().nullable().optional().describe('Default mail timing for new webinars; null = 24 h, 1 h and at the start'),
      page_defaults: z.object({ logo_url: z.string().optional(), brand_color: z.string().optional(), language: z.enum(['en', 'nl']).optional(), timezone: z.string().optional() })
        .strict().nullable().optional().describe('Defaults for new webinar pages; null = none'),
    },
  }),
  defineTool({
    name: 'get_billing_portal_link',
    title: 'Billing portal link',
    group: 'Account',
    description: 'A short-lived Stripe Billing Portal URL where the account owner updates the card, changes plan or cancels. '
      + 'Give the link to the user; never open it yourself. Fails with not_stripe_tenant when the account is not billed through Stripe. Needs an admin key.',
    scope: 'admin',
    kind: 'write',
    readOnly: true,
    openWorld: true,
    rest: 'POST /v1/billing/portal',
    inputSchema: {},
  }),
  defineTool({
    name: 'get_health',
    title: 'Health',
    group: 'Account',
    description: 'Health of what this account depends on: ok plus checks db, livekit, outbox (failed_24h, backlog of own mails), '
      + 'webhooks (failing ones) and live (own live webinars: paused, seconds since the host last sent video).',
    scope: 'read',
    kind: 'read',
    rest: 'GET /v1/health',
    inputSchema: {},
  }),
];
