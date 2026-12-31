import { z } from 'zod';
import { defineTool, type ToolDef } from '../tool.js';
import { UNTRUSTED_HINT, UNTRUSTED_NOTE, wrapViewer } from './live.js';

/** Emails and Follow-up groups (owner WP3, PLAN.md section 3): email texts, test mail, call list, lead context, follow-ups. */

const webinarId = z.string().uuid().describe('Webinar id (UUID) from list_webinars or create_webinar');
const registrationId = z.string().uuid().describe('Registration id (UUID) from get_call_list or list_registrants');
const lang = z.enum(['en', 'nl']).optional().describe('Language of the reason texts; default the webinar page language');
const KINDS = ['confirmation', 'reminder_24h', 'reminder_1h', 'live'] as const;
type Obj = Record<string, unknown>;
// Reasons that quote viewer text: the first question (chat excerpt) and the utm_source value.
const VIEWER_REASONS = new Set(['questions', 'utm_source']);
const safeReasons = (reasons: Obj[]) => reasons.map((r) => (VIEWER_REASONS.has(r.code as string) ? wrapViewer(r, ['text']) : r));
const safeScore = (s: Obj) => ({ ...s, reasons: safeReasons((s.reasons ?? []) as Obj[]) });
const textPatch = z.object({
  subject: z.string().max(200).nullable().optional().describe('One line, max 200 chars; null = back to the default'),
  intro: z.string().max(1000).nullable().optional().describe('Max 1000 chars; null = back to the default'),
}).strict().nullable().optional()
  .describe('{subject?, intro?} for this mail kind; null resets both to the default; leave out to keep it');
const enabledField = z.boolean().optional().describe('false: this mail is not sent (queued ones are skipped); true: sent again');
const offsetField = z.number().int().min(-10080).max(-5).optional()
  .describe('Minutes before the start, -10080 (7 days) to -5; e.g. -2880 = 2 days before. Only before the webinar starts.');
const reminderPatch = z.object({ subject: z.string().max(200).nullable().optional(), intro: z.string().max(1000).nullable().optional(), enabled: enabledField, offset_minutes: offsetField })
  .strict().nullable().optional().describe('{subject?, intro?, enabled?, offset_minutes?}; null resets texts and timing to the default');
const livePatch = z.object({ subject: z.string().max(200).nullable().optional(), intro: z.string().max(1000).nullable().optional(), enabled: enabledField })
  .strict().nullable().optional().describe('{subject?, intro?, enabled?}; the live mail always goes at the start; null resets it');

