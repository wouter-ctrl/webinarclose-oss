/**
 * API key scopes (PLAN.md section 0.9 and 2): read < write < admin, hierarchical. Existing keys are admin and host
 * sessions are admin. src/safety.ts enforces ROUTE_SCOPES on every /v1 request (403 insufficient_scope).
 */
export const SCOPES = ['read', 'write', 'admin'] as const;
export type Scope = (typeof SCOPES)[number];
export type Actor = 'key' | 'session' | 'oauth' | 'agent';

export const isScope = (v: unknown): v is Scope => typeof v === 'string' && (SCOPES as readonly string[]).includes(v);
/** True when a caller with `have` may use something that needs `need`. */
export const scopeAtLeast = (have: Scope, need: Scope) => SCOPES.indexOf(have) >= SCOPES.indexOf(need);

/**
 * Every /v1 route, served now or planned in PLAN.md section 2, as "METHOD /path/:param" -> required scope.
 * GET reads are read, writes are write; admin for credentials (keys, webhooks, OAuth connections), account settings
 * (PATCH /v1/tenant, PUT /v1/embed), money (billing portal, refund), the account itself (DELETE /v1/tenant) and
 * follow-up approval (so a write-scoped agent cannot approve its own drafts). HEAD is checked as GET.
 */
export const ROUTE_SCOPES: Record<string, Scope> = {
  // webinars
  'GET /v1/webinars': 'read',
  'POST /v1/webinars': 'write',
  'GET /v1/webinars/:id': 'read',
  'PATCH /v1/webinars/:id': 'write',
  'POST /v1/webinars/:id/duplicate': 'write',
  'DELETE /v1/webinars/:id': 'write',
  'POST /v1/webinars/:id/join': 'write',
  'GET /v1/webinars/:id/presenters': 'read',
  'POST /v1/webinars/:id/presenters': 'write',
  'DELETE /v1/webinars/:id/presenters/:pid': 'write',
  'POST /v1/webinars/:id/end': 'write',
  'GET /v1/webinars/:id/report': 'read',
  'GET /v1/webinars/:id/funnel': 'read',
  'GET /v1/webinars/:id/page': 'read',
  'PATCH /v1/webinars/:id/page': 'write',
  // recordings and replays
  'GET /v1/webinars/:id/recordings': 'read',
  'POST /v1/webinars/:id/recording/start': 'write',
  'POST /v1/webinars/:id/recording/stop': 'write',
  'POST /v1/webinars/:id/recordings/upload': 'write',
  'POST /v1/webinars/:id/recordings/:rid/complete': 'write',
  'DELETE /v1/webinars/:id/recordings/:rid': 'write',
  'GET /v1/webinars/:id/recordings/:rid/download': 'read',
  'POST /v1/webinars/:id/replay/send': 'write',
  // registrations
  'GET /v1/webinars/:id/registrations': 'read',
  'POST /v1/webinars/:id/registrations': 'write',
  'POST /v1/webinars/:id/registrations/import': 'write',
  'GET /v1/webinars/:id/registrations/export': 'read',
  'GET /v1/registrations/:id/timeline': 'read',
  'GET /v1/registrations/:id/export': 'read',
  'DELETE /v1/registrations/:id': 'write',
  'POST /v1/contacts/erase': 'write',
  // emails (WP3)
  'GET /v1/webinars/:id/emails': 'read',
  'PATCH /v1/webinars/:id/emails': 'write',
  'POST /v1/webinars/:id/emails/test': 'write',
  // live (WP2)
  'GET /v1/webinars/:id/chat': 'read',
  'GET /v1/webinars/:id/live/events': 'read',
  'GET /v1/webinars/:id/live/stream': 'read',
  'POST /v1/webinars/:id/live/chat': 'write',
  'POST /v1/webinars/:id/live/offer': 'write',
  'DELETE /v1/webinars/:id/live/offer': 'write',
  'PUT /v1/webinars/:id/live/pin': 'write',
  'POST /v1/webinars/:id/live/polls': 'write',
  'POST /v1/webinars/:id/live/polls/:poll_id/end': 'write',
  'POST /v1/webinars/:id/live/notices': 'write',
  // follow-up (WP3)
  'GET /v1/webinars/:id/call-list': 'read',
  'GET /v1/registrations/:id/context': 'read',
  'PUT /v1/registrations/:id/followup': 'write',
  'POST /v1/registrations/:id/followup/approve': 'admin',
  'GET /v1/webinars/:id/followups': 'read',
  'POST /v1/webinars/:id/followups/send': 'write',
  // webhooks (WP4)
  'GET /v1/webhooks': 'read',
  'POST /v1/webhooks': 'admin',
  'DELETE /v1/webhooks/:id': 'admin',
  'GET /v1/webhooks/:id/deliveries': 'read',
  // keys and audit (WP1)
  'GET /v1/keys': 'read',
  'POST /v1/keys': 'admin',
  'DELETE /v1/keys/:id': 'admin',
  'GET /v1/audit': 'read',
  // account
  'GET /v1/tenant': 'read',
  'PATCH /v1/tenant': 'admin',
  'DELETE /v1/tenant': 'admin',
  'GET /v1/tenant/export': 'read',
  'GET /v1/health': 'read',
  'GET /v1/embed': 'read',
  'PUT /v1/embed': 'admin',
  'GET /v1/billing': 'read',
  'POST /v1/billing/portal': 'admin',
  'POST /v1/billing/refund': 'admin',
  'POST /v1/billing/agent-addon': 'admin',
  // OAuth connections (WP5)
  'GET /v1/oauth/connections': 'admin',
  'DELETE /v1/oauth/connections/:client_id': 'admin',
};

// Patterns with fewer parameters first, so a literal segment wins over a parameter.
const MATCHERS = Object.entries(ROUTE_SCOPES)
  .map(([route, scope]) => {
    const [method, path] = route.split(' ') as [string, string];
    const params = (path.match(/:\w+/g) ?? []).length;
    return { route, method, scope, params, re: new RegExp(`^${path.replace(/:\w+/g, '[^/]+')}$`) };
  })
  .sort((a, b) => a.params - b.params);

/** The ROUTE_SCOPES key a concrete request matches ("GET /v1/webinars/:id"), or undefined. */
export function routeOf(method: string, path: string): string | undefined {
  const m = method.toUpperCase() === 'HEAD' ? 'GET' : method.toUpperCase();
  const p = path.length > 1 ? path.replace(/\/+$/, '') : path;
  return MATCHERS.find((x) => x.method === m && x.re.test(p))?.route;
}

/**
 * Scope a concrete request needs. A /v1 route missing from the table fails closed: GET/HEAD read, anything else admin
 * (the parity test keeps the table complete).
 */
export function requiredScope(method: string, path: string): Scope {
  const route = routeOf(method, path);
  if (route) return ROUTE_SCOPES[route]!;
  return method.toUpperCase() === 'GET' || method.toUpperCase() === 'HEAD' ? 'read' : 'admin';
}
