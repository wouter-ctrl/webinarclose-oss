import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { scopeAtLeast, type Scope } from '../scopes.js';
import { ApiError, type ApiClient, type HttpMethod, type QueryValue } from './client.js';

/**
 * Declarative MCP tools (PLAN.md section 0.1-0.2): every tool is exactly one /v1 route (`rest`). The runtime here turns
 * a ToolDef into an MCP tool: write tools get dry_run + idempotency_key inputs, destructive ones confirm; HTTP errors
 * map to the ERROR_CODES enum; the tool list is filtered by the key's scope. Docs, server card and the parity test
 * read the same TOOLS (src/mcp/tools/index.ts).
 */

// Every error code a /v1 route answers (test/review-fixes-a.test.ts walks src/ to keep this complete).
// tenant_deleted: the account is marked for deletion (API 410); every tool fails with it until the account is erased.
// billing_inactive: no active subscription (API 402); reads still work, writes fail until billing is fixed.
// max_viewers_too_high: above the plan or server cap (API 400). tenant_daily_cap: the account's daily API registration
// cap (API 429). rate_limited: any other 429. insufficient_scope: the key's scope is too low (API 403).
// idempotency_conflict / idempotency_in_progress: Idempotency-Key reused by another key or with another body / still
// running (API 409). dry_run_unsupported: the route cannot be dry run (API 400). conflict: any other 409.
// oauth_not_allowed: an OAuth connection cannot create keys or webhooks (API 403); live_key_required: a test key asked
// for something live (API 403). webinar_live: end the webinar first (API 409). webinar_full / server_full: no room for
// another viewer (API 409). poll_closed: the poll has ended (API 409). payload_too_large: body over the limit (API 413).
// livekit_unavailable: the live room service could not be reached (API 502); the message says what was saved.
// upstream_error / internal_error / stripe_error: a server or payment provider fault (5xx); retry later.
// not_ended: follow-ups can be sent only after the webinar has ended (API 409).
// Recordings: not_ready (still recording or processing, 409), recording_expired (past its retention date, 410),
// storage_not_configured (no bucket, 503), storage_error / egress_failed (bucket or LiveKit egress fault, 502), and
// the REST-only recording routes' processing, recording, already_recording, no_recording, upload_missing,
// upload_mismatch, suppressed, mail_not_configured.
export const ERROR_CODES = [
  'invalid_request', 'not_found', 'webinar_ended', 'unauthorized', 'not_confirmed', 'tenant_deleted',
  'billing_inactive', 'max_viewers_too_high', 'tenant_daily_cap', 'rate_limited', 'upstream_error',
  'insufficient_scope', 'idempotency_conflict', 'idempotency_in_progress', 'dry_run_unsupported', 'not_live',
  'poll_open', 'already_sent', 'no_account_email', 'conflict', 'limit_reached',
  'oauth_not_allowed', 'live_key_required', 'webinar_live', 'webinar_full', 'server_full', 'poll_closed',
  'payload_too_large', 'livekit_unavailable', 'registration_not_found', 'slug_taken', 'plan_required',
  'export_in_progress', 'not_stripe_tenant', 'refund_needs_review', 'billing_not_configured', 'stripe_error', 'addon_unavailable', 'billing_not_active', 'payment_failed',
  'internal_error', 'not_ended', 'webinar_started', 'presenter_limit',
  'not_ready', 'recording_expired', 'storage_not_configured', 'storage_error', 'egress_failed', 'processing', 'recording',
  'already_recording', 'no_recording', 'upload_missing', 'upload_mismatch', 'suppressed', 'mail_not_configured',
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

export type ToolGroup = 'Webinars' | 'Page' | 'Registrants' | 'Results' | 'Emails' | 'Follow-up' | 'Live' | 'Webhooks' | 'Account';
export type RestRoute = `${HttpMethod} /v1/${string}`;
export interface Change { field: string; from: unknown; to: unknown }

/** What a tool's run() gets besides its arguments. */
export interface ToolCtx {
  api: ApiClient;
  tool: string;
  dryRun: boolean;
  idempotencyKey?: string;
  /**
   * Calls this tool's own route (ToolDef.rest) with ?dry_run, Idempotency-Key and X-Webinarclose-Tool added.
   * In a dry run it returns the would-be handler result (the `result` of the API's {dry_run, status, result}).
   */
  call<T = any>(params?: Record<string, string>, opts?: { body?: unknown; query?: Record<string, QueryValue> }): Promise<T>;
}

export interface ToolDef<S extends z.ZodRawShape = z.ZodRawShape> {
  name: string; // verb_noun, unique
  title: string;
  group: ToolGroup;
  description: string;
  scope: Scope; // lowest key scope that sees and may call the tool
  kind: 'read' | 'write';
  destructive?: boolean; // adds a required `confirm` input (unless inputSchema has its own) and destructiveHint
  idempotent?: boolean; // idempotentHint (read tools always are)
  openWorld?: boolean; // openWorldHint: reaches people or systems outside the account (sends mail, text live viewers see, Stripe, a webhook URL)
  readOnly?: boolean; // readOnlyHint for a write-kind tool that changes nothing of the account (get_billing_portal_link)
  rest: RestRoute; // 'METHOD /v1/path/:param', the one route this tool calls; its OpenAPI operationId is `name`
  inputSchema: S; // zod shape, without the runtime inputs (dry_run, idempotency_key, confirm)
  /** Path parameter -> input field, when they differ (e.g. { id: 'webinar_id' }). Default: same name. */
  params?: Record<string, string>;
  /** Update tools: GET this route (same path params) before the call and report changes [{field, from, to}] for the sent fields. */
  diffFrom?: RestRoute;
  /**
   * Custom call + output shaping. Default: path params from the input, the remaining input as query (GET, DELETE)
   * or JSON body (POST, PATCH, PUT; none when empty), the API's JSON as data.
   */
  run?(args: z.infer<z.ZodObject<S>>, ctx: ToolCtx): Promise<unknown>;
}

/** Keeps the input type of run() tied to inputSchema. */
export const defineTool = <S extends z.ZodRawShape>(def: ToolDef<S>): ToolDef => def as unknown as ToolDef;

export const RUNTIME_INPUTS = ['dry_run', 'idempotency_key', 'confirm'] as const;

const output = {
  result: z.enum(['ok', 'error']),
  error_code: z.enum(ERROR_CODES).optional(),
  message: z.string().optional(),
  data: z.unknown().optional(),
  dry_run: z.boolean().optional(), // true: nothing was changed; data is what the call would have returned
  status: z.number().int().optional(), // HTTP status the real call would have had (dry runs)
  changes: z.array(z.object({ field: z.string(), from: z.unknown(), to: z.unknown() })).optional(),
};

const ok = (data: unknown, extra: { dry_run?: true; status?: number; changes?: Change[] } = {}) => ({
  content: [{ type: 'text' as const, text: JSON.stringify(Object.keys(extra).length ? { ...extra, data } : data) }],
  structuredContent: { result: 'ok' as const, data, ...extra },
});
export const fail = (code: ErrorCode, message: string) => ({
  isError: true,
  content: [{ type: 'text' as const, text: `${code}: ${message}` }],
  structuredContent: { result: 'error' as const, error_code: code, message },
});

/** HTTP error -> enum code. The API's own code wins when it is in the enum. */
export const toCode = (e: ApiError): ErrorCode => {
  if (e.status === 410) return e.code === 'recording_expired' ? e.code : 'tenant_deleted'; // otherwise the account's 410, also when the body was lost
  if (e.status === 402) return 'billing_inactive'; // the API's only 402, also when the body was lost
  // upstream_error is also the client's placeholder for a body without a code: fall through to the status then.
  if (e.code !== 'upstream_error' && (ERROR_CODES as readonly string[]).includes(e.code)) return e.code as ErrorCode;
  return e.status === 401 ? 'unauthorized' : e.status === 404 ? 'not_found' : e.status === 429 ? 'rate_limited'
    : e.status === 409 ? 'conflict' : 'upstream_error';
};

/** Field diff for update tools: only fields present in `patch`, compared by JSON value. */
export function fieldDiff(before: Record<string, unknown>, patch: Record<string, unknown>): Change[] {
  const out: Change[] = [];
  for (const [field, to] of Object.entries(patch)) {
    if (to === undefined) continue;
    const from = before[field] instanceof Date ? (before[field] as Date).toISOString() : before[field];
    if (JSON.stringify(from) !== JSON.stringify(to)) out.push({ field, from: from ?? null, to });
  }
  return out;
}

/** The tools a key with `scope` sees; no scope = all tools. */
export const toolsForScope = (tools: readonly ToolDef[], scope?: Scope) => (scope ? tools.filter((t) => scopeAtLeast(scope, t.scope)) : [...tools]);

const splitRoute = (rest: RestRoute) => {
  const i = rest.indexOf(' ');
  return { method: rest.slice(0, i) as HttpMethod, path: rest.slice(i + 1) };
};
const pathParams = (path: string) => (path.match(/:(\w+)/g) ?? []).map((p) => p.slice(1));

/** The full MCP input shape of a tool: its own inputs plus the runtime ones. */
export function inputShape(def: ToolDef): z.ZodRawShape {
  const shape: Record<string, z.core.$ZodType> = { ...def.inputSchema };
  if (def.kind === 'write') {
    shape.dry_run = z.boolean().optional().describe('true: validate and show what would happen without changing anything');
    shape.idempotency_key = z.string().min(1).max(255).regex(/^[\x21-\x7e]+$/).optional()
      .describe('Any unique string; retrying with the same key and arguments within 24 h returns the first answer instead of doing it twice');
  }
  if (def.destructive && !('confirm' in shape)) {
    // Optional in the schema, checked in runTool: a dry run needs none, and a missing confirm answers not_confirmed
    // (structured) instead of an input validation error.
    shape.confirm = z.boolean().optional().describe('Must be true (not needed for dry_run); set it only when the user asked for exactly this');
  }
  return shape;
}

/** Runs one tool call: confirm gate, diff, the call, error mapping. */
export async function runTool(def: ToolDef, api: ApiClient, input: Record<string, unknown>) {
  const { dry_run, idempotency_key, confirm, ...args } = input as Record<string, unknown> & { dry_run?: boolean; idempotency_key?: string; confirm?: boolean };
  const dryRun = def.kind === 'write' && dry_run === true;
  // A dry run changes nothing, so it needs no confirm.
  if (def.destructive && confirm !== true && !dryRun) return fail('not_confirmed', `${def.name} needs confirm: true`);
  const { method, path } = splitRoute(def.rest);
  const names = pathParams(path);
  const params = Object.fromEntries(names.map((n) => [n, args[def.params?.[n] ?? n] as string]));
  let dryStatus: number | undefined;
  const ctx: ToolCtx = {
    api, tool: def.name, dryRun, idempotencyKey: def.kind === 'write' ? idempotency_key : undefined,
    call: async (p = params, o = {}) => {
      const res = await api.request<any>(method, path, p, { ...o, dryRun, idempotencyKey: ctx.idempotencyKey, tool: def.name });
      if (dryRun && res && typeof res === 'object' && res.dry_run === true) {
        dryStatus = typeof res.status === 'number' ? res.status : undefined;
        return res.result;
      }
      return res;
    },
  };
  try {
    const sent = Object.fromEntries(Object.entries(args).filter(([k]) => !names.some((n) => (def.params?.[n] ?? n) === k)));
    let changes: Change[] | undefined;
    if (def.diffFrom) {
      const from = splitRoute(def.diffFrom);
      const before = await api.request<Record<string, unknown>>(from.method, from.path, params, { tool: def.name });
      changes = fieldDiff(before, sent);
    }
    const data = def.run
      ? await def.run(args as never, ctx)
      : await ctx.call(params, method === 'GET' || method === 'DELETE'
        ? { query: sent as Record<string, QueryValue> }
        : { body: Object.keys(sent).length ? sent : undefined });
    return ok(data, { ...(dryRun ? { dry_run: true as const, status: dryStatus } : {}), ...(changes ? { changes } : {}) });
  } catch (e) {
    if (e instanceof ApiError) return fail(toCode(e), e.message);
    throw e;
  }
}

/** MCP tool annotations, every hint explicit (directory reviews require them). The server card uses the same. */
export const toolAnnotations = (def: ToolDef) => {
  const readOnly = def.kind === 'read' || def.readOnly === true;
  return {
    title: def.title,
    readOnlyHint: readOnly,
    destructiveHint: !readOnly && def.destructive === true,
    idempotentHint: readOnly || def.idempotent === true,
    openWorldHint: def.openWorld === true,
  };
};

/**
 * Registers the tools a key with `scope` may use on an MCP server. hideRoutes: REST routes this caller may never call
 * (an OAuth connection: src/safety.ts OAUTH_DENIED), whose tools are left out of the list too.
 */
export function registerTools(server: McpServer, api: ApiClient, tools: readonly ToolDef[], scope?: Scope, hideRoutes?: ReadonlySet<string>) {
  for (const def of toolsForScope(tools, scope)) {
    if (hideRoutes?.has(def.rest)) continue;
    server.registerTool(def.name, {
      title: def.title,
      description: def.description,
      inputSchema: inputShape(def),
      outputSchema: output,
      annotations: toolAnnotations(def),
      _meta: { group: def.group, scope: def.scope, rest: def.rest },
    }, (input: Record<string, unknown>) => runTool(def, api, input));
  }
}
