// Every mail string lives here; EN default, NL when page.language is nl.
// No em-dashes in copy. {title}, {name}, {host} are filled in by fill().
import { badgeOn } from './plans.js';
import { copyKindOf } from './mail-schedule.js';
import { SITE_URL, badgeUrl, formatDay, formatWhen, html, merge, mergeVars, personalValue, raw, type WebinarRow } from './page.js';

export type MailKind = 'confirmation' | 'reminder_24h' | 'reminder_1h' | 'live' | 'replay_attended' | 'replay_noshow' | 'replay_access';
export const isReplayKind = (k: MailKind) => k.startsWith('replay_');
/** Sent because the registrant asked for exactly this link: no unsubscribe, sent even after an unsubscribe. */
export const isTransactional = (k: MailKind) => k === 'confirmation' || k === 'replay_access';

export const MAIL_COPY = {
  en: {
    subject_confirmation: "You're registered: {title}",
    subject_reminder_24h: 'Tomorrow: {title}',
    subject_reminder_1h: 'Starts in 1 hour: {title}',
    subject_live: 'Starting now: {title}',
    subject_reminder_custom: 'Coming up: {title}', // a reminder at a time the host chose (not 24 h or 1 h before)
    intro_reminder_custom: '{title} is coming up. Here is your personal link again.',
    hi: 'Hi {name},',
    hi_anon: 'Hi,',
    intro_confirmation: 'Your seat for {title} is saved.',
    intro_reminder_24h: '{title} starts in 24 hours. Here is your personal link again.',
    intro_reminder_1h: '{title} starts in one hour. Keep this email at hand.',
    intro_live: '{title} is starting now. Your seat is waiting.',
    when: 'When',
    button: 'Open my webinar page',
    button_live: 'Join now',
    how: 'Nothing to install. Open your link at the start time and you go straight in.',
    personal: 'This link is personal. Please do not forward it.',
    calendar: 'Add it to your calendar:',
    ics: 'Apple / Outlook (.ics)',
    gcal: 'Google Calendar',
    sent_by: 'Sent by Webinarclose on behalf of {host}.',
    badge: 'Hosted with Webinarclose',
    reason: 'You get this email because you registered for {title}.',
    unsubscribe: 'Stop reminders for this webinar',
    unsub_title: 'Stop reminders?',
    unsub_body: 'You will no longer get reminder emails for {title}. Your registration and personal link keep working.',
    unsub_button: 'Stop reminders',
    unsub_done_title: 'Reminders stopped',
    unsub_done_body: 'You will not get more reminders for {title}. Your personal link still works.',
    unsub_unknown: 'This link is not valid anymore.',
    gone_title: 'This webinar is no longer available',
    gone_body: 'This page is no longer online. If you registered, there is nothing more you need to do.',
    gone_powered: 'Powered by Webinarclose',
    unsubscribe_followup: 'Stop emails about this webinar',
    test_subject: '[Test] {subject}',
    test_note: 'This is a test email. Links go to the registration page, not to a personal seat. Only you, the account owner, get test emails.',
    subject_replay_attended: 'The recording: {title}',
    subject_replay_noshow: 'Missed it? Watch the replay: {title}',
    subject_replay_access: 'Your replay link: {title}',
    intro_replay_attended: 'Thanks for joining {title}. Here is the recording, in case you want to see a part again.',
    intro_replay_noshow: 'Sorry we missed you at {title}. The recording is ready, so you can watch it whenever it suits you.',
    intro_replay_access: 'Here is your personal link to watch {title}.',
    button_replay: 'Watch the replay',
    replay_until: 'The replay is available until {date}.',
    replay_how: 'Works on your phone and laptop. Nothing to install.',
  },
  nl: {
    subject_confirmation: 'Je bent aangemeld: {title}',
    subject_reminder_24h: 'Morgen: {title}',
    subject_reminder_1h: 'Over 1 uur: {title}',
    subject_live: 'We beginnen nu: {title}',
    subject_reminder_custom: 'Binnenkort: {title}',
    intro_reminder_custom: '{title} komt eraan. Hier is je persoonlijke link nog een keer.',
    hi: 'Hoi {name},',
    hi_anon: 'Hoi,',
    intro_confirmation: 'Je plek voor {title} is gereserveerd.',
    intro_reminder_24h: '{title} begint over 24 uur. Hier is je persoonlijke link nog een keer.',
    intro_reminder_1h: '{title} begint over een uur. Houd deze mail bij de hand.',
    intro_live: '{title} begint nu. Je plek staat klaar.',
    when: 'Wanneer',
    button: 'Open mijn webinarpagina',
    button_live: 'Doe nu mee',
    how: 'Je hoeft niets te installeren. Open je link op het starttijdstip en je bent direct binnen.',
    personal: 'Deze link is persoonlijk. Stuur hem niet door.',
    calendar: 'Zet het in je agenda:',
    ics: 'Apple / Outlook (.ics)',
    gcal: 'Google Agenda',
    sent_by: 'Verstuurd door Webinarclose namens {host}.',
    badge: 'Gehost met Webinarclose',
    reason: 'Je krijgt deze mail omdat je je hebt aangemeld voor {title}.',
    unsubscribe: 'Geen herinneringen meer voor dit webinar',
    unsub_title: 'Herinneringen stoppen?',
    unsub_body: 'Je krijgt dan geen herinneringsmails meer voor {title}. Je aanmelding en persoonlijke link blijven werken.',
    unsub_button: 'Stop herinneringen',
    unsub_done_title: 'Herinneringen gestopt',
    unsub_done_body: 'Je krijgt geen herinneringen meer voor {title}. Je persoonlijke link werkt nog steeds.',
    unsub_unknown: 'Deze link is niet meer geldig.',
    gone_title: 'Dit webinar is niet meer beschikbaar',
    gone_body: 'Deze pagina is niet meer online. Had je je aangemeld, dan hoef je verder niets te doen.',
    gone_powered: 'Mogelijk gemaakt door Webinarclose',
    unsubscribe_followup: 'Geen mails meer over dit webinar',
    test_subject: '[Test] {subject}',
    test_note: 'Dit is een testmail. Links gaan naar de aanmeldpagina, niet naar een persoonlijke plek. Alleen jij als accounteigenaar krijgt testmails.',
    subject_replay_attended: 'De opname: {title}',
    subject_replay_noshow: 'Gemist? Kijk de opname terug: {title}',
    subject_replay_access: 'Je link om terug te kijken: {title}',
    intro_replay_attended: 'Bedankt dat je erbij was bij {title}. Hier is de opname, voor als je een stuk nog eens wilt zien.',
    intro_replay_noshow: 'Jammer dat je er niet bij kon zijn bij {title}. De opname staat klaar, kijk hem wanneer het jou uitkomt.',
    intro_replay_access: 'Hier is je persoonlijke link om {title} te bekijken.',
    button_replay: 'Bekijk de opname',
    replay_until: 'De opname is beschikbaar tot {date}.',
    replay_how: 'Werkt op je telefoon en laptop. Je hoeft niets te installeren.',
  },
} as const;
export type MailCopy = Record<keyof (typeof MAIL_COPY)['en'], string>;
export const mailCopyFor = (lang?: string): MailCopy => (lang === 'nl' ? MAIL_COPY.nl : MAIL_COPY.en);
export const fill = (s: string, v: Record<string, string>) => s.replace(/\{(\w+)\}/g, (m, k: string) => v[k] ?? m);

