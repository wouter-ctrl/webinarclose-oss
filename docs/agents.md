# Agents: how Webinarclose works for AI agents

How the API, the MCP server and the host app share one set of rules.

## One route, one tool

- Every MCP tool is exactly one `/v1` route (`rest` on its `ToolDef`, `src/mcp/tool.ts`). Groups live in
  `src/mcp/tools/*.ts`, the full list in `TOOLS` (`src/mcp/tools/index.ts`).
- Routes without a tool are listed with a reason in `REST_ONLY`; `test/parity.test.ts` asserts every served
  `/v1` route is one or the other, and that a mapped route's OpenAPI `operationId` is the tool name.
- stdio (`src/mcp/stdio.ts`) and remote `/mcp` (`src/mcp/http.ts`) register the same tools, filtered by the
  key's scope.

## Scopes

`read` < `write` < `admin`, hierarchical (`src/scopes.ts`, `ROUTE_SCOPES`). Host app sessions are admin. A key
never mints a key or OAuth consent above its own scope. Admin only: keys, webhooks, account settings, billing
portal link, follow-up approval (so a write-scoped agent cannot approve its own drafts).

## Safety (src/safety.ts, shared by REST, MCP and the host app)

1. Scope check: 403 `insufficient_scope`.
2. Audit: one `audit_log` row per write (actor, key or OAuth client, tool from `X-Webinarclose-Tool`, method, path,
   status, dry run, replay, a hash of the body; never the body). `GET /v1/audit`, tool `get_audit_log`.
3. Dry run: `?dry_run=true` runs the real handler in a transaction that is always rolled back, with outbound
   effects off (`src/dryrun.ts`). Answer: `200 {dry_run: true, status, result}`. Billing writes: 400.
4. `Idempotency-Key`: same key, method, path and body within 24 h replays the stored answer; another body is
   409 `idempotency_conflict`. 5xx answers and dry runs are never stored.

## OAuth for remote MCP (src/oauth.ts, src/well-known.ts)

Only with `WC_REMOTE_MCP=1` and `WC_PUBLIC_URL`. RFC 9728 protected resource metadata, RFC 8414 authorization
server metadata, RFC 7591 dynamic client registration, authorization code + PKCE S256, consent page in the host
app, RFC 7009 revocation. Access tokens are API keys (1 h, scope from consent); refresh tokens (30 days) rotate,
and reuse revokes the family. `/mcp` answers 401 with `WWW-Authenticate: Bearer resource_metadata=...`.
The server card at `/.well-known/mcp/server-card.json` follows a draft proposal and is labelled as such.

## Live and webhooks

- `live_events` is the one event stream (triggers in migration 014 plus direct inserts). `watch_live` long-polls
  it with a cursor; `GET /v1/webinars/:id/live/stream` is the SSE version (Last-Event-ID, heartbeat, close event).
- Webhooks (`src/webhooks.ts`): deliveries are created in the same transaction as the event, signed with
  `Webinarclose-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`, retried 8 times
  (1 min to 24 h), and the hook is disabled after 20 failed deliveries in a row.
