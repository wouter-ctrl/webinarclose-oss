import { z } from 'zod';
import { WEBHOOK_EVENTS, WEBHOOK_FORMATS } from '../../webhooks.js';
import { defineTool, type ToolDef } from '../tool.js';

/** Webhooks (list_webhooks, create_webhook, delete_webhook). Owner: WP4 (PLAN.md section 3). */
const EVENTS = WEBHOOK_EVENTS.join(', ');

export const webhookTools: ToolDef[] = [
  defineTool({
    name: 'list_webhooks',
    title: 'List webhooks',
    group: 'Webhooks',
    description: `List this account's webhooks (max 10) with their URL, subscribed events (${EVENTS}), whether they are active or were disabled after 20 failed deliveries in a row (disabled_at), and the last 10 deliveries of each (status pending, delivered or failed; attempts; last HTTP status and error). The signing secret is never shown here. Below admin scope the URL is cut to its origin (url_redacted: true), because it may hold the receiver's token.`,
    scope: 'read',
    kind: 'read',
    rest: 'GET /v1/webhooks',
    inputSchema: {},
  }),
  defineTool({
    name: 'create_webhook',
    title: 'Create webhook',
    group: 'Webhooks',
    description: `Create a webhook: Webinarclose POSTs a signed JSON event to url whenever one of the chosen events happens. events is a non-empty list from: ${EVENTS}. url must be https on a public host name (no IP address or localhost). Max 10 webhooks per account (limit_reached). The answer contains secret (whsec_...) exactly once: give it to the user to store, it cannot be shown again; receivers verify the Webinarclose-Signature header (t=<unix>,v1=<hex HMAC-SHA256 of "<t>.<raw body>">) with it. Failed deliveries are retried for about 2 days. attendee.summary sends one POST per registrant when the webinar ends: email, name, attended yes/no, minutes_watched, clicked_cta yes/no, UTM and heat (hot, warm, cold or no_show, the call-list scoring) with a tag such as webinar-hot. For a GoHighLevel Inbound Webhook use format "ghl" (flat JSON, only with events ["attendee.summary"]). Example: {"url": "https://hooks.example.com/webinarclose", "events": ["registration.created", "cta.clicked"], "description": "CRM sync"}.`,
    scope: 'admin',
    kind: 'write',
    openWorld: true,
    rest: 'POST /v1/webhooks',
    inputSchema: {
      url: z.string().max(500).describe('https URL on a public host name, e.g. https://hooks.example.com/webinarclose'),
      events: z.array(z.enum(WEBHOOK_EVENTS)).min(1).describe(`Event types to send: ${EVENTS}`),
      description: z.string().max(200).optional().describe('What this webhook is for, e.g. "CRM sync"'),
      format: z.enum(WEBHOOK_FORMATS).optional().describe('Body format: standard (default, envelope with data) or ghl (flat JSON for a GoHighLevel Inbound Webhook; events must be ["attendee.summary"])'),
    },
  }),
  defineTool({
    name: 'delete_webhook',
    title: 'Delete webhook',
    group: 'Webhooks',
    description: 'Delete a webhook and its delivery log; no further events are sent to it. Cannot be undone (create a new one to resume; it gets a new secret). Requires confirm: true. Get webhook_id from list_webhooks.',
    scope: 'admin',
    kind: 'write',
    idempotent: true,
    destructive: true,
    rest: 'DELETE /v1/webhooks/:id',
    params: { id: 'webhook_id' },
    inputSchema: { webhook_id: z.string().uuid().describe('Webhook id (UUID) from list_webhooks') },
  }),
];