/**
 * The name comes from a public form, so anyone can put text into a mail we send. A name that looks like a
 * link or a domain ("Claim your prize at evil.example") or is long gets the plain greeting instead.
 */
export const greetingName = (name: string) => personalValue(name);

/** The host's footer (Settings > Email) as lines: plain text, at most 10 lines, never HTML. */
const hostFooter = (s: string | null | undefined) => (s ?? '').replace(/\r\n?/g, '\n').split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 10);

const C = { aubergine: '#22101F', milk: '#FBF4F0', butter: '#FFD35C', muted: '#6B5A66' };

export interface MailInput {
  kind: MailKind; w: WebinarRow; name: string; host: string; answers?: Record<string, unknown>;
  links: { join: string; ics: string; gcal: string; unsubscribe: string }; // join is the replay link for replay kinds
  until?: Date; // replay deadline
  footer?: string | null; // Settings > Email: the host's own line under the mail (plain text, escaped)
  test?: boolean; // test mail to the account owner (POST /v1/webinars/{id}/emails/test): subject prefix and a note on top
}

/** Subject, HTML and plain text for one mail. All user data is escaped (html`` tag). */
export function renderMail(m: MailInput): { subject: string; html: string; text: string } {
  const t = mailCopyFor(m.w.page.language);
  const title = m.w.page.title ?? m.w.title;
  const v = { title, host: m.host }; // the name only goes in the greeting, through greetingName()
  const f = (s: string) => fill(s, v);
  const replay = isReplayKind(m.kind), transactional = isTransactional(m.kind);
  const when = formatWhen(m.w.starts_at, m.w.page.language, m.w.page.timezone);
  const until = m.until ? fill(t.replay_until, { date: formatDay(m.until, m.w.page.language, m.w.page.timezone) }) : '';
  // Tenant overrides (page.mail.{kind}) take merge fields; registrant values pass personalValue() first.
  const own = m.w.page.mail?.[m.kind];
  const vars = mergeVars(m.w, m.host, { name: m.name, answers: m.answers });
  const ck = copyKindOf(m.kind, m.w.mail_schedule) as MailKind | 'reminder_custom'; // default text follows the timing
  const mailSubject = own?.subject ? merge(own.subject, vars) : f(t[`subject_${ck}`]);
  const subject = m.test ? fill(t.test_subject, { subject: mailSubject }) : mailSubject;
  const intro = own?.intro ? merge(own.intro, vars) : f(t[`intro_${ck}`]);
  const footer = hostFooter(m.footer);
  const name = greetingName(m.name);
  const hi = name ? fill(t.hi, { name }) : t.hi_anon;
  const button = replay ? t.button_replay : m.kind === 'live' ? t.button_live : t.button;
  const how = replay ? t.replay_how : t.how;
  const showCal = m.kind === 'confirmation' || m.kind === 'reminder_24h';
  const p = (s: unknown, style = '') => html`<p style="margin:0 0 16px;${raw(style)}">${s}</p>`;
  const badge = SITE_URL && badgeOn(m.w) ? { text: t.badge, url: badgeUrl(m.w.tenant_id, 'mail') } : undefined;
  const body = html`<!doctype html>
<html lang="${m.w.page.language ?? 'en'}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light"><title>${subject}</title></head>
<body style="margin:0;padding:0;background:${C.milk};color:${C.aubergine};font:16px/1.55 -apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${C.milk}"><tr><td align="center" style="padding:24px 16px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border-radius:12px;overflow:hidden">
<tr><td style="background:${C.aubergine};color:${C.milk};padding:24px">
<p style="margin:0 0 4px;font-size:13px;letter-spacing:.04em;text-transform:uppercase;color:${C.butter}">${m.host}</p>
<h1 style="margin:0;font-size:22px;line-height:1.3;color:${C.milk}">${title}</h1>
</td></tr>
<tr><td style="padding:24px">
${m.test ? p(t.test_note, `font-size:14px;color:${C.muted}`) : ''}
${p(hi)}
${p(intro)}
${replay ? (until ? p(until) : '') : p(html`<strong>${t.when}:</strong> ${when}`)}
<table role="presentation" cellpadding="0" cellspacing="0" style="margin:8px 0 16px"><tr><td style="background:${C.butter};border-radius:8px">
<a href="${m.links.join}" style="display:inline-block;padding:14px 22px;color:${C.aubergine};font-weight:700;text-decoration:none">${button}</a>
</td></tr></table>
${p(how)}
${showCal ? p(html`${t.calendar} <a href="${m.links.ics}" style="color:${C.aubergine}">${t.ics}</a> · <a href="${m.links.gcal}" style="color:${C.aubergine}">${t.gcal}</a>`) : ''}
${p(t.personal, `font-size:14px;color:${C.muted}`)}
</td></tr>
</table>
${footer.length ? html`<p style="max-width:560px;margin:16px auto 0;font-size:13px;color:${C.muted}">${footer.map((l, i) => (i ? html`<br>${l}` : l))}</p>` : ''}
<p style="max-width:560px;margin:16px auto 0;font-size:13px;color:${C.muted}">${f(t.reason)} ${f(t.sent_by)}${transactional ? '' : html`<br><a href="${m.links.unsubscribe}" style="color:${C.muted}">${t.unsubscribe}</a>`}${badge ? html`<br><a href="${badge.url}" style="color:${C.muted}">${badge.text}</a>` : ''}</p>
</td></tr></table>
</body></html>`.s;

  const text = [
    ...(m.test ? [t.test_note, ''] : []), hi, '', intro, '', ...(replay ? (until ? [until, ''] : []) : [`${t.when}: ${when}`, '']), `${button}: ${m.links.join}`, '', how,
    ...(showCal ? ['', `${t.calendar}`, `${t.ics}: ${m.links.ics}`, `${t.gcal}: ${m.links.gcal}`] : []),
    '', t.personal, '', '--', ...(footer.length ? [...footer, ''] : []), f(t.reason), f(t.sent_by),
    ...(transactional ? [] : [`${t.unsubscribe}: ${m.links.unsubscribe}`]),
    ...(badge ? [`${badge.text}: ${badge.url}`] : []),
  ].join('\n');
  return { subject, html: body, text };
}

