import { z } from 'zod';
import type { Report } from '../client.js';
import { defineTool, type ToolDef } from '../tool.js';
import { webinarId } from './webinars.js';

/** Registrants and Results groups (owner WPB). Join tokens go only to the registrant; no tool hands out LiveKit credentials. */

const registrationId = z.string().uuid().describe('Registration id (UUID) from list_registrants or register_attendee');
const utm = z.object({
  source: z.string().max(200).optional(), medium: z.string().max(200).optional(), campaign: z.string().max(200).optional(),
  content: z.string().max(200).optional(), term: z.string().max(200).optional(),
}).strict().describe('First-touch source, e.g. {"source":"linkedin","campaign":"q1"}');
const answers = z.record(z.string(), z.union([z.string(), z.boolean()]))
  .describe('Answers to the webinar\'s custom form fields by key (see get_page resolved.fields), e.g. {"company":"Acme"}');
const person = {
  email: z.string().email().describe('Email address, e.g. ann@example.com (stored lowercased)'),
  name: z.string().min(1).max(200).describe('Full name as it appears in mails, e.g. "Ann de Vries"'),
  notify: z.boolean().optional().describe('false: Webinarclose sends this person no mails (you mail them yourself). Default true'),
  answers: answers.optional(),
  utm: utm.optional(),
};

type Reg = { id: string; email: string; name: string; source: string; utm: Record<string, string>; answers: Record<string, unknown>; notify: boolean; created_at: string; unsubscribed_at: string | null };
/** A registration without its tokens: the join and unsubscribe tokens are the registrant's credentials. */
const safeReg = (r: Reg) => ({
  registration_id: r.id, email: r.email, name: r.name, source: r.source, utm: r.utm, answers: r.answers, notify: r.notify,
  unsubscribed: r.unsubscribed_at !== null, registered_at: r.created_at,
});

