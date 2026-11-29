import type { Hono } from 'hono';
import type { Sql } from './db.js';
import type { Config, Deps } from './app.js';
import type { Env } from './http.js';
import { registerLiveAgent } from './live-agent.js';
import { registerEmailsApi } from './emails-api.js';
import { registerFollowups } from './followups.js';
import { registerWebhooks } from './webhooks.js';
import { registerOAuth } from './oauth.js';
import { registerWellKnown } from './well-known.js';
import { registerAccount } from './account.js';
import { registerRegistrants } from './registrants.js';

/** The LiveKit room service as createApp holds it (a mock in tests); sendData/listParticipants may be missing on old mocks. */
export type AppRooms = NonNullable<Deps['rooms']>;

/** What every agentic module gets from createApp. sql, rooms and fetch are the dry-run aware wrappers (src/dryrun.ts). */
export interface AgenticCtx {
  sql: Sql;
  cfg: Config;
  deps: Deps;
  rooms: AppRooms;
  fetch: typeof fetch;
  now: () => Date;
}

/**
 * Routes of the agentic work packages (PLAN.md section 2), registered by createApp after the existing routes and
 * before the LiveKit webhook. Safety middleware (src/safety.ts) is registered separately, right after /v1 auth.
 */
export function registerAgentic(app: Hono<Env>, ctx: AgenticCtx): void {
  registerAccount(app, ctx);
  registerRegistrants(app, ctx);
  registerLiveAgent(app, ctx);
  registerEmailsApi(app, ctx);
  registerFollowups(app, ctx);
  registerWebhooks(app, ctx);
  registerOAuth(app, ctx);
  registerWellKnown(app, ctx);
}