export interface FollowupInput {
  w: WebinarRow; host: string; subject: string; body: string; footer?: string | null;
  links: { unsubscribe: string };
}

/**
 * Follow-up mail after a webinar (an approved followup_drafts row). The subject and body are the tenant's own plain
 * text, sent as written: escaped in HTML, blank lines make paragraphs, line breaks stay. No join button; the footer
 * says why the person gets it, who sent it and how to stop mails about this webinar (like the reminders).
 */
export function renderFollowup(m: FollowupInput): { subject: string; html: string; text: string } {
  const t = mailCopyFor(m.w.page.language);
  const title = m.w.page.title ?? m.w.title;
  const f = (s: string) => fill(s, { title, host: m.host });
  const subject = m.subject.replace(/[\r\n]+/g, ' ').trim();
  const body = m.body.replace(/\r\n?/g, '\n').trim();
  const paras = body.split(/\n{2,}/).map((para) => para.split('\n'));
  const badge = SITE_URL && badgeOn(m.w) ? { text: t.badge, url: badgeUrl(m.w.tenant_id, 'mail') } : undefined;
  const footer = hostFooter(m.footer);
  const html_ = html`<!doctype html>
<html lang="${m.w.page.language ?? 'en'}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light"><title>${subject}</title></head>
<body style="margin:0;padding:0;background:${C.milk};color:${C.aubergine};font:16px/1.55 -apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${C.milk}"><tr><td align="center" style="padding:24px 16px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border-radius:12px;overflow:hidden">
<tr><td style="background:${C.aubergine};color:${C.milk};padding:24px">
<p style="margin:0 0 4px;font-size:13px;letter-spacing:.04em;text-transform:uppercase;color:${C.butter}">${m.host}</p>
<h1 style="margin:0;font-size:22px;line-height:1.3;color:${C.milk}">${title}</h1>
</td></tr>
<tr><td style="padding:24px">
${paras.map((lines) => html`<p style="margin:0 0 16px">${lines.map((l, i) => (i ? html`<br>${l}` : l))}</p>`)}
</td></tr>
</table>
${footer.length ? html`<p style="max-width:560px;margin:16px auto 0;font-size:13px;color:${C.muted}">${footer.map((l, i) => (i ? html`<br>${l}` : l))}</p>` : ''}
<p style="max-width:560px;margin:16px auto 0;font-size:13px;color:${C.muted}">${f(t.reason)} ${f(t.sent_by)}<br><a href="${m.links.unsubscribe}" style="color:${C.muted}">${t.unsubscribe_followup}</a>${badge ? html`<br><a href="${badge.url}" style="color:${C.muted}">${badge.text}</a>` : ''}</p>
</td></tr></table>
</body></html>`.s;
  const text = [
    body, '', '--', ...(footer.length ? [...footer, ''] : []), f(t.reason), f(t.sent_by), `${t.unsubscribe_followup}: ${m.links.unsubscribe}`,
    ...(badge ? [`${badge.text}: ${badge.url}`] : []),
  ].join('\n');
  return { subject, html: html_, text };
}