export const registrantTools: ToolDef[] = [
  defineTool({
    name: 'list_registrants',
    title: 'List registrants',
    group: 'Registrants',
    description: 'Registrations of a webinar, oldest first, without join tokens. Filters: q (part of email or name), attended (true|false), '
      + 'source (api|public), utm_source. Returns {registrants, next_cursor}; with next_cursor set, call again with cursor = next_cursor '
      + '(same filters). Default page size 100, max 5000. For counts and minutes watched use get_report.',
    scope: 'read',
    kind: 'read',
    rest: 'GET /v1/webinars/:id/registrations',
    params: { id: 'webinar_id' },
    inputSchema: {
      webinar_id: webinarId,
      q: z.string().min(1).max(200).optional().describe('Part of the email or name, case-insensitive, e.g. "acme.com"'),
      attended: z.boolean().optional().describe('true: joined the live room at least once; false: did not'),
      source: z.enum(['api', 'public']).optional().describe('api: added through the API or import; public: the hosted page or embed form'),
      utm_source: z.string().min(1).max(200).optional().describe('Exact first-touch utm source, e.g. "linkedin"'),
      limit: z.number().int().min(1).max(5000).optional().describe('Page size, default 100'),
      cursor: z.string().optional().describe('next_cursor from the previous call'),
    },
    run: async ({ webinar_id, limit, attended, ...rest }, ctx) => {
      const r = await ctx.call<{ data: Reg[]; next_cursor: string | null }>({ id: webinar_id }, {
        query: { ...rest, limit: limit ?? 100, ...(attended === undefined ? {} : { attended: String(attended) }) },
      });
      return { registrants: r.data.map(safeReg), next_cursor: r.next_cursor };
    },
  }),
  defineTool({
    name: 'register_attendee',
    title: 'Register attendee',
    group: 'Registrants',
    description: 'Register a person for a webinar. Idempotent per email: registering again returns the same registration. '
      + 'The join_token lets that person (and only them) join; give it only to that person. '
      + 'New registrations get a confirmation mail and reminders unless notify is false or mails are off for the webinar.',
    scope: 'write',
    kind: 'write',
    openWorld: true,
    idempotent: true,
    rest: 'POST /v1/webinars/:id/registrations',
    params: { id: 'webinar_id' },
    inputSchema: { webinar_id: webinarId, ...person },
    run: async ({ webinar_id, ...body }, ctx) => {
      const r = await ctx.call<{ id: string; email: string; join_token: string }>({ id: webinar_id }, { body });
      return { registration_id: r.id, email: r.email, join_token: r.join_token };
    },
  }),
  defineTool({
    name: 'import_registrants',
    title: 'Import registrants',
    group: 'Registrants',
    description: 'Register up to 500 people at once. Each row is checked on its own; the result has counts and one entry per row: '
      + 'status created | updated | skipped (already registered, on_duplicate skip) | invalid (with error) | capped (daily API registration cap reached). '
      + 'on_duplicate: skip (default) leaves existing registrations alone, update replaces name and merges answers. '
      + 'Only created rows get mails. Tip: run with dry_run: true first to see the per-row result.',
    scope: 'write',
    kind: 'write',
    openWorld: true,
    rest: 'POST /v1/webinars/:id/registrations/import',
    params: { id: 'webinar_id' },
    inputSchema: {
      webinar_id: webinarId,
      rows: z.array(z.object(person).strict()).min(1).max(500).describe('People to register, e.g. [{"email":"ann@example.com","name":"Ann"}]'),
      on_duplicate: z.enum(['skip', 'update']).optional().describe('skip (default): leave existing registrations alone; update: replace name, merge answers'),
    },
  }),
  defineTool({
    name: 'export_registrants',
    title: 'Export registrants',
    group: 'Registrants',
    description: 'All registrants of a webinar (max 5000, oldest first) with answers, utm, source, notify, unsubscribed, attended and minutes_watched, '
      + 'as JSON {count, truncated, data}. No join tokens.',
    scope: 'read',
    kind: 'read',
    rest: 'GET /v1/webinars/:id/registrations/export',
    params: { id: 'webinar_id' },
    inputSchema: { webinar_id: webinarId },
    run: async ({ webinar_id }, ctx) => ctx.call({ id: webinar_id }, { query: { format: 'json' } }),
  }),
  defineTool({
    name: 'delete_registration',
    title: 'Delete registration',
    group: 'Registrants',
    description: 'Permanently delete one registration and its attendance, mails, funnel events, live events (chat, CTA clicks), poll answers, '
      + 'follow-up draft and webhook deliveries (GDPR erasure). '
      + 'Cannot be undone. Requires confirm: true.',
    scope: 'write',
    kind: 'write',
    idempotent: true,
    destructive: true,
    rest: 'DELETE /v1/registrations/:id',
    params: { id: 'registration_id' },
    inputSchema: {
      registration_id: registrationId,
      confirm: z.boolean().optional().describe('Must be true (not needed for dry_run); set it only when the user asked to delete this registration'),
    },
    run: async ({ registration_id }, ctx) => {
      const r = await ctx.call<{ id: string; deleted: true }>({ id: registration_id });
      return { registration_id: r.id, deleted: true };
    },
  }),
  defineTool({
    name: 'erase_contact',
    title: 'Erase contact',
    group: 'Registrants',
    description: 'GDPR erasure of one person by email across all webinars of this account: deletes every registration with that email '
      + 'and its attendance, mails, funnel events, live events, poll answers, follow-up drafts and webhook deliveries. '
      + 'Returns counts of what was removed (zeros when nothing matched). '
      + 'Cannot be undone. Requires confirm: true.',
    scope: 'write',
    kind: 'write',
    idempotent: true,
    destructive: true,
    rest: 'POST /v1/contacts/erase',
    inputSchema: {
      email: z.string().email().describe('Email address of the person to erase (any case)'),
      confirm: z.boolean().optional().describe('Must be true (not needed for dry_run); set it only when the user asked to erase this person'),
    },
    run: async ({ email }, ctx) => ctx.call({}, { body: { email } }),
  }),
  defineTool({
    name: 'get_report',
    title: 'Attendance report',
    group: 'Results',
    description: 'Attendance for a webinar, computed in code: registered, attended, attendance_rate (0-1, 3 decimals) and attendees '
      + '[{email, name, sessions, minutes_watched}], most minutes first. Example: {registered: 3, attended: 1, attendance_rate: 0.333, ...}. '
      + 'For who to call next use get_call_list.',
    scope: 'read',
    kind: 'read',
    rest: 'GET /v1/webinars/:id/report',
    params: { id: 'webinar_id' },
    inputSchema: { webinar_id: webinarId },
    run: async ({ webinar_id }, ctx) => {
      const r = await ctx.call<Report>({ id: webinar_id });
      return {
        webinar_id: r.webinar_id,
        registered: r.registered,
        attended: r.attended,
        // Math in code, not left to the model.
        attendance_rate: r.registered ? Math.round((r.attended / r.registered) * 1000) / 1000 : 0,
        attendees: r.attendees.map((a) => ({
          email: a.email, name: a.name, sessions: a.sessions, minutes_watched: Math.round(a.seconds_watched / 6) / 10,
        })),
      };
    },
  }),
  defineTool({
    name: 'get_funnel',
    title: 'Funnel',
    group: 'Results',
    description: 'Funnel of a webinar: steps page_view -> registered -> joined -> watched_50 (half the duration) -> cta_click, each with count, '
      + 'conversion_from_previous and conversion_from_views (0-1, null when the step before is 0), plus the same counts by utm_source and by ref '
      + '(referrals name the registrant who shared the link).',
    scope: 'read',
    kind: 'read',
    rest: 'GET /v1/webinars/:id/funnel',
    params: { id: 'webinar_id' },
    inputSchema: { webinar_id: webinarId },
  }),
];
