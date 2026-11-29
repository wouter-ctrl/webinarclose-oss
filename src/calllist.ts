/**
 * Call-list scoring (PLAN.md section 4): pure functions, all math in code, no I/O. Owner: WP3.
 * The SQL that gathers LeadSignals lives in src/followups.ts (one pass per webinar).
 * Reason texts en + nl. No em-dashes.
 */
export type Lang = 'en' | 'nl';
export type Tier = 'hot' | 'warm' | 'cold';
export type NextStep = 'call_now' | 'send_followup' | 'nurture' | 'reengage_no_show';
export const TIERS = ['hot', 'warm', 'cold'] as const;
export const WEIGHTS_VERSION = 1;

/** Everything scoring needs about one registration, from one SQL pass. */
export interface LeadSignals {
  registration_id: string;
  email: string;
  name: string;
  attended: boolean;
  watch_s: number;
  duration_min: number;
  cta_clicks: string[]; // one CTA key per click, in click order
  chat_messages: string[]; // the person's visible chat messages, in order
  poll_answers: number;
  custom_answers_filled: number;
  utm: Record<string, string>;
  came_via_ref: boolean; // registered through another registrant's ref code (same webinar)
  referrals_made: number; // registrations that came in through this person's ref code
  unsubscribed: boolean;
  suppressed: boolean;
  followup_status: string | null;
}

export type ReasonCode = 'attended' | 'watched' | 'cta' | 'questions' | 'chat' | 'buying_intent' | 'polls' | 'answers'
  | 'referred' | 'via_ref' | 'unsubscribed' | 'suppressed' | 'utm_source' | 'no_show';
export interface Reason { code: ReasonCode; points: number; text: string }

export interface ScoredLead {
  registration_id: string;
  email: string;
  name: string;
  tier: Tier;
  score: number;
  next_step: NextStep;
  reasons: Reason[];
  signals: {
    attended: boolean; watch_s: number; watch_pct: number; duration_min: number; cta_clicks: number; cta_keys: string[];
    chat_messages: number; questions: number; buying_intent: string | null; poll_answers: number;
    custom_answers_filled: number; referrals_made: number; came_via_ref: boolean; utm_source: string | null;
    unsubscribed: boolean; suppressed: boolean;
  };
  followup: { status: string | null };
}

// ---------- detection ----------

// A question without "?" (code review L5): a wh-word followed by another word (not "what a ...", "how cool"), or an
// auxiliary verb followed by a subject ("can I", "is it", "zijn de"), so "Is great!", "Do it" and "Can't wait" are not.
const W = '(?![\\p{L}\\p{N}])';
const START = '^[^\\p{L}\\p{N}]*';
const SUBJ_EN = 'i|you|we|they|he|she|it|there|this|that|these|those|the|my|your|our|anyone|someone|anybody|u';
const SUBJ_NL = 'ik|je|jij|u|we|wij|jullie|ze|zij|hij|het|er|dit|dat|deze|die|de|een|mijn|jouw|onze|iemand';
const QUESTION_START = new RegExp([
  `${START}(?:what|wat)${W}(?!\\s+(?:a|an|een)${W})\\s+\\p{L}`,
  `${START}(?:how|hoe)${W}(?!\\s+(?:cool|great|nice|awesome|amazing|leuk|mooi|gaaf|tof|vet)${W})\\s+\\p{L}`,
  `${START}(?:when|where|why|who|which|wanneer|waar|waarom|wie|welke|welk)\\s+\\p{L}`,
  `${START}(?:can|could|does|did|is|are|was|were|will|would|should|has|have)\\s+(?:${SUBJ_EN})${W}`,
  `${START}do\\s+(?:i|you|we|they|u)${W}`,
  `${START}(?:kan|kun|kunnen|is|zijn|heeft|hebben|werkt|wil|willen|moet|moeten|mag|mogen)\\s+(?:${SUBJ_NL})${W}`,
].join('|'), 'iu');
const INTENT_WORDS = ['price', 'pricing', 'cost', 'buy', 'purchase', 'demo', 'trial', 'quote', 'contract', 'offer', 'discount',
  'prijs', 'kosten', 'kopen', 'offerte', 'proefperiode', 'korting'];
const INTENT = new RegExp(`(?<![\\p{L}\\p{N}])(${INTENT_WORDS.join('|')})(?![\\p{L}\\p{N}])`, 'iu');