/** Small confirm/done page for /u/{token}. A GET only shows the button, so link scanners cannot unsubscribe. */
export function renderUnsubscribePage(lang: string | undefined, title: string | undefined, state: 'confirm' | 'done' | 'unknown', action = '') {
  const t = mailCopyFor(lang);
  const v = { title: title ?? '' };
  const [h, b] = state === 'confirm' ? [t.unsub_title, fill(t.unsub_body, v)]
    : state === 'done' ? [t.unsub_done_title, fill(t.unsub_done_body, v)] : [t.unsub_unknown, ''];
  return html`<!doctype html><html lang="${lang ?? 'en'}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>${h}</title></head>
<body style="margin:0;background:${C.milk};color:${C.aubergine};font:16px/1.55 system-ui,-apple-system,'Segoe UI',Roboto,sans-serif">
<main style="max-width:480px;margin:0 auto;padding:48px 16px">
<h1 style="font-size:24px;margin:0 0 12px">${h}</h1>
${b ? html`<p>${b}</p>` : ''}
${state === 'confirm' ? html`<form method="post" action="${action}"><button type="submit" style="background:${C.butter};color:${C.aubergine};border:0;border-radius:8px;padding:14px 22px;font:inherit;font-weight:700;cursor:pointer">${t.unsub_button}</button></form>` : ''}
</main></body></html>`.s;
}

