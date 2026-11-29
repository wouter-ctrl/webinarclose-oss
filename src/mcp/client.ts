/**
 * Thin client for the Webinarclose /v1 API, used by the MCP server.
 * Outbound guard: the API key only ever goes to the one configured origin, over https
 * (plain http only for localhost), and only to /v1 paths built from fixed templates with UUID-checked segments.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LOCAL = new Set(['127.0.0.1', 'localhost', '[::1]']);
const TOOL_NAME = /^[a-z_]{3,40}$/;

export class ApiError extends Error {
  constructor(public status: number, public code: string, message: string, public details?: unknown) {
    super(message);
  }
}

export type HttpMethod = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
export type QueryValue = string | number | boolean | null | undefined | (string | number)[];
export interface RequestOpts {
  body?: unknown;
  query?: Record<string, QueryValue>;
  dryRun?: boolean; // adds ?dry_run=true
  idempotencyKey?: string; // Idempotency-Key header
  tool?: string; // X-Webinarclose-Tool header (audit log), only when it looks like a tool name
}

export function apiClient(opts: { baseUrl: string; apiKey: string; fetch?: typeof fetch }) {
  const base = new URL(opts.baseUrl);
  if (base.protocol !== 'https:' && !(base.protocol === 'http:' && LOCAL.has(base.hostname))) {
    throw new Error('WEBINARCLOSE_API_URL must be https (http only for localhost)');
  }
  if (!/^wc_(live|test)_\S+$/.test(opts.apiKey)) throw new Error('WEBINARCLOSE_API_KEY must look like wc_live_... or wc_test_...');
  const doFetch = opts.fetch ?? fetch;

  /** "/v1/webinars/:id/registrations" + {id} -> "/v1/webinars/<uuid>/registrations". Every parameter must be a UUID. */
  const fill = (template: string, params: Record<string, string>) => {
    if (!template.startsWith('/v1/')) throw new Error(`refusing path template ${template}`);
    return template.replace(/:(\w+)/g, (_, name: string) => {
      const v = params[name];
      if (typeof v !== 'string' || !UUID.test(v)) throw new ApiError(400, 'invalid_request', `${name} must be a UUID`);
      return v;
    });
  };

  /** Calls a /v1 route. Path parameters are UUID-checked; the response JSON is returned, a non-2xx throws ApiError. */
  const request = async <T = unknown>(method: HttpMethod, pathTemplate: string, params: Record<string, string> = {}, o: RequestOpts = {}): Promise<T> => {
    const url = new URL(fill(pathTemplate, params), base);
    if (url.origin !== base.origin || !url.pathname.startsWith('/v1/')) throw new Error(`refusing outbound call to ${url.href}`);
    for (const [k, v] of Object.entries(o.query ?? {})) {
      if (v === undefined || v === null) continue;
      for (const item of Array.isArray(v) ? v : [v]) url.searchParams.append(k, String(item));
    }
    if (o.dryRun) url.searchParams.set('dry_run', 'true');
    const headers: Record<string, string> = { Authorization: `Bearer ${opts.apiKey}` };
    if (o.body !== undefined) headers['Content-Type'] = 'application/json';
    if (o.idempotencyKey !== undefined) headers['Idempotency-Key'] = o.idempotencyKey;
    if (o.tool && TOOL_NAME.test(o.tool)) headers['X-Webinarclose-Tool'] = o.tool;
    const res = await doFetch(url, { method, headers, body: o.body === undefined ? undefined : JSON.stringify(o.body) });
    const json = (await res.json().catch(() => ({}))) as { error?: { code?: string; message?: string; details?: unknown } };
    if (!res.ok) throw new ApiError(res.status, json.error?.code ?? 'upstream_error', json.error?.message ?? `HTTP ${res.status}`, json.error?.details);
    return json as T;
  };

  return {
    request,
    // Named methods of the first 6 tools, kept for callers outside the tool runtime.
    listWebinars: () => request<{ data: Webinar[] }>('GET', '/v1/webinars'),
    createWebinar: (b: { title: string; starts_at: string; duration_min: number; max_viewers: number }) =>
      request<Webinar>('POST', '/v1/webinars', {}, { body: b }),
    register: async (webinarId: string, b: { email: string; name: string }) =>
      request<{ id: string; email: string; join_token: string }>('POST', '/v1/webinars/:id/registrations', { id: webinarId }, { body: b }),
    endWebinar: async (webinarId: string) => request<Webinar>('POST', '/v1/webinars/:id/end', { id: webinarId }),
    report: async (webinarId: string) => request<Report>('GET', '/v1/webinars/:id/report', { id: webinarId }),
    deleteRegistration: async (registrationId: string) =>
      request<{ id: string; deleted: true }>('DELETE', '/v1/registrations/:id', { id: registrationId }),
  };
}
export type ApiClient = ReturnType<typeof apiClient>;

export interface Webinar { id: string; title: string; starts_at: string; duration_min: number; status: 'scheduled' | 'live' | 'ended'; max_viewers: number }
export interface Report {
  webinar_id: string; registered: number; attended: number;
  attendees: { email: string; name: string; seconds_watched: number; sessions: number }[];
}
export interface Recording { id: string; status: string; created_at: string; ready_at: string | null; expires_at?: string | null }
export interface RecordingDownload { url: string; expires_at: string; filename: string; content_type: string; size_bytes: number | null }
