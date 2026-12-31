import { z } from 'zod';
import type { Webinar } from '../client.js';
import { defineTool, fieldDiff, type ToolDef } from '../tool.js';
import { pagePatch } from '../../page.js';

/** Webinars and Page groups (owner WPB). */
export const brief = (w: Webinar) => ({ id: w.id, title: w.title, starts_at: w.starts_at, duration_min: w.duration_min, status: w.status, max_viewers: w.max_viewers });
type FullWebinar = Webinar & { slug: string; emails_enabled: boolean; link_delivery: 'instant' | 'email_only' };
/** brief plus the settings update_webinar can change. */
const settings = (w: FullWebinar) => ({ ...brief(w), slug: w.slug, emails_enabled: w.emails_enabled, link_delivery: w.link_delivery });
export const webinarId = z.string().uuid().describe('Webinar id (UUID) from list_webinars or create_webinar');
const isoWithOffset = z.string().describe('ISO 8601 datetime with a timezone offset, e.g. 2026-12-01T15:00:00Z or 2026-12-01T16:00:00+01:00');
const confirmField = (what: string) => z.boolean().optional().describe(`Must be true (not needed for dry_run); set it only when the user asked to ${what}`);

// Agent-facing descriptions of the page fields; the schemas themselves come from the API (src/page.ts pagePatch).
const PAGE_DESC: Record<string, string> = {
  logo_url: 'Logo image: https URL or a path starting with /',
  website_url: 'Your website (https)',
  brand_color: 'Hex colour like #1a73e8; button text colour is picked for contrast',
  cover_url: 'Cover image: https URL or a path starting with /',
  title: 'Page headline (default: the webinar title), max 200',
  subtitle: 'Line under the headline, max 300',
  description: 'Plain text, max 5000; blank lines make paragraphs; never rendered as HTML',
  hosts: 'Up to 6 hosts: [{name, role?, photo_url?}]',
  agenda: 'Up to 20 agenda lines',
  learn: 'Up to 20 "what you will learn" lines',
  faq: 'Up to 20 items: [{q, a}]',
  language: 'Page and mail language: en or nl (default en)',
  timezone: 'IANA time zone for shown times, e.g. Europe/Amsterdam (default UTC)',
  consent_text: 'Text of an optional consent checkbox on the form; unset = no checkbox',
  thank_you_text: 'Text after registering; merge fields like {first_name} allowed',
  redirect_url: 'Send registrants here after registering instead of the thank-you page (gets wc_token and utm_*)',
  fields: 'Up to 10 extra form fields: [{key, label?, type? (text|email|tel|select|checkbox|textarea), required?, options? (select only)}]. '
    + 'company and phone are built in: {"key":"company"} is enough',
  ctas: 'Offers / call-to-action buttons, up to 5: [{key (a-z0-9-, max 32), label (max 80), url (https or /path)}]. '
    + 'The first one is the thank-you next step; during the live webinar any of them can be shown as an offer by key. '
    + 'Clicks go through /c/{webinar_id}/{key} and are counted in get_funnel. Example: [{"key":"book-demo","label":"Book a demo","url":"https://example.com/demo"}]',
  share: 'true: the thank-you page shows a personal invite link (referrals counted in get_funnel by_ref)',
  thank_you_title: 'Thank-you headline; merge fields allowed, e.g. "See you there, {first_name}!"',
  mail: 'Per mail kind (confirmation, reminder_24h, reminder_1h, live): {subject?, intro?}; merge fields allowed',
  slug: 'New URL slug of the hosted page /w/{slug}: lowercase letters, digits and dashes, max 64; must be unique',
};
const pageShape = Object.fromEntries(Object.entries(pagePatch.shape).map(([k, v]) =>
  [k, (v as z.ZodType).describe(`${PAGE_DESC[k] ?? k}. null removes the field (back to the default).`)])) as typeof pagePatch.shape;

