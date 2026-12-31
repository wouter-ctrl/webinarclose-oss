import { z } from 'zod';
import { badgeOn, type Plan } from './plans.js';

// ---------- page JSON (PATCH /v1/webinars/{id}/page) ----------

/** https URL, or a same-site path like /demo/x.jpg. Anything else (javascript:, data:, //host) is refused. */
const isSafeUrl = (s: string) => {
  if (s.startsWith('/')) return !s.startsWith('//') && !/[\s\\]/.test(s);
  try { return new URL(s).protocol === 'https:'; } catch { return false; }
};
const url = z.string().max(2000).refine(isSafeUrl, 'must be an https URL or a path starting with /');
const line = (max: number) => z.string().trim().min(1).max(max);
const isTimeZone = (tz: string) => { try { new Intl.DateTimeFormat('en', { timeZone: tz }); return true; } catch { return false; } };

// ---------- custom registration fields, CTAs, mail overrides ----------

export const FIELD_TYPES = ['text', 'email', 'tel', 'select', 'checkbox', 'textarea'] as const;
/** company and phone are built in: { "key": "company" } is enough, label and type come from the defaults. */
export const BUILTIN_FIELDS: Record<string, (typeof FIELD_TYPES)[number]> = { company: 'text', phone: 'tel' };
const RESERVED_KEYS = ['name', 'email', 'first_name', 'webinar_title', 'title', 'host', 'consent', 'website', 'ref', 'referrer'];
const formField = z.object({
  key: z.string().regex(/^[a-z][a-z0-9_]{0,31}$/, 'lowercase letters, digits and _, starting with a letter, max 32')
    .refine((k) => !RESERVED_KEYS.includes(k) && !k.startsWith('utm_'), 'this key is reserved'),
  label: line(200).optional(),
  type: z.enum(FIELD_TYPES).optional(),
  required: z.boolean().optional(),
  options: z.array(line(100)).min(1).max(20).optional(),
}).strict()
  .refine((f) => f.label || f.key in BUILTIN_FIELDS, 'label is required (only company and phone have a default label)')
  .refine((f) => ((f.type ?? BUILTIN_FIELDS[f.key] ?? 'text') === 'select') === !!f.options, 'options are required for select and only allowed there');
const uniqueBy = <T>(k: (x: T) => string) => (a: T[]) => new Set(a.map(k)).size === a.length;
const mailOverride = z.object({
  subject: line(200).refine((x) => !/[\r\n]/.test(x), 'one line').optional(),
  intro: line(1000).optional(),
}).strict();
const MAIL_KINDS = ['confirmation', 'reminder_24h', 'reminder_1h', 'live', 'replay_attended', 'replay_noshow', 'replay_access'] as const;

const fields = {
  logo_url: url,
  website_url: url,
  brand_color: z.string().regex(/^#[0-9a-fA-F]{6}$/, 'must be a hex colour like #1a73e8'),
  cover_url: url,
  title: line(200),
  subtitle: line(300),
  description: line(5000), // plain text; blank lines make paragraphs. Never rendered as HTML.
  hosts: z.array(z.object({ name: line(100), role: line(150).optional(), photo_url: url.optional() }).strict()).max(6),
  agenda: z.array(line(200)).max(20),
  learn: z.array(line(200)).max(20),
  faq: z.array(z.object({ q: line(200), a: line(2000) }).strict()).max(20),
  language: z.enum(['en', 'nl']),
  timezone: z.string().max(64).refine(isTimeZone, 'must be an IANA time zone like Europe/Amsterdam'),
  consent_text: line(500),
  thank_you_text: line(1000),
  redirect_url: url,
  fields: z.array(formField).max(10).refine(uniqueBy((f: { key: string }) => f.key), 'field keys must be unique'),
  // Buttons that go through /c/{webinar_id}/{key} (logged, then 302 to url). The first one is the thank-you next step.
  ctas: z.array(z.object({ key: z.string().regex(/^[a-z0-9-]{1,32}$/), label: line(80), url }).strict()).max(5)
    .refine(uniqueBy((c: { key: string }) => c.key), 'cta keys must be unique'),
  share: z.boolean(), // thank-you page shows a personal invite link (/w/{slug}?ref={ref_code})
  thank_you_title: line(200),
  mail: z.object(Object.fromEntries(MAIL_KINDS.map((k) => [k, mailOverride])) as Record<(typeof MAIL_KINDS)[number], typeof mailOverride>).partial().strict(),
  // Hosted replay at /w/{slug}/replay. gated (default true): only registrants watch, others register first (lead capture).
  // deadline_at: after it the replay page shows "no longer available" and no replay mails go out. cta: a key from ctas (default the first).
  replay: z.object({
    enabled: z.boolean(), gated: z.boolean().optional(), deadline_at: z.iso.datetime({ offset: true }).optional(),
    cta: z.string().regex(/^[a-z0-9-]{1,32}$/).optional(),
  }).strict(),
};
/** Texts that take merge fields, checked against the known keys when a page is saved. */
const mergeTexts = (p: { thank_you_title?: string; thank_you_text?: string; mail?: Record<string, { subject?: string; intro?: string } | undefined> }) => [p.thank_you_title, p.thank_you_text, ...Object.values(p.mail ?? {}).flatMap((m) => [m?.subject, m?.intro])].filter((x): x is string => !!x);
export const pageSchema = z.object(fields).partial().strict().superRefine((p, ctx) => {
  const known = new Set([...MERGE_KEYS, ...(p.fields ?? []).map((f) => f.key)]);
  const bad = [...new Set(mergeTexts(p).flatMap((t) => [...t.matchAll(MERGE_RE)].map((m) => m[1]!)).filter((k) => !known.has(k)))];
  if (bad.length) ctx.addIssue({ code: 'custom', path: ['merge_fields'], message: `unknown merge field(s): ${bad.join(', ')}; known: ${[...known].join(', ')}` });
  if (p.replay?.cta && !(p.ctas ?? []).some((c) => c.key === p.replay!.cta)) ctx.addIssue({ code: 'custom', path: ['replay', 'cta'], message: 'must be the key of one of ctas' });
});
export type Page = z.infer<typeof pageSchema>;
/** Account defaults for new webinars (Settings > General, tenants.page_defaults): copied into page on create. */
export const pageDefaults = z.object({ logo_url: fields.logo_url, brand_color: fields.brand_color, language: fields.language, timezone: fields.timezone }).partial().strict();
export type PageDefaults = z.infer<typeof pageDefaults>;
export type FormField = { key: string; label: string; type: (typeof FIELD_TYPES)[number]; required: boolean; options?: string[] };

// ---------- merge fields ----------

/** {first_name}, {company}, any custom field key, {webinar_title}, {host}; {key|fallback} when empty. */
export const MERGE_KEYS = ['first_name', 'name', 'company', 'webinar_title', 'title', 'host'];
const MERGE_RE = /\{(\w+)(?:\|([^{}]*))?\}/g;
/** Plain text out; callers escape it (html`` tag) where it lands in HTML. Unknown keys stay as written. */
export const merge = (tpl: string, vars: Record<string, string | undefined>) =>
  tpl.replace(MERGE_RE, (m, k: string, fb?: string) => vars[k] || (fb ?? (k in vars ? '' : m)));

/**
 * Registrant values come from a public form, and a registrant can type anyone's email, so they can put
 * text into a mail or page we show someone else. A value that looks like a link or a domain, or is long,
 * is dropped (the fallback shows instead). Same rule as the mail greeting.
 */
export const personalValue = (v: unknown) => {
  if (typeof v !== 'string') return '';
  const n = v.trim().replace(/\s+/g, ' ');
  return n.length > 40 || /[@/\\:<>]|www\.|\p{L}[\p{L}\d-]*\.[\p{L}]{2,}/iu.test(n) ? '' : n;
};
export interface Person { name: string; answers?: Record<string, unknown> }
export const mergeVars = (w: Pick<WebinarRow, 'title' | 'page'>, host: string, person?: Person) => {
  const vars: Record<string, string> = { webinar_title: w.page.title ?? w.title, title: w.page.title ?? w.title, host, name: '', first_name: '', company: '' };
  for (const f of w.page.fields ?? []) vars[f.key] = '';
  if (person) {
    for (const [k, v] of Object.entries(person.answers ?? {})) if (k in vars) vars[k] = personalValue(v);
    vars.name = personalValue(person.name);
    vars.first_name = vars.name.split(' ')[0] ?? '';
  }
  return vars;
};

/** Fields with built-in defaults filled in, labels in the page language. */
export const resolveFields = (p: Page): FormField[] => {
  const t = copyFor(p.language);
  return (p.fields ?? []).map((f) => ({
    key: f.key, label: f.label ?? (t as Record<string, string>)[`field_${f.key}`] ?? f.key,
    type: f.type ?? BUILTIN_FIELDS[f.key] ?? 'text', required: f.required ?? false, ...(f.options ? { options: f.options } : {}),
  }));
};

const TEL = /^\+?[0-9 ()./-]{5,30}$/;
const EMAIL = z.email().max(320);
/**
 * Answers against the page fields. Form posts send strings ('1' for a ticked box), JSON callers may send booleans.
 * Unknown keys are an error. Returns error codes per key: 'required' or 'invalid'.
 */
export function validateAnswers(fieldsDef: FormField[], input: Record<string, unknown>):
  { ok: true; answers: Record<string, string | boolean> } | { ok: false; errors: Record<string, 'required' | 'invalid' | 'unknown'> } {
  const errors: Record<string, 'required' | 'invalid' | 'unknown'> = {};
  const answers: Record<string, string | boolean> = {};
  for (const k of Object.keys(input)) if (!fieldsDef.some((f) => f.key === k)) errors[k] = 'unknown';
  for (const f of fieldsDef) {
    const v = input[f.key];
    if (f.type === 'checkbox') {
      const on = v === true || v === '1' || v === 'true' || v === 'on';
      if (v !== undefined && v !== '' && typeof v !== 'boolean' && typeof v !== 'string') errors[f.key] = 'invalid';
      else if (f.required && !on) errors[f.key] = 'required';
      else if (v !== undefined) answers[f.key] = on;
      continue;
    }
    if (v === undefined || v === null || (typeof v === 'string' && !v.trim())) {
      if (f.required) errors[f.key] = 'required';
      continue;
    }
    if (typeof v !== 'string') { errors[f.key] = 'invalid'; continue; }
    const s = v.trim();
    const okay = f.type === 'textarea' ? s.length <= 5000
      : f.type === 'email' ? EMAIL.safeParse(s).success
        : f.type === 'tel' ? TEL.test(s)
          : f.type === 'select' ? f.options!.includes(s)
            : s.length <= 500;
    if (okay) answers[f.key] = f.type === 'email' ? s.toLowerCase() : s;
    else errors[f.key] = 'invalid';
  }
  return Object.keys(errors).length ? { ok: false, errors } : { ok: true, answers };
}
/** A PATCH body (without slug) on top of the stored page: null removes a field, then the cross-field rules run. */
export const mergePage = (current: Page, patch: Record<string, unknown>) =>
  pageSchema.safeParse(Object.fromEntries(Object.entries({ ...current, ...patch }).filter(([, v]) => v !== null)));
/** PATCH body: any page field (null removes it) plus an optional new slug. */
export const pagePatch = z.object({
  ...Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, v.nullable().optional()])),
  slug: z.string().optional(),
}).strict();