/** Webinarclose W (ref/logo/webinarclose-symbol-light.svg), inline so the 410 page makes no extra request. */
const W_SYMBOL = 'M6 6L4 6L8.4 24L11.2 24L14.46 13.71L16.8 24L26.5 24Q26.8 24 27.07 23.89Q27.35 23.77 27.56 23.56Q27.77 23.35 27.89 23.07Q28 22.8 28 22.5L28 7.5Q28 7.2 27.89 6.93Q27.77 6.65 27.56 6.44Q27.35 6.23 27.07 6.11Q26.8 6 26.5 6L22.6 6L19.67 15.08L16.9 6L12.7 6L9.67 18.69L6 6Z';

/**
 * 410 page for a webinar whose tenant no longer passes the billing gate (canceled, refunded, unpaid).
 * Names the webinar and host so the visitor knows what closed; Webinarclose only as a small sign-off (the URL is the organiser's).
 */
export function renderGonePage(lang: string | undefined, title?: string, host?: string) {
  const t = mailCopyFor(lang);
  const powered = html`<svg viewBox="4 6 24 18" width="21" height="16" aria-hidden="true" focusable="false"><path fill="${C.aubergine}" d="${W_SYMBOL}"/></svg>${t.gone_powered}`;
  return html`<!doctype html><html lang="${lang === 'nl' ? 'nl' : 'en'}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>${t.gone_title}</title>
<style>a:focus-visible{outline:3px solid ${C.aubergine};outline-offset:3px;border-radius:4px}</style></head>
<body style="margin:0;display:flex;flex-direction:column;min-height:100vh;overflow-wrap:anywhere;background:${C.milk};color:${C.aubergine};font:16px/1.55 system-ui,-apple-system,'Segoe UI',Roboto,sans-serif">
<main style="flex:1;width:100%;box-sizing:border-box;max-width:480px;margin:0 auto;padding:clamp(48px,16vh,160px) 16px 32px">
${title ? html`<p style="margin:0 0 8px;font-size:14px;line-height:1.4;color:${C.muted}">${host ? html`${host} · ` : ''}${title}</p>` : ''}
<h1 style="font-size:clamp(24px,5vw,30px);line-height:1.25;letter-spacing:-.01em;margin:0 0 12px;text-wrap:balance">${t.gone_title}</h1>
<p style="margin:0;text-wrap:pretty">${t.gone_body}</p>
</main>
<footer style="max-width:480px;width:100%;box-sizing:border-box;margin:0 auto;padding:24px 16px 32px;font-size:13px">
${SITE_URL ? html`<a href="${SITE_URL}" rel="noopener" style="display:inline-flex;align-items:center;gap:8px;color:${C.muted};text-decoration:none">${powered}</a>` : html`<span style="display:inline-flex;align-items:center;gap:8px;color:${C.muted}">${powered}</span>`}
</footer>
</body></html>`.s;
}

// ---------- account mails (host app): login link, welcome, recording expiry warning ----------
// Never put an API key in these mails.