/** A chat message is a question when it has a "?" or starts like a question (en/nl, see QUESTION_START). */
export const isQuestion = (text: string) => text.includes('?') || QUESTION_START.test(text);
/** The first buying-intent word in a text (whole word, case-insensitive), lowercased, or null. */
export const intentWord = (text: string) => INTENT.exec(text)?.[1]?.toLowerCase() ?? null;

/**
 * Seconds watched (code review L4): each session [joined, left or now] in epoch seconds, clamped to the webinar window
 * [from (went live; null = no lower bound), to (ended or now)], overlapping sessions (two devices) merged so they
 * count once.
 */
export function watchedSeconds(sessions: readonly (readonly [number, number])[], from: number | null, to: number): number {
  const clamped = sessions
    .map(([a, b]) => [Math.max(a, from ?? -Infinity), Math.min(b, to)] as const)
    .filter(([a, b]) => b > a)
    .sort((x, y) => x[0] - y[0]);
  let total = 0, curA = -Infinity, curB = -Infinity;
  for (const [a, b] of clamped) {
    if (a > curB) { if (curB > curA) total += curB - curA; curA = a; curB = b; } else curB = Math.max(curB, b);
  }
  if (curB > curA) total += curB - curA;
  return Math.round(total);
}

export const watchPct = (watchS: number, durationMin: number) =>
  durationMin > 0 ? Math.min(100, Math.round((watchS / (durationMin * 60)) * 100)) : 0;

const EXCERPT = 80;
const excerpt = (s: string) => {
  const t = s.trim().replace(/\s+/g, ' ');
  return t.length > EXCERPT ? `${t.slice(0, EXCERPT - 3)}...` : t;
};

// ---------- copy ----------

type Copy = {
  attended: string; watched: (pct: number, min: number, of: number) => string; cta: (parts: string) => string;
  questions: (n: number, first: string) => string; chat: (n: number) => string; intent: (w: string) => string;
  polls: (n: number) => string; answers: (n: number) => string; referred: (n: number) => string; via_ref: string;
  unsubscribed: string; suppressed: string; utm: (s: string) => string; no_show: string;
};
const COPY: Record<Lang, Copy> = {
  en: {
    attended: 'attended live',
    watched: (pct, min, of) => `watched ${pct}% (${min} of ${of} min)`,
    cta: (parts) => `clicked CTA ${parts}`,
    questions: (n, first) => `asked ${n} ${n === 1 ? 'question' : 'questions'}, first: '${first}'`,
    chat: (n) => `sent ${n} chat ${n === 1 ? 'message' : 'messages'}`,
    intent: (w) => `mentioned "${w}"`,
    polls: (n) => `answered ${n} ${n === 1 ? 'poll' : 'polls'}`,
    answers: (n) => `filled in ${n} registration ${n === 1 ? 'question' : 'questions'}`,
    referred: (n) => `referred ${n} ${n === 1 ? 'person' : 'people'}`,
    via_ref: "came via another registrant's invite link",
    unsubscribed: 'unsubscribed from emails for this webinar',
    suppressed: 'email address bounced or complained, no mail possible',
    utm: (s) => `came from utm_source=${s}`,
    no_show: 'did not attend',
  },
  nl: {
    attended: 'was live aanwezig',
    watched: (pct, min, of) => `keek ${pct}% (${min} van ${of} min)`,
    cta: (parts) => `klikte op CTA ${parts}`,
    questions: (n, first) => `stelde ${n} ${n === 1 ? 'vraag' : 'vragen'}, eerste: '${first}'`,
    chat: (n) => `stuurde ${n} ${n === 1 ? 'chatbericht' : 'chatberichten'}`,
    intent: (w) => `noemde "${w}"`,
    polls: (n) => `beantwoordde ${n} ${n === 1 ? 'poll' : 'polls'}`,
    answers: (n) => `vulde ${n} ${n === 1 ? 'aanmeldvraag' : 'aanmeldvragen'} in`,
    referred: (n) => `bracht ${n} ${n === 1 ? 'persoon' : 'personen'} aan`,
    via_ref: 'kwam via de uitnodigingslink van een andere deelnemer',
    unsubscribed: 'heeft zich afgemeld voor mails over dit webinar',
    suppressed: 'e-mailadres gebounced of klacht, geen mail mogelijk',
    utm: (s) => `kwam via utm_source=${s}`,
    no_show: 'was er niet bij',
  },
};