export const followupTools: ToolDef[] = [
  defineTool({
    name: 'get_email_texts',
    title: 'Get email texts',
    group: 'Emails',
    description: 'Read the four registrant emails of a webinar (kind: confirmation, reminder_24h, reminder_1h, live). Per kind: '
      + 'subject and intro as {effective, default, overridden, preview}, and when it is sent (send.offset_minutes from the start: '
      + 'confirmation null = right after registering, reminder_24h -1440, reminder_1h -60, live 0 by default; send.enabled false = '
      + 'switched off; the confirmation is always sent). merge_fields lists the '
      + 'placeholders you may use, e.g. {first_name|there}, {webinar_title}, {host}, {company}.',
    scope: 'read',
    kind: 'read',
    rest: 'GET /v1/webinars/:id/emails',
    params: { id: 'webinar_id' },
    inputSchema: { webinar_id: webinarId },
  }),
  defineTool({
    name: 'update_email_texts',
    title: 'Update email texts',
    group: 'Emails',
    description: 'Change the subject and/or intro, and for reminder_24h, reminder_1h and live whether they are sent (enabled) and for '
      + 'the two reminders when (offset_minutes before the start, 5 minutes to 7 days). Timing changes only before the webinar starts '
      + '(webinar_started otherwise); queued reminders follow at once. Give only the kinds to change, e.g. '
      + '{"webinar_id":"...","reminder_24h":{"subject":"Tomorrow: {webinar_title}","intro":"Hi {first_name|there}, see you tomorrow."}}. '
      + 'subject or intro set to null goes back to the default text; a kind set to null resets its texts and timing. Unknown merge fields are refused '
      + '(invalid_request). Returns the same shape as get_email_texts. Use send_test_email to check the result.',
    scope: 'write',
    kind: 'write',
    idempotent: true,
    rest: 'PATCH /v1/webinars/:id/emails',
    params: { id: 'webinar_id' },
    inputSchema: { webinar_id: webinarId, confirmation: textPatch, reminder_24h: reminderPatch, reminder_1h: reminderPatch, live: livePatch },
  }),
  defineTool({
    name: 'send_test_email',
    title: 'Send test email',
    group: 'Emails',
    description: 'Send one sample of a registrant email (kind: confirmation, reminder_24h, reminder_1h or live) with the current '
      + 'texts to the account owner\'s own email address. It never goes to anyone else: there is no recipient input. '
      + 'Max 10 per hour (rate_limited). no_account_email when the account has no email address.',
    scope: 'write',
    kind: 'write',
    openWorld: true,
    rest: 'POST /v1/webinars/:id/emails/test',
    params: { id: 'webinar_id' },
    inputSchema: { webinar_id: webinarId, kind: z.enum(KINDS).describe('Which email to sample') },
  }),
  defineTool({
    name: 'get_call_list',
    title: 'Get call list',
    group: 'Follow-up',
    description: 'Who should sales call first after a webinar. Every registrant scored 0-100 with code-computed points '
      + '(attendance, watch time, CTA clicks, chat questions, buying intent words, polls, referrals) and reasons like '
      + '"watched 92% (41 of 45 min)". tier: hot (call_now), warm (send_followup), cold (nurture); no-shows get '
      + 'reengage_no_show. Sorted best first; counts per tier; followup.status shows any follow-up draft. '
      + 'Example: {"webinar_id":"...","tier":"hot","limit":10}. Each lead\'s name and email, and reason texts that quote '
      + `the person (first question, utm_source), are under viewer_content. ${UNTRUSTED_HINT}`,
    scope: 'read',
    kind: 'read',
    rest: 'GET /v1/webinars/:id/call-list',
    params: { id: 'webinar_id' },
    inputSchema: {
      webinar_id: webinarId,
      tier: z.enum(['hot', 'warm', 'cold']).optional().describe('Only this tier'),
      limit: z.number().int().min(1).max(500).optional().describe('Max rows, default 100'),
      lang,
    },
    run: async ({ webinar_id, tier, limit, lang: l }, ctx) => {
      const out = await ctx.call({ id: webinar_id }, { query: { tier, limit, lang: l } });
      return {
        untrusted: UNTRUSTED_NOTE, ...out,
        data: (out.data as Obj[]).map((d) => ({ ...wrapViewer(d, ['name', 'email']), reasons: safeReasons(d.reasons as Obj[]) })),
      };
    },
  }),
  defineTool({
    name: 'get_lead_context',
    title: 'Get lead context',
    group: 'Follow-up',
    description: 'Everything about one registrant before you call or write them: registration (answers, utm, ref, source), '
      + 'webinar, sessions and watch time, funnel timeline, chat messages and CTA clicks with mm:ss offset into the webinar, '
      + 'poll answers with the question, score with reasons, mail state (confirmation sent, unsubscribed, suppressed, '
      + 'follow-up draft) and the same person\'s other registrations in this account. The person\'s own words and details '
      + `(registration email, name, answers, utm, referrer; chat texts; quoting reasons) are under viewer_content. ${UNTRUSTED_HINT}`,
    scope: 'read',
    kind: 'read',
    rest: 'GET /v1/registrations/:id/context',
    params: { id: 'registration_id' },
    inputSchema: { registration_id: registrationId, lang },
    run: async ({ registration_id, lang: l }, ctx) => {
      const out = await ctx.call({ id: registration_id }, { query: { lang: l } });
      return {
        untrusted: UNTRUSTED_NOTE, ...out,
        registration: wrapViewer(out.registration, ['email', 'name', 'answers', 'utm', 'referrer']),
        chat: (out.chat as Obj[]).map((m) => wrapViewer(m, ['text'])),
        score: safeScore(out.score),
      };
    },
  }),
  defineTool({
    name: 'draft_followup',
    title: 'Draft follow-up email',
    group: 'Follow-up',
    description: 'Create or replace the follow-up email draft for one registrant (one draft per registration). Plain text: '
      + 'blank lines make paragraphs, no HTML, no merge fields (write the name yourself). Nothing is sent: a human with an '
      + 'admin key or the host app must approve it, then send_followup sends it. Changing the text of an approved draft '
      + 'takes the approval away. already_sent once it is queued or sent. '
      + 'Example: {"registration_id":"...","subject":"Your question about pricing","body":"Hi Ann,\\n\\nThanks for joining..."}.',
    scope: 'write',
    kind: 'write',
    idempotent: true,
    rest: 'PUT /v1/registrations/:id/followup',
    params: { id: 'registration_id' },
    inputSchema: {
      registration_id: registrationId,
      subject: z.string().min(1).max(150).describe('One line, max 150 chars'),
      body: z.string().min(1).max(5000).describe('Plain text, max 5000 chars'),
    },
  }),
  defineTool({
    name: 'approve_followup',
    title: 'Approve follow-up email',
    group: 'Follow-up',
    description: 'Approve the follow-up draft of one registrant so send_followup may send it. Admin keys only: a write key '
      + 'gets insufficient_scope, so an agent cannot approve its own drafts. Only call this when the user read the draft '
      + 'and said to approve it. Pass expected_updated_at (the draft\'s updated_at you showed) to refuse a draft that changed since (conflict).',
    scope: 'admin',
    kind: 'write',
    idempotent: true,
    rest: 'POST /v1/registrations/:id/followup/approve',
    params: { id: 'registration_id' },
    inputSchema: {
      registration_id: registrationId,
      expected_updated_at: z.string().optional().describe('ISO 8601 updated_at of the draft as the user saw it'),
    },
  }),
  defineTool({
    name: 'send_followup',
    title: 'Send approved follow-ups',
    group: 'Follow-up',
    description: 'Queue the approved follow-up drafts of one webinar for sending (all approved ones, or only registration_ids, '
      + 'max 500). Only to that webinar\'s own registrants, only when the webinar has emails on. Per registrant: queued, or '
      + 'skipped with reason not_approved, already_sent, no_draft, emails_disabled, notify_off, unsubscribed or suppressed. '
      + 'Mails go out within a minute through the normal outbox (daily cap and bounces apply). Only after the webinar ended: '
      + 'before that it fails with not_ended; drafts and approvals can be prepared earlier. Try dry_run first.',
    scope: 'write',
    kind: 'write',
    openWorld: true,
    rest: 'POST /v1/webinars/:id/followups/send',
    params: { id: 'webinar_id' },
    inputSchema: {
      webinar_id: webinarId,
      registration_ids: z.array(z.string().uuid()).min(1).max(500).optional().describe('Default: every approved draft of the webinar'),
    },
  }),
];