export type AccountMailKind = 'login' | 'welcome' | 'recording_expiry';
export const ACCOUNT_MAIL_COPY = {
  en: {
    subject_login: 'Your Webinarclose login link',
    subject_welcome: 'Welcome to Webinarclose',
    intro_login: 'Use this button to log in to your Webinarclose dashboard for {account}. The link works once and expires in 15 minutes.',
    intro_welcome: 'Your Webinarclose account for {account} is ready. Log in to your dashboard to plan your first webinar, set up the registration page and go live from your browser.',
    button_login: 'Log in to Webinarclose',
    button_welcome: 'Open my dashboard',
    note_login: 'Did not ask for this? Then you can ignore this email. Nobody can log in without this link.',
    note_welcome: 'Your API key was shown once after payment and is not in this email. You can make a new key in your dashboard under Account.',
    subject_recording_expiry: 'Your recording of {title} will be deleted on {date}',
    intro_recording_expiry: 'We keep the recording of {title} until {date}. After that we delete it for good, and the replay page stops working. Download the MP4 now if you want to keep it.',
    button_recording_expiry: 'Download the MP4',
    note_recording_expiry: 'Your API key works too: the Webinarclose API gives you the download, also after your subscription has ended.',
    footer: 'Webinarclose, webinar software that tells you who to call.',
  },
  nl: {
    subject_login: 'Je inloglink voor Webinarclose',
    subject_welcome: 'Welkom bij Webinarclose',
    intro_login: 'Met deze knop log je in op je Webinarclose-dashboard voor {account}. De link werkt één keer en verloopt na 15 minuten.',
    intro_welcome: 'Je Webinarclose-account voor {account} staat klaar. Log in op je dashboard om je eerste webinar te plannen, de aanmeldpagina in te richten en live te gaan vanuit je browser.',
    button_login: 'Inloggen bij Webinarclose',
    button_welcome: 'Open mijn dashboard',
    note_login: 'Niet aangevraagd? Dan kun je deze mail negeren. Zonder deze link kan niemand inloggen.',
    note_welcome: 'Je API-sleutel kreeg je één keer te zien na de betaling en staat niet in deze mail. Een nieuwe sleutel maak je in je dashboard onder Account.',
    subject_recording_expiry: 'Je opname van {title} wordt op {date} verwijderd',
    intro_recording_expiry: 'We bewaren de opname van {title} tot {date}. Daarna verwijderen we hem definitief en werkt de replaypagina niet meer. Download de MP4 nu als je hem wilt houden.',
    button_recording_expiry: 'Download de MP4',
    note_recording_expiry: 'Je API-sleutel werkt ook: via de Webinarclose API download je de opname, ook nadat je abonnement is beëindigd.',
    footer: 'Webinarclose, webinarsoftware die je vertelt wie je moet bellen.',
  },
} as const;

/**
 * Login, welcome or recording expiry mail. account is the tenant name (escaped like everything else);
 * vars fills {title} and {date} of the recording expiry mail.
 */
export function renderAccountMail(kind: AccountMailKind, lang: string | undefined, account: string, link: string, vars: { title?: string; date?: string } = {}) {
  const t = lang === 'nl' ? ACCOUNT_MAIL_COPY.nl : ACCOUNT_MAIL_COPY.en;
  const v = { account, ...vars };
  const subject = fill(t[`subject_${kind}`], v);
  const intro = fill(t[`intro_${kind}`], v);
  const button = t[`button_${kind}`];
  const note = t[`note_${kind}`];
  const body = html`<!doctype html>
<html lang="${lang === 'nl' ? 'nl' : 'en'}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light"><title>${subject}</title></head>
<body style="margin:0;padding:0;background:${C.milk};color:${C.aubergine};font:16px/1.55 -apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${C.milk}"><tr><td align="center" style="padding:24px 16px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border-radius:16px;overflow:hidden">
<tr><td style="background:${C.aubergine};color:${C.milk};padding:24px">
<p style="margin:0;font-size:20px;font-weight:700;color:${C.milk}">webinarclose</p>
</td></tr>
<tr><td style="padding:24px">
<h1 style="margin:0 0 16px;font-size:22px;line-height:1.3">${subject}</h1>
<p style="margin:0 0 16px">${intro}</p>
<table role="presentation" cellpadding="0" cellspacing="0" style="margin:8px 0 16px"><tr><td style="background:${C.butter};border-radius:999px">
<a href="${link}" style="display:inline-block;padding:14px 24px;color:${C.aubergine};font-weight:700;text-decoration:none">${button}</a>
</td></tr></table>
<p style="margin:0 0 16px;font-size:14px;color:${C.muted}">${note}</p>
</td></tr>
</table>
<p style="max-width:560px;margin:16px auto 0;font-size:13px;color:${C.muted}">${t.footer}</p>
</td></tr></table>
</body></html>`.s;
  const text = [subject, '', intro, '', `${button}: ${link}`, '', note, '', '--', t.footer].join('\n');
  return { subject, html: body, text };
}

