import type { ToolDef } from '../tool.js';
import { webinarTools } from './webinars.js';
import { registrantTools } from './registrants.js';
import { followupTools } from './followup.js';
import { liveTools } from './live.js';
import { webhookTools } from './webhooks.js';
import { keyTools } from './keys.js';
import { accountTools } from './account.js';
import { recordingTools } from './recordings.js';

/** Every MCP tool, in documentation order. stdio, remote /mcp, docs, server card and the parity test all read this. */
export const TOOLS: readonly ToolDef[] = [
  ...webinarTools, ...registrantTools, ...recordingTools, ...followupTools, ...liveTools, ...webhookTools, ...keyTools, ...accountTools,
];

/** /v1 routes with no tool on purpose (PLAN.md section 3), "METHOD /path/:param" -> reason. The parity test asserts it. */
export const REST_ONLY: Record<string, string> = {
  'POST /v1/webinars/:id/join': 'LiveKit credentials are for humans, not agents',
  'GET /v1/webinars/:id/presenters': 'presenter studio links are managed by the host, for humans',
  'POST /v1/webinars/:id/presenters': 'mints a login-less studio link for a human',
  'DELETE /v1/webinars/:id/presenters/:pid': 'presenter studio links are managed by the host, for humans',
  'POST /v1/billing/refund': 'moves money',
  'POST /v1/billing/agent-addon': 'moves money (adds a paid subscription item); the host does it in Settings, Billing',
  'DELETE /v1/tenant': 'irreversible account deletion',
  'GET /v1/tenant/export': 'bulk personal data file',
  'GET /v1/registrations/:id/export': 'bulk personal data file',
  'GET /v1/webinars/:id/live/stream': 'server-sent events; agents use watch_live',
  'GET /v1/embed': 'same data via get_account',
  'PUT /v1/embed': 'same setting via update_account (allowed_origins)',
  'GET /v1/billing': 'same data via get_account',
  'GET /v1/registrations/:id/timeline': 'inside get_lead_context',
  'GET /v1/webinars/:id/followups': 'inside get_call_list',
  'GET /v1/webhooks/:id/deliveries': 'the last 10 deliveries per hook are inside list_webhooks',
  'GET /v1/oauth/connections': 'human consent surface',
  'DELETE /v1/oauth/connections/:client_id': 'human consent surface',
  'POST /v1/webinars/:id/recording/start': 'recording starts by itself when the host goes live (webinar.record)',
  'POST /v1/webinars/:id/recording/stop': 'end_webinar stops the recording; a stop without an end is a host action',
  'POST /v1/webinars/:id/recordings/upload': 'the file goes by presigned PUT from the host browser, not through an agent',
  'POST /v1/webinars/:id/recordings/:rid/complete': 'second half of the browser upload',
  'DELETE /v1/webinars/:id/recordings/:rid': 'irreversible deletion of a video file',
  'POST /v1/webinars/:id/replay/send': 'mails every registrant at once; the host sends it from the app',
};