// ---------- scoring ----------

/** Scores one registration (0-100) with reasons in `lang`. Weights: PLAN.md section 4, weights_version 1. */
export function scoreLead(s: LeadSignals, lang: Lang): ScoredLead {
  const t = COPY[lang];
  const reasons: Reason[] = [];
  const add = (code: ReasonCode, points: number, text: string) => reasons.push({ code, points, text });
  const pct = watchPct(s.watch_s, s.duration_min);

  if (s.attended) {
    add('attended', 15, t.attended);
    // Minutes in the reason never exceed the planned duration (a webinar that ran over still reads "60 of 60 min").
    add('watched', Math.min(30, Math.round(pct * 0.3)), t.watched(pct, Math.min(Math.round(s.watch_s / 60), s.duration_min), s.duration_min));
  } else add('no_show', 0, t.no_show);

  const clicks = s.cta_clicks.length;
  if (clicks) {
    const perKey = new Map<string, number>();
    for (const k of s.cta_clicks) perKey.set(k, (perKey.get(k) ?? 0) + 1);
    add('cta', Math.min(30, 20 + 5 * (clicks - 1)), t.cta([...perKey].map(([k, n]) => `${k} ${n}x`).join(', ')));
  }

  // A question scores as a question, the other messages as chat (a message never counts twice).
  const questions = s.chat_messages.filter(isQuestion);
  const plain = s.chat_messages.length - questions.length;
  if (questions.length) add('questions', Math.min(12, 6 * questions.length), t.questions(questions.length, excerpt(questions[0]!)));
  if (plain) add('chat', Math.min(9, 3 * plain), t.chat(plain));
  const intent = s.chat_messages.map(intentWord).find((w) => w !== null) ?? null;
  if (intent) add('buying_intent', 10, t.intent(intent));

  if (s.poll_answers > 0) add('polls', Math.min(6, 3 * s.poll_answers), t.polls(s.poll_answers));
  if (s.custom_answers_filled > 0) add('answers', Math.min(3, s.custom_answers_filled), t.answers(s.custom_answers_filled));
  if (s.referrals_made > 0) add('referred', 5, t.referred(s.referrals_made));
  if (s.came_via_ref) add('via_ref', 2, t.via_ref);
  if (s.unsubscribed) add('unsubscribed', -10, t.unsubscribed);
  if (s.suppressed) add('suppressed', 0, t.suppressed);
  const utmSource = s.utm.source ?? null;
  if (utmSource) add('utm_source', 0, t.utm(utmSource));

  const score = Math.max(0, Math.min(100, reasons.reduce((n, r) => n + r.points, 0)));
  const tier: Tier = score >= 60 || (clicks > 0 && pct >= 50) ? 'hot' : score >= 30 ? 'warm' : 'cold';
  const next_step: NextStep = !s.attended ? 'reengage_no_show' : tier === 'hot' ? 'call_now' : tier === 'warm' ? 'send_followup' : 'nurture';
  return {
    registration_id: s.registration_id, email: s.email, name: s.name, tier, score, next_step, reasons,
    signals: {
      attended: s.attended, watch_s: s.watch_s, watch_pct: pct, duration_min: s.duration_min, cta_clicks: clicks,
      cta_keys: [...new Set(s.cta_clicks)], chat_messages: s.chat_messages.length, questions: questions.length,
      buying_intent: intent, poll_answers: s.poll_answers, custom_answers_filled: s.custom_answers_filled,
      referrals_made: s.referrals_made, came_via_ref: s.came_via_ref, utm_source: utmSource,
      unsubscribed: s.unsubscribed, suppressed: s.suppressed,
    },
    followup: { status: s.followup_status },
  };
}

/** Scores and sorts: score desc, cta clicks desc, watch_s desc, email asc (code-unit order, locale independent). */
export function scoreCallList(rows: LeadSignals[], lang: Lang): ScoredLead[] {
  return rows.map((r) => scoreLead(r, lang)).sort((a, b) =>
    b.score - a.score || b.signals.cta_clicks - a.signals.cta_clicks || b.signals.watch_s - a.signals.watch_s
    || (a.email < b.email ? -1 : a.email > b.email ? 1 : 0));
}