export const webinarTools: ToolDef[] = [
  defineTool({
    name: 'list_webinars',
    title: 'List webinars',
    group: 'Webinars',
    description: 'List this account\'s webinars, newest start first. Filters: status (scheduled|live|ended), from/to on starts_at. '
      + 'Without limit and cursor it returns a plain array of up to 100 webinars. With limit (1-100) or cursor it returns '
      + '{webinars, next_cursor}; call again with cursor = next_cursor (same filters) until next_cursor is null.',
    scope: 'read',
    kind: 'read',
    rest: 'GET /v1/webinars',
    inputSchema: {
      status: z.enum(['scheduled', 'live', 'ended']).optional().describe('Only webinars with this status'),
      from: isoWithOffset.optional().describe('Only webinars starting at or after this time (ISO 8601 with offset)'),
      to: isoWithOffset.optional().describe('Only webinars starting before this time (ISO 8601 with offset)'),
      limit: z.number().int().min(1).max(100).optional().describe('Page size; turns on the paged output {webinars, next_cursor}'),
      cursor: z.string().optional().describe('next_cursor from the previous call'),
    },
    run: async (args, ctx) => {
      const r = await ctx.call<{ data: Webinar[]; next_cursor: string | null }>({}, { query: args });
      const webinars = r.data.map(brief);
      return args.limit === undefined && args.cursor === undefined ? webinars : { webinars, next_cursor: r.next_cursor };
    },
  }),
  defineTool({
    name: 'get_webinar',
    title: 'Get webinar',
    group: 'Webinars',
    description: 'Everything about one webinar: title, starts_at, duration_min, status (scheduled|live|ended), paused_at, max_viewers, '
      + 'slug (hosted page /w/{slug}), emails_enabled, link_delivery, the page JSON and live_state.',
    scope: 'read',
    kind: 'read',
    rest: 'GET /v1/webinars/:id',
    params: { id: 'webinar_id' },
    inputSchema: { webinar_id: webinarId },
  }),
  defineTool({
    name: 'create_webinar',
    title: 'Create webinar',
    group: 'Webinars',
    description: 'Schedule a new webinar. starts_at is ISO 8601 with a timezone offset, e.g. 2026-12-01T15:00:00Z. max_viewers is capped by the plan (starter 20, pro 100, business 300, scale 750) and by the server (default 750 at once); above the cap the API answers max_viewers_too_high with the limit. '
      + 'Set the page (language, texts, CTAs) afterwards with update_page.',
    scope: 'write',
    kind: 'write',
    rest: 'POST /v1/webinars',
    inputSchema: {
      title: z.string().min(1).max(200).describe('Webinar title, max 200 chars, e.g. "Close more deals in Q1"'),
      starts_at: z.string().describe('ISO 8601 datetime with offset'),
      duration_min: z.number().int().min(1).max(1440).describe('Planned length in minutes (1-1440), e.g. 45'),
      max_viewers: z.number().int().min(1).max(100000).describe('Most viewers at once; capped by the plan and the server (max_viewers_too_high)'),
      slug: z.string().optional().describe('URL slug of the hosted page /w/{slug} (lowercase, digits, dashes); default from the title'),
      emails_enabled: z.boolean().optional().describe('false: Webinarclose sends no confirmation or reminders for this webinar (default true)'),
      link_delivery: z.enum(['instant', 'email_only']).optional().describe('email_only: public registrants get their join link only by mail (needs emails_enabled)'),
    },
    run: async (args, ctx) => brief(await ctx.call<Webinar>({}, { body: args })),
  }),
  defineTool({
    name: 'update_webinar',
    title: 'Update webinar settings',
    group: 'Webinars',
    description: 'Change title, duration_min, max_viewers (raising it is capped by the plan), emails_enabled or link_delivery. '
      + 'Give only the fields to change. To move the start time use reschedule_webinar. Returns the new settings and changes [{field, from, to}].',
    scope: 'write',
    kind: 'write',
    idempotent: true,
    rest: 'PATCH /v1/webinars/:id',
    params: { id: 'webinar_id' },
    diffFrom: 'GET /v1/webinars/:id',
    inputSchema: {
      webinar_id: webinarId,
      title: z.string().min(1).max(200).optional().describe('New title, max 200 chars'),
      duration_min: z.number().int().min(1).max(1440).optional().describe('New length in minutes (1-1440)'),
      max_viewers: z.number().int().min(1).max(100000).optional().describe('New viewer limit; raising it is capped by the plan'),
      emails_enabled: z.boolean().optional().describe('false: no confirmation or reminders (queued ones are skipped while off)'),
      link_delivery: z.enum(['instant', 'email_only']).optional().describe('instant: the join link shows after registering; email_only: only by mail'),
    },
    run: async ({ webinar_id, ...body }, ctx) => settings(await ctx.call<FullWebinar>({ id: webinar_id }, { body })),
  }),
  defineTool({
    name: 'reschedule_webinar',
    title: 'Reschedule webinar',
    group: 'Webinars',
    description: 'Move a webinar to a new start time. Reminder mails that have not gone out move with it; reminders whose new time is already past are skipped. '
      + 'Example: {"webinar_id":"...","starts_at":"2026-12-08T15:00:00Z"}.',
    scope: 'write',
    kind: 'write',
    idempotent: true,
    rest: 'PATCH /v1/webinars/:id',
    params: { id: 'webinar_id' },
    diffFrom: 'GET /v1/webinars/:id',
    inputSchema: { webinar_id: webinarId, starts_at: isoWithOffset },
    run: async ({ webinar_id, starts_at }, ctx) => settings(await ctx.call<FullWebinar>({ id: webinar_id }, { body: { starts_at } })),
  }),
  defineTool({
    name: 'duplicate_webinar',
    title: 'Duplicate webinar',
    group: 'Webinars',
    description: 'Copy a webinar to a new date: same registration page, mail texts, mail timing and settings; no registrations, '
      + 'recordings or results. The copy starts as scheduled with a new slug. Example: {"webinar_id":"...","starts_at":"2027-01-12T15:00:00Z"}. '
      + 'Optional title, duration_min and slug.',
    scope: 'write',
    kind: 'write',
    rest: 'POST /v1/webinars/:id/duplicate',
    params: { id: 'webinar_id' },
    inputSchema: {
      webinar_id: webinarId, starts_at: isoWithOffset,
      title: z.string().min(1).max(200).optional().describe('Title of the copy; default the same title'),
      duration_min: z.number().int().min(1).max(1440).optional().describe('Length in minutes; default the same'),
      slug: z.string().optional().describe('URL slug of the copy; default made from the title'),
    },
    run: async ({ webinar_id, ...body }, ctx) => settings(await ctx.call<FullWebinar>({ id: webinar_id }, { body })),
  }),
  defineTool({
    name: 'end_webinar',
    title: 'End webinar',
    group: 'Webinars',
    description: 'End a webinar now: disconnects everyone and closes the room. Cannot be undone. Requires confirm: true.',
    scope: 'write',
    kind: 'write',
    idempotent: true,
    destructive: true,
    rest: 'POST /v1/webinars/:id/end',
    params: { id: 'webinar_id' },
    inputSchema: { webinar_id: webinarId, confirm: confirmField('end this webinar') },
    run: async ({ webinar_id }, ctx) => brief(await ctx.call<Webinar>({ id: webinar_id })),
  }),
  defineTool({
    name: 'delete_webinar',
    title: 'Delete webinar',
    group: 'Webinars',
    description: 'Permanently delete a webinar with all its registrations, attendance, mails, funnel data, live events, polls, '
      + 'follow-up drafts and webhook deliveries. Cannot be undone. '
      + 'A live webinar is refused (error webinar_live); end it first. Requires confirm: true.',
    scope: 'write',
    kind: 'write',
    idempotent: true,
    destructive: true,
    rest: 'DELETE /v1/webinars/:id',
    params: { id: 'webinar_id' },
    inputSchema: { webinar_id: webinarId, confirm: confirmField('delete this webinar and all its data') },
    run: async ({ webinar_id }, ctx) => {
      const r = await ctx.call<{ id: string; deleted: true }>({ id: webinar_id });
      return { webinar_id: r.id, deleted: true };
    },
  }),
  defineTool({
    name: 'get_page',
    title: 'Get registration page',
    group: 'Page',
    description: 'The hosted registration page of a webinar: page (the fields that were set), resolved (what visitors see where a field is unset: '
      + 'title, language, timezone, brand_color, form fields with labels, ctas with click_url, thank_you_title), slug and page_url.',
    scope: 'read',
    kind: 'read',
    rest: 'GET /v1/webinars/:id/page',
    params: { id: 'webinar_id' },
    inputSchema: { webinar_id: webinarId },
  }),
  defineTool({
    name: 'update_page',
    title: 'Update registration page',
    group: 'Page',
    description: 'Edit the hosted registration page, its form fields, offers (ctas), mail texts and slug. Fields merge: give only what changes; '
      + 'null removes a field. Texts take merge fields {first_name}, {name}, {company}, {webinar_title}, {host} and any form field key, '
      + 'with a fallback like {first_name|there}. Unknown fields are refused. Returns page_url, the stored page and changes [{field, from, to}].',
    scope: 'write',
    kind: 'write',
    idempotent: true,
    rest: 'PATCH /v1/webinars/:id/page',
    params: { id: 'webinar_id' },
    inputSchema: { webinar_id: webinarId, ...pageShape },
    run: async ({ webinar_id, ...patch }, ctx) => {
      const before = await ctx.api.request<{ slug: string; page: Record<string, unknown> }>('GET', '/v1/webinars/:id/page', { id: webinar_id }, { tool: ctx.tool });
      const sent = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined));
      const r = await ctx.call<{ webinar_id: string; slug: string; page: Record<string, unknown>; page_url: string }>({ id: webinar_id }, { body: sent });
      return { ...r, changes: fieldDiff({ ...before.page, slug: before.slug }, sent) };
    },
  }),
];