// ---------- checkout recovery (WC_CHECKOUT_RECOVERY=on): one mail after an abandoned Stripe Checkout ----------
// Sent only with the buyer's promotions opt-in from the Checkout consent box.

export const CHECKOUT_RECOVERY_COPY = {
  en: {
    subject: 'Your Webinarclose checkout is still open',
    intro: 'You started a Webinarclose {plan} subscription but did not finish the payment. Your choice is saved: the button below takes you back to the same checkout. It works for 30 days.',
    button: 'Finish my checkout',
    note: 'Questions first, or would a different plan fit better? Just reply to this email, a person reads it. Every plan has 14 days money back.',
  },
  nl: {
    subject: 'Je bestelling bij Webinarclose staat nog open',
    intro: 'Je begon aan een Webinarclose {plan}-abonnement maar rondde de betaling niet af. Je keuze is bewaard: met de knop hieronder ga je terug naar dezelfde checkout. Hij werkt 30 dagen.',
    button: 'Bestelling afronden',
    note: 'Eerst een vraag, of past een ander plan beter? Antwoord gewoon op deze mail, een mens leest hem. Elk plan heeft 14 dagen geld terug.',
  },
} as const;

const PLAN_LABEL: Record<string, string> = { starter: 'Starter', pro: 'Pro', business: 'Business', scale: 'Scale' };

/** The recovery mail. link is Stripe's after_expiration.recovery.url (https only, checked in billing.ts checkRecovery). */
export function renderCheckoutRecoveryMail(lang: string | undefined, plan: string | null | undefined, link: string) {
  const t = lang === 'nl' ? CHECKOUT_RECOVERY_COPY.nl : CHECKOUT_RECOVERY_COPY.en;
  const intro = fill(t.intro, { plan: PLAN_LABEL[plan ?? ''] ?? 'Webinarclose' }).replace('Webinarclose Webinarclose', 'Webinarclose');
  const footer = (lang === 'nl' ? ACCOUNT_MAIL_COPY.nl : ACCOUNT_MAIL_COPY.en).footer;
  const body = html`<!doctype html>
<html lang="${lang === 'nl' ? 'nl' : 'en'}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light"><title>${t.subject}</title></head>
<body style="margin:0;padding:0;background:${C.milk};color:${C.aubergine};font:16px/1.55 -apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${C.milk}"><tr><td align="center" style="padding:24px 16px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border-radius:16px;overflow:hidden">
<tr><td style="background:${C.aubergine};color:${C.milk};padding:24px"><p style="margin:0;font-size:20px;font-weight:700;color:${C.milk}">webinarclose</p></td></tr>
<tr><td style="padding:24px">
<h1 style="margin:0 0 16px;font-size:22px;line-height:1.3">${t.subject}</h1>
<p style="margin:0 0 16px">${intro}</p>
<table role="presentation" cellpadding="0" cellspacing="0" style="margin:8px 0 16px"><tr><td style="background:${C.butter};border-radius:999px">
<a href="${link}" style="display:inline-block;padding:14px 24px;color:${C.aubergine};font-weight:700;text-decoration:none">${t.button}</a>
</td></tr></table>
<p style="margin:0 0 16px;font-size:14px;color:${C.muted}">${t.note}</p>
</td></tr></table>
<p style="max-width:560px;margin:16px auto 0;font-size:13px;color:${C.muted}">${footer}</p>
</td></tr></table>
</body></html>`.s;
  const text = [t.subject, '', intro, '', `${t.button}: ${link}`, '', t.note, '', '--', footer].join('\n');
  return { subject: t.subject, html: body, text };
}