// ---------- colour ----------

const luminance = (hex: string) => {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
};
export const contrast = (a: string, b: string) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
};
/** Black or white, whichever reads better on the brand colour (always >= 4.5:1 for any hex). */
export const textOn = (bg: string) => (contrast(bg, '#000000') >= contrast(bg, '#ffffff') ? '#000000' : '#ffffff');
export const DEFAULT_BRAND = '#111827';

// ---------- html ----------

class Raw { constructor(readonly s: string) {} }
export const raw = (s: string) => new Raw(s);
const ESC: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const esc = (s: unknown) => String(s).replace(/[&<>"']/g, (ch) => ESC[ch]!);
const out = (v: unknown): string =>
  v instanceof Raw ? v.s : Array.isArray(v) ? v.map(out).join('') : v == null || v === false ? '' : esc(v);
/** Template tag: every interpolation is escaped unless it is raw() or another html`` result. */
export const html = (strings: TemplateStringsArray, ...vals: unknown[]) =>
  raw(strings.reduce((acc, s, i) => acc + s + (i < vals.length ? out(vals[i]) : ''), ''));

const paragraphs = (text: string) =>
  text.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean)
    .map((p) => html`<p>${p.split('\n').map((l, i) => (i ? html`<br>${l}` : l))}</p>`);

// ---------- copy ----------

const COPY = {
  en: {
    live_webinar: 'Live webinar', register: 'Save your seat', name: 'Your name', email: 'Email address',
    submit: 'Save my seat', learn: "What you'll learn", agenda: 'Agenda', hosts: 'Hosted by', faq: 'Questions',
    min: 'min', cta_again: 'Save your seat', badge: 'Hosted with Webinarclose',
    registered: "You're registered", next: 'What happens next',
    step_cal: 'Add it to your calendar so you do not miss it.',
    step_link: 'This page is your personal entry link. Bookmark it or keep the link below.',
    step_start: 'At the start time, open this link and you go straight in.',
    ics: 'Apple / Outlook (.ics)', gcal: 'Google Calendar', your_link: 'Your personal link', copy: 'Copy link', copied: 'Copied',
    waiting: 'You are in the right place', starts: 'Starts',
    soon: 'The host will start soon. This page refreshes by itself, no need to reload.',
    later: 'Come back to this page at the start time. Nothing to install.',
    live: 'Live now', connecting: 'Connecting...', unmute: 'Tap to unmute', no_video: 'Waiting for the host to start the video.',
    conn_error: 'Could not connect. Trying again in a few seconds.', reload: 'Reload',
    away: 'The host will be right back', away_body: 'The stream paused. Stay on this page: it continues by itself when the host is back.',
    reconnecting: 'Connection lost. Reconnecting...', elsewhere: 'You are watching this webinar in another tab or on another device.', here: 'Watch here',
    ended: 'This webinar has ended', ended_body: 'Thank you for being there. No replay is available yet.',
    back_site: 'Back to the website', back_page: 'Back to the webinar page',
    full: 'This webinar is full', full_body: 'All seats are taken right now. Try again in a few minutes.',
    not_found: 'We could not find your registration', not_found_body: 'The link may be incomplete. Register again with the same email to get your link.',
    register_cta: 'Go to registration', closed: 'Registration is closed.',
    err_name: 'Please enter your name.', err_email: 'Please enter a valid email address.',
    err_rate: 'Too many attempts. Please wait a few minutes and try again.',
    watch_register: 'Register to watch this webinar.',
    check_inbox: 'Check your inbox. We sent your personal link to this email address.',
    no_mail: "You're already registered. Use the link from your confirmation or contact the host.",
    err_cap: 'Registration is full for today. Please try again tomorrow.',
    field_company: 'Company', field_phone: 'Phone number', optional: 'optional', choose: 'Choose one',
    err_required: 'Please fill in this field.', err_invalid: 'Please check this field.',
    welcome: 'Welcome, {first_name}', share_title: 'Invite someone',
    share_body: 'Know someone who should be there? Send them your personal invite link.',
    ended_eyebrow: 'Webinar ended',
    chat: 'Chat', chat_msg: 'Message', chat_send: 'Send', chat_wait: 'Wait a moment before your next message.',
    chat_hide: 'Hide', chat_host: 'Host', chat_empty: 'No messages yet. Say hello.',
    assistant: 'Assistant', chat_ai: 'AI assistant', chat_ai_behalf: 'AI assistant on behalf of {host}',
    chat_ai_notice: 'Some answers in this chat are written by AI. Want a person? Ask for the host and your question is passed on.', chat_pinned: 'Pinned', chat_error: 'Your message was not sent. Try again.',
    chat_closed: 'The chat is closed.', offer: 'Offer', poll: 'Poll', poll_vote: 'Vote', poll_multi: 'Choose one or more.',
    poll_thanks: 'Thanks for voting. The results follow when the poll closes.', poll_results: 'Results', poll_votes: '{n} votes',
    replay: 'Replay', on_demand: 'On demand', replay_register: 'Watch the replay', replay_submit: 'Watch now',
    replay_register_body: 'Fill in your details and the recording starts right away.',
    replay_until: 'Available until {date}', replay_expired: 'This replay is no longer available', replay_expired_body: 'The replay was available until {date}.', organised_by: 'Organised by {name}',
    replay_processing: 'The replay is almost ready', replay_processing_body: 'We are preparing the recording. This page refreshes by itself.',
    replay_unavailable: 'There is no replay for this webinar', watch_replay: 'Watch the replay',
    ended_body_replay: 'Thank you for being there. The replay is ready for you.', speed: 'Speed', quality: 'Quality', auto: 'Auto',
  },
  nl: {
    live_webinar: 'Live webinar', register: 'Reserveer je plek', name: 'Je naam', email: 'E-mailadres',
    submit: 'Reserveer mijn plek', learn: 'Wat je leert', agenda: 'Programma', hosts: 'Gepresenteerd door', faq: 'Vragen',
    min: 'min', cta_again: 'Reserveer je plek', badge: 'Gehost met Webinarclose',
    registered: 'Je bent aangemeld', next: 'Zo gaat het verder',
    step_cal: 'Zet het in je agenda, dan mis je het niet.',
    step_link: 'Deze pagina is je persoonlijke toegangslink. Bewaar hem, of de link hieronder.',
    step_start: 'Open deze link op het starttijdstip en je bent direct binnen.',
    ics: 'Apple / Outlook (.ics)', gcal: 'Google Agenda', your_link: 'Jouw persoonlijke link', copy: 'Kopieer link', copied: 'Gekopieerd',
    waiting: 'Je bent op de juiste plek', starts: 'Begint',
    soon: 'De host begint zo. Deze pagina ververst vanzelf, je hoeft niets te doen.',
    later: 'Kom op het starttijdstip terug naar deze pagina. Je hoeft niets te installeren.',
    live: 'Nu live', connecting: 'Verbinden...', unmute: 'Tik om geluid aan te zetten', no_video: 'Wachten tot de host het beeld start.',
    conn_error: 'Verbinden lukt niet. We proberen het zo opnieuw.', reload: 'Herladen',
    away: 'De host is zo terug', away_body: 'De uitzending staat even stil. Blijf op deze pagina: hij gaat vanzelf verder als de host terug is.',
    reconnecting: 'Verbinding weg. Opnieuw verbinden...', elsewhere: 'Je kijkt dit webinar al in een ander tabblad of op een ander apparaat.', here: 'Hier kijken',
    ended: 'Dit webinar is afgelopen', ended_body: 'Bedankt dat je erbij was. Er is nog geen terugkijkversie.',
    back_site: 'Terug naar de website', back_page: 'Terug naar de webinarpagina',
    full: 'Dit webinar zit vol', full_body: 'Alle plekken zijn nu bezet. Probeer het over een paar minuten opnieuw.',
    not_found: 'We konden je aanmelding niet vinden', not_found_body: 'De link is misschien onvolledig. Meld je opnieuw aan met hetzelfde e-mailadres voor je link.',
    register_cta: 'Naar aanmelden', closed: 'Aanmelden is gesloten.',
    err_name: 'Vul je naam in.', err_email: 'Vul een geldig e-mailadres in.',
    err_rate: 'Te veel pogingen. Wacht een paar minuten en probeer het opnieuw.',
    watch_register: 'Meld je aan om dit webinar te kijken.',
    check_inbox: 'Kijk in je inbox. We hebben je persoonlijke link naar dit e-mailadres gestuurd.',
    no_mail: 'Je bent al aangemeld. Gebruik de link uit je bevestiging of neem contact op met de host.',
    err_cap: 'Aanmelden zit voor vandaag vol. Probeer het morgen opnieuw.',
    field_company: 'Bedrijf', field_phone: 'Telefoonnummer', optional: 'optioneel', choose: 'Maak een keuze',
    err_required: 'Vul dit veld in.', err_invalid: 'Controleer dit veld.',
    welcome: 'Welkom, {first_name}', share_title: 'Nodig iemand uit',
    share_body: 'Ken je iemand die erbij moet zijn? Stuur je persoonlijke uitnodigingslink door.',
    ended_eyebrow: 'Webinar afgelopen',
    chat: 'Chat', chat_msg: 'Bericht', chat_send: 'Verstuur', chat_wait: 'Wacht even voor je volgende bericht.',
    chat_hide: 'Verbergen', chat_host: 'Host', chat_empty: 'Nog geen berichten. Zeg hallo.',
    assistant: 'Assistent', chat_ai: 'AI-assistent', chat_ai_behalf: 'AI-assistent namens {host}',
    chat_ai_notice: 'Sommige antwoorden in deze chat zijn door AI geschreven. Liever een mens? Vraag naar de host, dan wordt je vraag doorgegeven.', chat_pinned: 'Vastgezet', chat_error: 'Je bericht is niet verstuurd. Probeer het opnieuw.',
    chat_closed: 'De chat is gesloten.', offer: 'Aanbod', poll: 'Poll', poll_vote: 'Stem', poll_multi: 'Kies er een of meer.',
    poll_thanks: 'Bedankt voor je stem. De uitslag volgt als de poll sluit.', poll_results: 'Uitslag', poll_votes: '{n} stemmen',
    replay: 'Terugkijken', on_demand: 'On demand', replay_register: 'Bekijk de opname', replay_submit: 'Nu kijken',
    replay_register_body: 'Vul je gegevens in en de opname start direct.',
    replay_until: 'Beschikbaar tot {date}', replay_expired: 'Deze opname is niet meer beschikbaar', replay_expired_body: 'De opname was beschikbaar tot {date}.', organised_by: 'Georganiseerd door {name}',
    replay_processing: 'De opname is bijna klaar', replay_processing_body: 'We zetten de opname klaar. Deze pagina ververst vanzelf.',
    replay_unavailable: 'Er is geen opname van dit webinar', watch_replay: 'Bekijk de opname',
    ended_body_replay: 'Bedankt dat je erbij was. De opname staat voor je klaar.', speed: 'Snelheid', quality: 'Kwaliteit', auto: 'Auto',
  },
} as const;
export type Copy = Record<keyof (typeof COPY)['en'], string>;
export const copyFor = (lang?: string): Copy => (lang === 'nl' ? COPY.nl : COPY.en);

// ---------- shared view model ----------

export interface WebinarRow {
  id: string; tenant_id: string; title: string; slug: string; starts_at: Date; duration_min: number;
  status: 'scheduled' | 'live' | 'ended'; max_viewers: number; page: Page; paused_at?: Date | null; emails_enabled?: boolean; link_delivery?: 'instant' | 'email_only';
  plan?: Plan | null; hide_badge?: boolean; // set where the tenant row is joined; absent = badge on
  kind?: 'live' | 'on_demand'; record?: boolean;
  mail_schedule?: unknown; // per-mail on/off and timing (src/mail-schedule.ts); absent or {} = the default schedule
  replay_gone?: boolean; // set where loaded with replayGoneSql (embed.ts): the recording expired or was purged, none is ready
}
export interface Links { page: string; join?: string; ics?: string; gcal?: string; share?: string; ctas?: { label: string; href: string }[]; replay?: string }

/** Replay settings with defaults: an on-demand webinar exists for its replay, so it is on (and gated) unless switched off. */
export const replaySettings = (w: Pick<WebinarRow, 'kind' | 'page'>) => {
  const r = w.page.replay;
  return { enabled: r?.enabled ?? w.kind === 'on_demand', gated: r?.gated ?? true, deadline: r?.deadline_at ? new Date(r.deadline_at) : undefined, cta: r?.cta };
};
/**
 * Registration is open for the replay: the live session is over, replays are on, the deadline has not passed and the
 * recording has not expired (replay_gone, when the loader set it).
 */
export const replayOpen = (w: Pick<WebinarRow, 'kind' | 'page' | 'status' | 'replay_gone'>, now: Date) => {
  const r = replaySettings(w);
  return w.status === 'ended' && r.enabled && !(r.deadline && r.deadline <= now) && !w.replay_gone;
};
/** "Available until": the replay deadline or the recording expiry, whichever comes first. */
export const replayUntil = (deadline: Date | undefined, expires: Date | null | undefined): Date | undefined =>
  deadline && expires ? (expires < deadline ? expires : deadline) : deadline ?? expires ?? undefined;

export const fill = (s: string, v: Record<string, string>) => s.replace(/\{(\w+)\}/g, (m, k: string) => v[k] ?? m);
export const formatDay = (d: Date, lang: string | undefined, timeZone = 'UTC') =>
  new Intl.DateTimeFormat(lang === 'nl' ? 'nl-NL' : 'en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone }).format(d);
/** Copy with one {date} that never breaks across lines: a <time class="day"> (.day is white-space:nowrap in the page CSS; other times, like the .when start time, still wrap). */
export const fillDay = (s: string, d: Date, lang: string | undefined, timeZone = 'UTC') => {
  const [a, b = ''] = s.split('{date}');
  const iso = new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit', timeZone }).format(d);
  return html`${a}<time class="day" datetime="${iso}">${formatDay(d, lang, timeZone)}</time>${b}`;
};
export const formatWhen = (d: Date, lang: string | undefined, timeZone = 'UTC') =>
  new Intl.DateTimeFormat(lang === 'nl' ? 'nl-NL' : 'en-GB', {
    weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone, timeZoneName: 'short',
  }).format(d);

const icsStamp = (d: Date) => d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
export const endsAt = (w: Pick<WebinarRow, 'starts_at' | 'duration_min'>) => new Date(w.starts_at.getTime() + w.duration_min * 60_000);

export const googleCalendarUrl = (w: WebinarRow, joinUrl: string) =>
  'https://calendar.google.com/calendar/render?' + new URLSearchParams({
    action: 'TEMPLATE', text: w.page.title ?? w.title, dates: `${icsStamp(w.starts_at)}/${icsStamp(endsAt(w))}`, details: joinUrl,
  });

/** RFC 5545 event: CRLF lines, escaped text, folded at 75 octets. */
export function ics(w: WebinarRow, uid: string, joinUrl: string, now = new Date()): string {
  const text = (s: string) => s.replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
  const fold = (l: string) => {
    const parts: string[] = [];
    let cur = '';
    for (const ch of l) {
      if (Buffer.byteLength(cur + ch) > (parts.length ? 74 : 75)) { parts.push(cur); cur = ''; }
      cur += ch;
    }
    return [...parts, cur].join('\r\n ');
  };
  return [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Webinarclose//Webinarclose//EN', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH',
    'BEGIN:VEVENT', `UID:${uid}@webinarclose`, `DTSTAMP:${icsStamp(now)}`, `DTSTART:${icsStamp(w.starts_at)}`, `DTEND:${icsStamp(endsAt(w))}`,
    `SUMMARY:${text(w.page.title ?? w.title)}`, `DESCRIPTION:${text(`Join: ${joinUrl}`)}`, `LOCATION:${text(joinUrl)}`, `URL:${joinUrl}`,
    'END:VEVENT', 'END:VCALENDAR',
  ].map(fold).join('\r\n') + '\r\n';
}

// ---------- layout ----------

/** BRAND.md type: Onest for text, Outfit for headings. Local fonts only (no web font requests), close system fallbacks. */
export const FONT_TEXT = 'Onest,ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,Helvetica,Arial,sans-serif';
export const FONT_DISPLAY = 'Outfit,Onest,ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,Helvetica,Arial,sans-serif';

const CSS = `
*,*::before,*::after{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{margin:0;font:16px/1.55 ${FONT_TEXT};color:#111827;background:#fff;overflow-wrap:anywhere}
img{max-width:100%;height:auto;display:block}
a{color:inherit}
.wrap{max-width:1080px;margin:0 auto;padding:0 16px}
.top{display:flex;align-items:center;min-height:64px}
.top img{max-height:40px;width:auto}
.top .name{font-weight:600}
.eyebrow{display:inline-flex;align-items:center;gap:8px;font-size:13px;font-weight:600;letter-spacing:.04em;text-transform:uppercase;color:#4b5563;margin:8px 0}
.dot{width:8px;height:8px;border-radius:50%;background:var(--brand)}
.live .dot{background:#dc2626}
.ended .dot{background:#9ca3af}
h1,h2{font-family:${FONT_DISPLAY}}
h1{font-size:clamp(28px,6vw,44px);line-height:1.15;margin:0 0 12px;letter-spacing:-.01em;text-wrap:balance}
h2{font-size:20px;margin:0 0 12px}
.sub{font-size:18px;color:#374151;margin:0 0 12px}
.when{font-weight:600;margin:0 0 4px}
.muted{color:#4b5563;text-wrap:pretty}.day{white-space:nowrap}
.grid{display:grid;gap:24px;padding-bottom:40px}
.card{border:1px solid #e5e7eb;border-radius:16px;padding:20px;background:#fff;box-shadow:0 1px 2px rgba(0,0,0,.04),0 8px 24px rgba(0,0,0,.06)}
label{display:block;font-weight:600;font-size:15px;margin:14px 0 6px}
input[type=text],input[type=email],input[type=url],input[type=tel],select,textarea{width:100%;font:inherit;font-size:16px;padding:12px 14px;border:1px solid #d1d5db;border-radius:10px;background:#fff;color:#111827}
input:focus-visible,button:focus-visible,a:focus-visible,summary:focus-visible{outline:3px solid var(--brand);outline-offset:2px}
textarea{min-height:96px;resize:vertical}
select{appearance:auto}
.opt{font-weight:400;color:#6b7280}
.check{display:flex;gap:10px;align-items:flex-start;font-weight:400;font-size:14px;color:#374151}
.check input{width:20px;height:20px;margin:2px 0 0;flex:none}
.hp{position:absolute;left:-10000px;width:1px;height:1px;overflow:hidden}
.btn{display:flex;align-items:center;justify-content:center;width:100%;min-height:52px;margin-top:18px;padding:12px 18px;border:0;border-radius:12px;background:var(--brand);color:var(--on-brand);font:inherit;font-size:17px;font-weight:700;text-decoration:none;cursor:pointer}
.btn.alt{background:#fff;color:#111827;border:1px solid #d1d5db;font-weight:600;min-height:48px;margin-top:10px}
.err{background:#fef2f2;color:#991b1b;border-radius:10px;padding:10px 12px;margin:12px 0 0;font-size:15px}
.notice{background:#ecfdf5;color:#065f46;border-radius:10px;padding:10px 12px;margin:12px 0 0;font-size:15px}
.fielderr{color:#b91c1c;font-size:14px;margin:6px 0 0}
.cover{border-radius:16px;aspect-ratio:16/9;object-fit:cover;width:100%}
.prose p{margin:0 0 14px}
ul.ticks{list-style:none;padding:0;margin:0}
ul.ticks li{position:relative;padding-left:28px;margin:0 0 10px}
ul.ticks li::before{content:"";position:absolute;left:4px;top:.45em;width:12px;height:7px;border-left:2.5px solid var(--accent);border-bottom:2.5px solid var(--accent);transform:rotate(-45deg)}
ol.agenda{padding-left:22px;margin:0}
ol.agenda li{margin:0 0 8px}
.hosts{display:grid;gap:14px}
.host{display:flex;gap:14px;align-items:center}
.host img{width:64px;height:64px;border-radius:50%;object-fit:cover}
.host strong{display:block}
details{border-top:1px solid #e5e7eb;padding:12px 0}
summary{cursor:pointer;font-weight:600}
details p{margin:8px 0 0;color:#374151}
section.block{margin:0 0 28px}
footer{border-top:1px solid #f3f4f6;padding:20px 16px 32px;text-align:center;font-size:13px;color:#4b5563}
footer a{color:#4b5563;font-weight:500;display:inline-block;padding:8px}
.steps{padding-left:22px;margin:0 0 8px}
.steps li{margin:0 0 10px}
.linkbox{display:flex;gap:8px;margin-top:6px}
.linkbox input{flex:1;min-width:0;font-size:14px}
.linkbox button{flex:none;font:inherit;font-size:14px;font-weight:600;padding:0 14px;border-radius:10px;border:1px solid #d1d5db;background:#f9fafb;cursor:pointer}
.single{max-width:640px;margin:0 auto;padding:8px 16px 40px}
.player{position:relative;background:#000;border-radius:14px;overflow:hidden;aspect-ratio:16/9}
.player video{width:100%;height:100%;object-fit:contain;display:block}
.player .st{position:absolute;inset:auto 0 0 0;margin:0;padding:12px;color:#fff;font-size:14px;text-align:center;background:linear-gradient(transparent,rgba(0,0,0,.6))}
.player .unmute{position:absolute;top:12px;left:50%;transform:translateX(-50%);min-height:44px;padding:10px 18px;border:0;border-radius:999px;background:#fff;color:#111827;font:inherit;font-weight:700;cursor:pointer;box-shadow:0 4px 16px rgba(0,0,0,.3)}
.player .pip{position:absolute;right:12px;bottom:12px;width:28%;height:auto;aspect-ratio:16/9;object-fit:cover;border-radius:10px;border:2px solid #fff;background:#000}
.player audio{display:none}
.player-row{display:flex;justify-content:center;gap:8px;margin-top:8px}
.player-row[hidden]{display:none}
.player-row video{flex:1 1 0;min-width:0;max-width:240px;aspect-ratio:16/9;object-fit:cover;border-radius:10px;background:#000}
.vh{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}
.chat{margin-top:20px;border:1px solid #e5e7eb;border-radius:16px;padding:16px}
.chat h2{font-size:17px;margin:0 0 8px}
.chat-list{list-style:none;margin:0;padding:0;max-height:320px;overflow-y:auto}
/* A scrolled list fades out at the top: rows slide away under a clean edge, never a cut-off line right under the pinned bar. */
.chat-pin:not([hidden])+.chat-empty+.chat-list,.chat-pin:not([hidden])+.chat-list{border-top:1px solid #e5e7eb}
.chat-list[data-scrolled="1"]{-webkit-mask-image:linear-gradient(transparent 16px,#000 44px);mask-image:linear-gradient(transparent 16px,#000 44px)}
.chat-list li{padding:6px 0;border-bottom:1px solid #f3f4f6;font-size:15px}
.chat-list li.hidden{display:none}
.chat-list .who,.chat-pin .who{font-weight:700;margin-right:6px}
.chat-list .badge,.chat-pin .badge{font-size:12px;font-weight:700;background:var(--brand);color:var(--on-brand);border-radius:999px;padding:1px 8px;margin-right:6px}
.chat-list .hide{float:right;font:inherit;font-size:13px;background:none;border:0;text-decoration:underline;cursor:pointer;color:#6b7280}
.chat-form{display:flex;gap:8px;margin-top:10px}
.chat-form input{flex:1;min-width:0;font:inherit;font-size:16px;padding:10px 12px;border:1px solid #d1d5db;border-radius:10px}
.chat-form button{flex:none;font:inherit;font-weight:700;padding:0 16px;border:0;border-radius:10px;background:var(--brand);color:var(--on-brand);cursor:pointer}
.chat-note{font-size:13px;margin:6px 0 0;min-height:1em}
.chat-list li.assistant,.chat-pin[data-role=assistant]{background:#eef2ff;border-left:3px solid #4338ca;border-radius:8px;padding:6px 10px;margin:4px 0}
.chat-list .badge.ai,.chat-pin .badge.ai{background:#4338ca;color:#fff}
.chat-pin{display:flex;gap:8px;align-items:baseline;background:#f9fafb;border:1px solid #e5e7eb;border-radius:10px;padding:8px 10px;margin:0 0 8px;font-size:15px}
.chat-pin[hidden],.offer[hidden],.poll[hidden],.poll-form[hidden]{display:none}
.chat-pin .pin-body{min-width:0;overflow-wrap:anywhere}
.chat-pin[data-role]{margin:0 0 8px}
.chat-pin .pin-label{flex:none;font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:.04em;color:#4b5563}
.offer{display:flex;flex-wrap:wrap;gap:12px;align-items:center;justify-content:space-between;margin-top:16px;padding:14px 16px;border:2px solid var(--brand);border-radius:16px}
.offer p{margin:0;font-weight:700;font-size:17px}
.offer .btn{margin:0}
.poll{margin-top:16px;border:1px solid #e5e7eb;border-radius:16px;padding:16px}
.poll h2{font-size:17px;margin:0 0 8px}
.poll-opts label{display:flex;gap:10px;align-items:center;min-height:44px;font-size:15px;cursor:pointer}
.poll-opts input{width:20px;height:20px;margin:0}
.poll-res{list-style:none;margin:8px 0 0;padding:0}
.poll-res li{margin:8px 0;font-size:15px}
.poll-res .bar{height:8px;border-radius:999px;background:#f3f4f6;overflow:hidden;margin-top:4px}
.poll-res .bar span{display:block;height:100%;width:0;background:var(--brand)}
.replay{position:relative;background:#000;border-radius:14px;overflow:hidden;aspect-ratio:16/9}
.replay video{width:100%;height:100%;display:block;background:#000}
.rbar{display:flex;flex-wrap:wrap;gap:12px;align-items:center;margin:12px 0 0}
.rbar label{display:flex;gap:8px;align-items:center;margin:0;font-size:14px}
.rbar select{width:auto;padding:8px 10px;font-size:15px}
.embed body,.embed .single{padding:0}
.embed .single{max-width:none}
@media (min-width:900px){
  .grid{grid-template-columns:minmax(0,1fr) 380px;column-gap:48px;align-items:start}
  .hero{grid-column:1;grid-row:1;padding-top:24px}
  .side{grid-column:2;grid-row:1 / span 2;position:sticky;top:24px;margin-top:24px}
  .main{grid-column:1;grid-row:2}
  .grid.bare{align-items:center;min-height:min(calc(100vh - 160px),640px)}
  .bare .hero{padding-top:0}
  .bare .side{grid-row:1;margin-top:0}
  .again{display:none}
}
@media (prefers-reduced-motion:reduce){*{scroll-behavior:auto!important}}
`;

interface Shell { lang: string; title: string; description?: string; brand: string; image?: string; canonical?: string; refresh?: number; embed?: boolean; noindex?: boolean; scripts?: string[] }

function shell(o: Shell, body: ReturnType<typeof html>) {
  const accent = contrast(o.brand, '#ffffff') >= 3 ? o.brand : '#111827'; // tick marks need contrast on white
  return html`<!doctype html>
<html lang="${o.lang}"${o.embed ? raw(' class="embed"') : ''}>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>${o.title}</title>
${o.description ? html`<meta name="description" content="${o.description}">` : ''}
${o.noindex ? raw('<meta name="robots" content="noindex">') : ''}
${o.canonical ? html`<link rel="canonical" href="${o.canonical}"><meta property="og:url" content="${o.canonical}">` : ''}
<meta property="og:type" content="website">
<meta property="og:title" content="${o.title}">
${o.description ? html`<meta property="og:description" content="${o.description}">` : ''}
${o.image ? html`<meta property="og:image" content="${o.image}"><meta name="twitter:card" content="summary_large_image">` : raw('<meta name="twitter:card" content="summary">')}
<meta name="theme-color" content="${o.brand}">
${o.refresh ? html`<meta http-equiv="refresh" content="${o.refresh}">` : ''}
<style>:root{--brand:${o.brand};--on-brand:${textOn(o.brand)};--accent:${accent}}${raw(CSS)}</style>
${(o.scripts ?? []).map((s) => raw(s))}
</head>
<body>
${body}
</body>
</html>`.s;
}

const header = (p: Page, fallbackName?: string) => {
  const logo = p.logo_url ? html`<img src="${p.logo_url}" alt="${fallbackName ?? 'Logo'}" height="40">` : html`<span class="name">${fallbackName ?? ''}</span>`;
  return html`<header class="wrap top">${p.website_url ? html`<a href="${p.website_url}">${logo}</a>` : logo}</header>`;
};
/** Optional website of this install (WC_SITE_URL). The "Hosted with Webinarclose" badge and the website links on
 * error pages point there; unset = no badge and no website links. */
export const SITE_URL = (process.env.WC_SITE_URL ?? '').replace(/\/+$/, '');
export const badgeUrl = (tenantId: string, medium: 'page' | 'mail' | 'player') =>
  `${SITE_URL}/?ref=${tenantId}&utm_source=badge&utm_medium=${medium}`;
const footer = (t: Copy, w: WebinarRow, medium: 'page' | 'player', embed = false) =>
  SITE_URL && badgeOn(w) ? html`<footer><a href="${badgeUrl(w.tenant_id, medium)}" rel="noopener"${embed ? raw(' target="_blank"') : ''}>${t.badge}</a></footer>` : '';
const when = (w: WebinarRow, t: Copy) => {
  if (w.kind === 'on_demand') return html`<p class="muted" style="margin:0">${t.on_demand} · ${w.duration_min} ${t.min}</p>`;
  const iso = w.starts_at.toISOString();
  return html`<p class="when"><time datetime="${iso}" data-local="${w.page.language ?? 'en'}">${formatWhen(w.starts_at, w.page.language, w.page.timezone)}</time></p>
<p class="muted" style="margin:0">${w.duration_min} ${t.min}</p>`;
};
const PAGE_JS = '<script src="/assets/page.js" defer></script>';

// ---------- hosted registration page ----------

export interface FormState {
  values?: { name?: string; email?: string; answers?: Record<string, string> };
  errors?: { name?: string; email?: string; form?: string; fields?: Record<string, string> }; notice?: string;
}
/** Where the visitor came from, carried from GET to POST as hidden inputs. */
export interface Source { utm: Record<string, string>; ref?: string; referrer?: string }

const fieldInput = (f: FormField, value: string | undefined, error: string | undefined, t: Copy) => {
  const id = `wc-f-${f.key}`, name = `f_${f.key}`;
  const aria = error ? raw(` aria-invalid="true" aria-describedby="${id}-err"`) : '';
  const req = f.required ? raw(' required') : '';
  const label = html`${f.label}${f.required ? '' : html` <span class="opt">(${t.optional})</span>`}`;
  const errP = error ? html`<p class="fielderr" id="${id}-err">${error}</p>` : '';
  if (f.type === 'checkbox') {
    return html`<label class="check"><input type="checkbox" id="${id}" name="${name}" value="1"${value === '1' ? raw(' checked') : ''}${req}${aria}> <span>${label}</span></label>${errP}`;
  }
  const control = f.type === 'textarea'
    ? html`<textarea id="${id}" name="${name}" maxlength="5000"${req}${aria}>${value ?? ''}</textarea>`
    : f.type === 'select'
      ? html`<select id="${id}" name="${name}"${req}${aria}><option value="">${t.choose}</option>${f.options!.map((o) => html`<option${o === value ? raw(' selected') : ''}>${o}</option>`)}</select>`
      : html`<input type="${f.type}" id="${id}" name="${name}" maxlength="500" value="${value ?? ''}"${f.type === 'tel' ? raw(' inputmode="tel" autocomplete="tel"') : f.type === 'email' ? raw(' inputmode="email"') : f.key === 'company' ? raw(' autocomplete="organization"') : ''}${req}${aria}>`;
  return html`<label for="${id}">${label}</label>${control}${errP}`;
};

export function renderRegistrationPage(w: WebinarRow, links: Links, absolute: (p: string) => string, form: FormState = {}, source?: Source, now = new Date()) {
  const p = w.page, t = copyFor(p.language), brand = p.brand_color ?? DEFAULT_BRAND;
  const title = p.title ?? w.title;
  const description = p.subtitle ?? p.description?.split(/\n\s*\n/)[0]?.slice(0, 200);
  const e = form.errors ?? {}, v = form.values ?? {};
  const forReplay = replayOpen(w, now);
  const ended = w.status === 'ended' && !forReplay;
  const until = replaySettings(w).deadline;
  const registerCard = ended
    ? html`<div class="card"><h2>${t.ended}</h2><p class="muted">${t.closed}</p>${p.website_url ? html`<a class="btn" href="${p.website_url}">${t.back_site}</a>` : ''}</div>`
    : html`<form class="card" id="register" method="post" action="${links.page}" novalidate>
<h2>${forReplay ? t.replay_register : t.register}</h2>
${forReplay ? html`<p class="muted" style="margin:0">${t.replay_register_body}${until ? html` ${fillDay(t.replay_until, until, p.language, p.timezone)}.` : ''}</p>` : ''}
${e.form ? html`<p class="err" role="alert">${e.form}</p>` : ''}
${form.notice ? html`<p class="notice" role="status">${form.notice}</p>` : ''}
<label for="wc-name">${t.name}</label>
<input type="text" id="wc-name" name="name" autocomplete="name" required maxlength="200" value="${v.name ?? ''}"${e.name ? raw(' aria-invalid="true" aria-describedby="wc-name-err"') : ''}>
${e.name ? html`<p class="fielderr" id="wc-name-err">${e.name}</p>` : ''}
<label for="wc-email">${t.email}</label>
<input type="email" id="wc-email" name="email" autocomplete="email" inputmode="email" required maxlength="320" value="${v.email ?? ''}"${e.email ? raw(' aria-invalid="true" aria-describedby="wc-email-err"') : ''}>
${e.email ? html`<p class="fielderr" id="wc-email-err">${e.email}</p>` : ''}
${resolveFields(p).map((f) => fieldInput(f, v.answers?.[f.key], e.fields?.[f.key], t))}
${source ? [...Object.entries(source.utm).map(([k, x]) => html`<input type="hidden" name="utm_${k}" value="${x}">`),
    source.ref ? html`<input type="hidden" name="ref" value="${source.ref}">` : '',
    source.referrer ? html`<input type="hidden" name="referrer" value="${source.referrer}">` : ''] : ''}
${p.consent_text ? html`<label class="check"><input type="checkbox" name="consent" value="1"> <span>${p.consent_text}</span></label>` : ''}
<div class="hp" aria-hidden="true"><label for="wc-website">Website</label><input type="text" id="wc-website" name="website" tabindex="-1" autocomplete="off"></div>
<button class="btn" type="submit">${forReplay ? t.replay_submit : t.submit}</button>
</form>`;

  const blocks = [
    p.cover_url ? html`<section class="block"><img class="cover" src="${p.cover_url}" alt="" width="1200" height="675" loading="lazy"></section>` : '',
    p.description ? html`<section class="block prose">${paragraphs(p.description)}</section>` : '',
    p.learn?.length ? html`<section class="block"><h2>${t.learn}</h2><ul class="ticks">${p.learn.map((l) => html`<li>${l}</li>`)}</ul></section>` : '',
    p.agenda?.length ? html`<section class="block"><h2>${t.agenda}</h2><ol class="agenda">${p.agenda.map((l) => html`<li>${l}</li>`)}</ol></section>` : '',
    p.hosts?.length ? html`<section class="block"><h2>${t.hosts}</h2><div class="hosts">${p.hosts.map((h) => html`<div class="host">${h.photo_url ? html`<img src="${h.photo_url}" alt="" width="64" height="64" loading="lazy">` : ''}<div><strong>${h.name}</strong>${h.role ? html`<span class="muted">${h.role}</span>` : ''}</div></div>`)}</div></section>` : '',
    p.faq?.length ? html`<section class="block"><h2>${t.faq}</h2>${p.faq.map((f) => html`<details><summary>${f.q}</summary><p>${f.a}</p></details>`)}</section>` : '',
  ].filter(Boolean);
  // A bare page (no sections) has no .main: hero and form sit side by side, and the form's own button is the only one.
  // With sections, a second button jumps back to the form; hidden on desktop where the form is sticky and visible.
  const main = blocks.length
    ? html`<div class="main">
${blocks}
${ended ? '' : html`<a class="btn again" href="#register">${forReplay ? t.replay_register : t.cta_again}</a>`}
</div>`
    : '';
  const eyebrow = w.status === 'live' ? ['live', t.live] : ended ? ['ended', t.ended_eyebrow]
    : forReplay ? ['', w.kind === 'on_demand' ? t.on_demand : t.replay] : ['', t.live_webinar];

  const body = html`${header(p)}
<main class="wrap grid${blocks.length ? '' : ' bare'}">
<section class="hero">
<p class="eyebrow${eyebrow[0] ? ` ${eyebrow[0]}` : ''}"><span class="dot" aria-hidden="true"></span>${eyebrow[1]}</p>
<h1>${title}</h1>
${p.subtitle ? html`<p class="sub">${p.subtitle}</p>` : ''}
${when(w, t)}
</section>
<aside class="side">${registerCard}</aside>
${main}
</main>
${footer(t, w, 'page')}`;
  return shell({
    lang: p.language ?? 'en', title, description, brand, canonical: absolute(links.page),
    image: p.cover_url ? absolute(p.cover_url) : undefined, scripts: [PAGE_JS],
  }, body);
}

/**
 * Chat under the player and in the studio (public/assets/chat.js). Messages are relayed by the server, which sets the
 * sender name and role; assistant messages always carry the "AI assistant" badge. The newer keys are optional so the
 * studio (host copy) keeps working; missing ones fall back to the English viewer copy.
 */
type ChatCopy = Pick<Copy, 'chat' | 'chat_msg' | 'chat_send' | 'chat_wait' | 'chat_hide' | 'chat_host' | 'chat_empty'>
  & Partial<Pick<Copy, 'chat_ai' | 'chat_pinned' | 'chat_error' | 'chat_closed'>>;
// host: the viewer page names on whose behalf the AI answers and shows a one-time notice above the first AI answer
// (EU AI Act art. 50(1)); the studio passes none.
export const chatPanel = (t: ChatCopy, host?: { name: string; behalf: string; notice: string }) =>
  html`<section class="chat" id="chat" data-wait="${t.chat_wait}" data-hide="${t.chat_hide}" data-host="${t.chat_host}" data-ai="${host?.name ? host.behalf.replace('{host}', () => host.name) : t.chat_ai ?? COPY.en.chat_ai}"${host ? html` data-ai-notice="${host.notice}"` : ''}
  data-error="${t.chat_error ?? COPY.en.chat_error}" data-closed="${t.chat_closed ?? COPY.en.chat_closed}" aria-label="${t.chat}">
<h2>${t.chat}</h2>
<div class="chat-pin" hidden><span class="pin-label">${t.chat_pinned ?? COPY.en.chat_pinned}</span><span class="pin-body"></span></div>
<p class="chat-empty muted">${t.chat_empty}</p>
<ol class="chat-list" aria-live="polite"></ol>
<form class="chat-form" autocomplete="off"><label class="vh" for="chat-msg">${t.chat_msg}</label><input type="text" id="chat-msg" maxlength="500" placeholder="${t.chat_msg}" disabled><button type="submit" disabled>${t.chat_send}</button></form>
<p class="chat-note muted" role="status"></p>
</section>`;

/** Offer banner and poll card under the player (public/assets/player.js fills them from server-sent data). */
const liveExtras = (t: Copy) => html`<aside class="offer" id="offer" hidden aria-label="${t.offer}" aria-live="polite"><p class="offer-h"></p><a class="btn offer-go" href="#" target="_blank" rel="noopener"></a></aside>
<section class="poll" id="poll" hidden aria-label="${t.poll}" data-thanks="${t.poll_thanks}" data-results="${t.poll_results}" data-votes="${t.poll_votes}" data-multi="${t.poll_multi}">
<h2 class="poll-q"></h2>
<p class="poll-hint muted"></p>
<form class="poll-form"><div class="poll-opts"></div><button type="submit" class="btn">${t.poll_vote}</button></form>
<p class="poll-note muted" role="status"></p>
<ol class="poll-res" hidden></ol>
</section>`;

// ---------- join states (hosted /w/{slug}/join and /embed/{id}) ----------

export type JoinState =
  | { kind: 'waiting'; fresh: boolean; startsSoon: boolean }
  | { kind: 'live'; livekitUrl: string; token: string }
  | { kind: 'paused' } // live, but the host is away (src/live.ts)
  | { kind: 'full' }
  | { kind: 'ended' }
  | { kind: 'not_found' }
  | { kind: 'register' }; // embed opened without a registration token

export function renderJoin(w: WebinarRow, state: JoinState, links: Links, opts: { embed?: boolean; absolute: (p: string) => string; livekitScript: string; person?: Person; host?: string }) {
  const p = w.page, t = copyFor(p.language), brand = p.brand_color ?? DEFAULT_BRAND, title = p.title ?? w.title;
  const vars = mergeVars(w, opts.host ?? '', opts.person);
  const welcome = vars.first_name ? merge(t.welcome, vars) : t.waiting;
  const ctaButtons = (links.ctas ?? []).map((c, i) => html`<a class="btn${i ? ' alt' : ''}" href="${c.href}"${opts.embed ? raw(' target="_top"') : ''}>${c.label}</a>`);
  const share = links.share ? html`<div class="card" style="margin-top:20px"><h2>${t.share_title}</h2><p class="muted">${t.share_body}</p>
<div class="linkbox"><input type="url" id="wc-share" readonly value="${links.share}" aria-label="${t.share_title}"><button type="button" data-copy="wc-share" data-done="${t.copied}">${t.copy}</button></div></div>` : '';
  const forward = p.website_url
    ? html`<a class="btn" href="${p.website_url}"${opts.embed ? raw(' target="_top"') : ''}>${t.back_site}</a>`
    : html`<a class="btn alt" href="${links.page}" target="${opts.embed ? '_top' : '_self'}">${t.back_page}</a>`;
  const calendar = links.ics ? html`<a class="btn" href="${links.ics}">${t.ics}</a><a class="btn alt" href="${links.gcal}" target="_blank" rel="noopener">${t.gcal}</a>` : '';
  const named = html`<p class="sub"><strong>${title}</strong></p>`; // every join screen names the webinar
  let content: ReturnType<typeof html>;
  let refresh: number | undefined;
  const scripts = [PAGE_JS];
  switch (state.kind) {
    case 'waiting':
      // Always refresh: someone who opens the page early must still land in the live room (found in a live test).
      refresh = state.startsSoon ? 15 : 120; // server decides the next state; no countdown
      content = state.fresh
        ? html`<h1>${p.thank_you_title ? merge(p.thank_you_title, vars) : t.registered}</h1>${named}${when(w, t)}
${p.thank_you_text ? html`<div class="prose" style="margin-top:16px">${paragraphs(merge(p.thank_you_text, vars))}</div>` : ''}
${ctaButtons.length ? html`<div style="margin-top:8px">${ctaButtons}</div>` : ''}
<div class="card" style="margin-top:20px"><h2>${t.next}</h2>
<ol class="steps"><li>${t.step_cal}</li><li>${t.step_link}</li><li>${t.step_start}</li></ol>
${calendar}
<label for="wc-link">${t.your_link}</label>
<div class="linkbox"><input type="url" id="wc-link" readonly value="${links.join}"><button type="button" data-copy="wc-link" data-done="${t.copied}">${t.copy}</button></div>
</div>${share}`
        : html`<p class="eyebrow"><span class="dot" aria-hidden="true"></span>${welcome}</p><h1>${title}</h1>${when(w, t)}
<div class="card" style="margin-top:20px"><p style="margin:0">${state.startsSoon ? t.soon : t.later}</p>${state.startsSoon ? '' : calendar}</div>`;
      break;
    case 'live':
      scripts.push(opts.livekitScript, '<script src="/assets/chat.js" defer></script>', '<script src="/assets/player.js" defer></script>');
      content = html`<p class="eyebrow live"><span class="dot" aria-hidden="true"></span>${t.live}</p>${opts.embed ? '' : html`<h1>${title}</h1>`}
<div class="player" id="player" data-url="${state.livekitUrl}" data-token="${state.token}" data-novideo="${t.no_video}" data-error="${t.conn_error}"
  data-reconnecting="${t.reconnecting}" data-away="${t.away}" data-elsewhere="${t.elsewhere}" data-here="${t.here}">
<video autoplay muted playsinline></video>
<video class="pip" autoplay muted playsinline hidden></video>
<button type="button" class="unmute" hidden>${t.unmute}</button>
<p class="st" role="status">${t.connecting}</p>
</div>
<div class="player-row" id="player-row" hidden></div>
${liveExtras(t)}
${chatPanel(t, { name: p.hosts?.[0]?.name ?? opts.host ?? '', behalf: t.chat_ai_behalf, notice: t.chat_ai_notice })}`;
      break;
    case 'paused':
      refresh = 15;
      content = html`<p class="eyebrow live"><span class="dot" aria-hidden="true"></span>${t.live}</p><h1>${t.away}</h1><p class="muted">${t.away_body}</p>`;
      break;
    case 'full':
      refresh = 60;
      content = html`<h1>${t.full}</h1>${named}<p class="muted">${t.full_body}</p>${forward}`;
      break;
    case 'ended':
      content = links.replay
        ? html`<h1>${t.ended}</h1>${named}<p class="muted">${t.ended_body_replay}</p><a class="btn" href="${links.replay}"${opts.embed ? raw(' target="_top"') : ''}>${t.watch_replay}</a>`
        : html`<h1>${t.ended}</h1>${named}<p class="muted">${t.ended_body}</p>${forward}`;
      break;
    case 'not_found':
      content = html`<h1>${t.not_found}</h1><p class="muted">${t.not_found_body}</p><a class="btn" href="${links.page}"${opts.embed ? raw(' target="_top"') : ''}>${t.register_cta}</a>`;
      break;
    case 'register':
      content = html`<h1>${title}</h1>${when(w, t)}<p class="muted">${t.watch_register}</p><a class="btn" href="${links.page}" target="_top">${t.register_cta}</a>`;
      break;
  }
  const body = opts.embed
    ? html`<main class="single">${content}</main>${footer(t, w, 'player', true)}`
    : html`${header(p)}<main class="single">${content}</main>${footer(t, w, 'player')}`;
  return shell({ lang: p.language ?? 'en', title, brand, refresh, embed: opts.embed, noindex: true, scripts }, body);
}

// ---------- replay page (/w/{slug}/replay) ----------

export type ReplayState =
  | { kind: 'player'; recordingId: string; hls: string; mp4: string; poster: string; beacon: string; token?: string; until?: Date; cta?: { label: string; href: string } }
  | { kind: 'expired'; until: Date }
  | { kind: 'processing' }
  | { kind: 'unavailable' }
  | { kind: 'not_found' };

export function renderReplay(w: WebinarRow, state: ReplayState, links: Links, opts: { scripts: string[]; person?: Person; host?: string }) {
  const p = w.page, t = copyFor(p.language), brand = p.brand_color ?? DEFAULT_BRAND, title = p.title ?? w.title;
  let content: ReturnType<typeof html>, refresh: number | undefined;
  const scripts = [PAGE_JS];
  switch (state.kind) {
    case 'player': {
      scripts.push(...opts.scripts);
      const speeds = ['1', '1.25', '1.5', '2'];
      content = html`<p class="eyebrow"><span class="dot" aria-hidden="true"></span>${w.kind === 'on_demand' ? t.on_demand : t.replay}</p><h1>${title}</h1>
<div class="replay" id="replay" data-hls="${state.hls}" data-mp4="${state.mp4}" data-beacon="${state.beacon}" data-token="${state.token ?? ''}" data-id="${state.recordingId}" data-auto="${t.auto}">
<video controls playsinline preload="metadata" poster="${state.poster}"></video>
</div>
<div class="rbar">
<label>${t.speed} <select id="wc-speed">${speeds.map((x) => html`<option value="${x}"${x === '1' ? raw(' selected') : ''}>${x}x</option>`)}</select></label>
<label id="wc-quality-l" hidden>${t.quality} <select id="wc-quality"><option value="-1">${t.auto}</option></select></label>
</div>
${state.until ? html`<p class="muted">${fillDay(t.replay_until, state.until, p.language, p.timezone)}</p>` : ''}
${state.cta ? html`<a class="btn" href="${state.cta.href}">${state.cta.label}</a>` : ''}`;
      break;
    }
    case 'expired':
      // Names the webinar like every other screen. The host's website when set; no link back to the webinar page,
      // which past the replay only says registration is closed (a loop), so the page ends calmly on the body text.
      content = html`<p class="eyebrow ended"><span class="dot" aria-hidden="true"></span>${w.kind === 'on_demand' ? t.on_demand : t.replay}</p>
<h1>${t.replay_expired}</h1><p class="sub"><strong>${title}</strong></p>${opts.host ? html`<p>${t.organised_by.replace('{name}', () => opts.host!)}</p>` : ''}<p class="muted">${fillDay(t.replay_expired_body, state.until, p.language, p.timezone)}</p>
${p.website_url ? html`<a class="btn" href="${p.website_url}">${t.back_site}</a>` : ''}`;
      break;
    case 'processing':
      refresh = 60;
      content = html`<h1>${t.replay_processing}</h1><p class="muted">${t.replay_processing_body}</p>`;
      break;
    case 'unavailable':
      // Same as expired: no link back to the ended webinar page (a loop); the host's website only when set.
      content = html`<h1>${t.replay_unavailable}</h1><p class="sub"><strong>${title}</strong></p>
${p.website_url ? html`<a class="btn" href="${p.website_url}">${t.back_site}</a>` : ''}`;
      break;
    case 'not_found':
      content = html`<h1>${t.not_found}</h1><p class="muted">${t.not_found_body}</p><a class="btn" href="${links.page}">${t.register_cta}</a>`;
      break;
  }
  // The organiser's name in the header when there is no logo, so no replay state is an anonymous white page.
  const body = html`${header(p, opts.host)}<main class="single">${content}</main>${footer(t, w, 'player')}`;
  return shell({ lang: p.language ?? 'en', title, brand, refresh, noindex: true, scripts }, body);
}
