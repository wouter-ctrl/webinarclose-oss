import { describe, expect, it } from 'vitest';
import { intentWord, isQuestion, scoreCallList, scoreLead, watchPct, type LeadSignals } from '../src/calllist.js';

// Pure fixtures: every rule of PLAN.md section 4 (weights_version 1).
const lead = (o: Partial<LeadSignals> = {}): LeadSignals => ({
  registration_id: '00000000-0000-4000-8000-000000000001', email: 'a@x.example', name: 'A',
  attended: false, watch_s: 0, duration_min: 45, cta_clicks: [], chat_messages: [], poll_answers: 0,
  custom_answers_filled: 0, utm: {}, came_via_ref: false, referrals_made: 0, unsubscribed: false, suppressed: false,
  followup_status: null, ...o,
});
const pts = (l: LeadSignals, code: string) => scoreLead(l, 'en').reasons.find((r) => r.code === code)?.points;
const attended = (watch_s: number, o: Partial<LeadSignals> = {}) => lead({ attended: true, watch_s, ...o });

describe('watch percentage', () => {
  it('is rounded, capped at 100 and 0 without a duration', () => {
    expect(watchPct(41 * 60, 45)).toBe(91);
    expect(watchPct(27 * 60 + 36, 45)).toBe(61); // 61.33
    expect(watchPct(10_000, 45)).toBe(100);
    expect(watchPct(100, 0)).toBe(0);
  });
});

describe('points', () => {
  it('attended +15 and watch_pct x 0.30 (max 30)', () => {
    expect(pts(attended(0), 'attended')).toBe(15);
    expect(pts(attended(45 * 60 * 0.5), 'watched')).toBe(15); // 50% -> 15
    expect(pts(attended(45 * 60 * 0.92), 'watched')).toBe(28); // 92% -> 27.6 -> 28
    expect(pts(attended(45 * 60 * 3), 'watched')).toBe(30); // capped
    expect(scoreLead(attended(45 * 60), 'en').score).toBe(45);
  });

  it('no show: no attendance points, a 0-point "did not attend" reason', () => {
    const s = scoreLead(lead(), 'en');
    expect(s.score).toBe(0);
    expect(s.reasons).toEqual([{ code: 'no_show', points: 0, text: 'did not attend' }]);
  });

  it('first CTA click +20, each further +5, max 30', () => {
    expect(pts(lead({ cta_clicks: ['demo'] }), 'cta')).toBe(20);
    expect(pts(lead({ cta_clicks: ['demo', 'demo'] }), 'cta')).toBe(25);
    expect(pts(lead({ cta_clicks: ['demo', 'demo', 'price'] }), 'cta')).toBe(30);
    expect(pts(lead({ cta_clicks: Array(9).fill('demo') }), 'cta')).toBe(30);
  });

  it('chat +3 each (max 9), questions +6 each (max 12), a message never counts twice', () => {
    expect(pts(lead({ chat_messages: ['hi'] }), 'chat')).toBe(3);
    expect(pts(lead({ chat_messages: ['a', 'b', 'c', 'd', 'e'] }), 'chat')).toBe(9);
    expect(pts(lead({ chat_messages: ['ok?'] }), 'questions')).toBe(6);
    expect(pts(lead({ chat_messages: ['ok?'] }), 'chat')).toBeUndefined();
    expect(pts(lead({ chat_messages: ['a?', 'b?', 'c?'] }), 'questions')).toBe(12);
    expect(scoreLead(lead({ chat_messages: ['hi', 'why so?'] }), 'en').score).toBe(9);
  });

  it('buying intent +10 once, whole word, case-insensitive', () => {
    expect(pts(lead({ chat_messages: ['Send me the PRICING', 'and a demo'] }), 'buying_intent')).toBe(10);
    expect(scoreLead(lead({ chat_messages: ['Send me the PRICING', 'and a demo'] }), 'en').signals.buying_intent).toBe('pricing');
    expect(pts(lead({ chat_messages: ['democracy is nice', 'priceless'] }), 'buying_intent')).toBeUndefined();
  });

  it('poll answer +3 (max 6), custom answer +1 (max 3)', () => {
    expect(pts(lead({ poll_answers: 1 }), 'polls')).toBe(3);
    expect(pts(lead({ poll_answers: 5 }), 'polls')).toBe(6);
    expect(pts(lead({ custom_answers_filled: 2 }), 'answers')).toBe(2);
    expect(pts(lead({ custom_answers_filled: 7 }), 'answers')).toBe(3);
  });

  it('referred someone +5 (once), came via a ref +2, unsubscribed -10, suppressed and utm 0', () => {
    expect(pts(lead({ referrals_made: 1 }), 'referred')).toBe(5);
    expect(pts(lead({ referrals_made: 4 }), 'referred')).toBe(5);
    expect(pts(lead({ came_via_ref: true }), 'via_ref')).toBe(2);
    expect(pts(lead({ unsubscribed: true }), 'unsubscribed')).toBe(-10);
    expect(pts(lead({ suppressed: true }), 'suppressed')).toBe(0);
    expect(pts(lead({ utm: { source: 'linkedin' } }), 'utm_source')).toBe(0);
  });

  it('score is clamped to 0..100', () => {
    expect(scoreLead(lead({ unsubscribed: true }), 'en').score).toBe(0);
    const max = attended(45 * 60, {
      cta_clicks: Array(5).fill('demo'), chat_messages: ['a', 'b', 'c', 'what does it cost?', 'how?', 'why?'],
      poll_answers: 3, custom_answers_filled: 3, referrals_made: 2, came_via_ref: true,
    });
    expect(scoreLead(max, 'en').score).toBe(100); // 15+30+30+12+9+10+6+3+5+2 = 122
  });
});

describe('question and intent detection (en + nl)', () => {
  it.each([
    'How does it work', 'what about teams', 'When is the replay', 'Where do I sign', 'why not', 'Who hosts', 'can I share',
    'Could you repeat', 'does it scale', 'do you integrate', 'Is it recorded', 'are the slides shared', 'will there be a replay',
    'Hoe werkt het', 'wat kost dat', 'Wanneer komt de opname', 'waar vind ik de slides', 'Waarom zo', 'wie host',
    'kan ik delen', 'Kun je herhalen', 'kunnen we starten', 'zijn de slides er', 'heeft het een API', 'werkt het met Teams',
    'anything else?', '  -- how come',
  ])('question: %s', (text) => expect(isQuestion(text)).toBe(true));

  it.each(['Great talk', 'Thanks!', 'However I like it', 'Cannot hear you', 'Wathever', 'island trip', 'dodo',
    // Exclamations that start like a question (code review L5).
    'Is great!', 'Do it', "Can't wait", 'Will do', 'Are great', 'What a great talk', 'How cool is this', 'Wat een goed verhaal',
    'Hoe leuk', 'Zijn super', 'Werkt prima', 'Kan niet wachten', 'Is ok'])(
    'not a question: %s', (text) => expect(isQuestion(text)).toBe(false));

  it.each([
    ['what is the price', 'price'], ['Pricing please', 'pricing'], ['total cost', 'cost'], ['I want to buy', 'buy'],
    ['purchase order', 'purchase'], ['book a demo', 'demo'], ['free trial?', 'trial'], ['send a quote', 'quote'],
    ['contract length', 'contract'], ['the offer', 'offer'], ['any discount', 'discount'], ['wat is de prijs', 'prijs'],
    ['de kosten', 'kosten'], ['ik wil kopen', 'kopen'], ['graag een offerte', 'offerte'], ['proefperiode mogelijk', 'proefperiode'],
    ['korting?', 'korting'], ['DEMO!', 'demo'],
  ])('intent: %s -> %s', (text, word) => expect(intentWord(text)).toBe(word));

  it.each(['prices', 'demos', 'costly', 'offering', 'kortingscode', 'trials', 'nothing here'])(
    'no intent: %s', (text) => expect(intentWord(text)).toBeNull());
});

describe('tiers and next steps', () => {
  it('hot at score >= 60', () => {
    const s = scoreLead(attended(45 * 60, { chat_messages: ['how?', 'price?'] }), 'en'); // 15+30+12+10 = 67
    expect(s).toMatchObject({ score: 67, tier: 'hot', next_step: 'call_now' });
  });
  it('hot when a CTA was clicked and watch_pct >= 50, even below 60', () => {
    const s = scoreLead(attended(45 * 60 * 0.5, { cta_clicks: ['demo'] }), 'en'); // 15+15+20 = 50
    expect(s).toMatchObject({ score: 50, tier: 'hot', next_step: 'call_now' });
    expect(scoreLead(attended(45 * 60 * 0.49, { cta_clicks: ['demo'] }), 'en').tier).toBe('warm'); // 49%
  });
  it('warm at 30..59, cold below 30, boundaries exact', () => {
    expect(scoreLead(attended(45 * 60 * 0.5), 'en')).toMatchObject({ score: 30, tier: 'warm', next_step: 'send_followup' });
    expect(scoreLead(attended(45 * 60 * 0.47), 'en')).toMatchObject({ score: 29, tier: 'cold', next_step: 'nurture' }); // 15+14
    expect(scoreLead(attended(45 * 60 * 1, { chat_messages: ['how?', 'what?'], poll_answers: 1 }), 'en'))
      .toMatchObject({ score: 60, tier: 'hot' }); // 15+30+12+3
  });
  it('a no show is always reengage_no_show, whatever the tier', () => {
    const s = scoreLead(lead({ cta_clicks: ['demo', 'demo'], chat_messages: [], referrals_made: 1 }), 'en'); // 25+5
    expect(s).toMatchObject({ score: 30, tier: 'warm', next_step: 'reengage_no_show' });
    expect(scoreLead(lead(), 'en').next_step).toBe('reengage_no_show');
  });
});

describe('reasons text', () => {
  const full = attended(41 * 60, {
    cta_clicks: ['book-demo', 'pricing', 'book-demo'], poll_answers: 1, custom_answers_filled: 1, referrals_made: 1, came_via_ref: true,
    chat_messages: ['Hello', `what does it cost for a team of ten people with the enterprise package and premium support please?`, 'ok?', 'cool'],
    utm: { source: 'linkedin' }, unsubscribed: true, suppressed: true,
  });
  it('en', () => {
    expect(scoreLead(full, 'en').reasons.map((r) => r.text)).toEqual([
      'attended live', 'watched 91% (41 of 45 min)', 'clicked CTA book-demo 2x, pricing 1x',
      "asked 2 questions, first: 'what does it cost for a team of ten people with the enterprise package and pr...'",
      'sent 2 chat messages', 'mentioned "cost"', 'answered 1 poll', 'filled in 1 registration question', 'referred 1 person',
      "came via another registrant's invite link", 'unsubscribed from emails for this webinar',
      'email address bounced or complained, no mail possible', 'came from utm_source=linkedin',
    ]);
  });
  it('nl', () => {
    expect(scoreLead(full, 'nl').reasons.map((r) => r.text)).toEqual([
      'was live aanwezig', 'keek 91% (41 van 45 min)', 'klikte op CTA book-demo 2x, pricing 1x',
      "stelde 2 vragen, eerste: 'what does it cost for a team of ten people with the enterprise package and pr...'",
      'stuurde 2 chatberichten', 'noemde "cost"', 'beantwoordde 1 poll', 'vulde 1 aanmeldvraag in', 'bracht 1 persoon aan',
      'kwam via de uitnodigingslink van een andere deelnemer', 'heeft zich afgemeld voor mails over dit webinar',
      'e-mailadres gebounced of klacht, geen mail mogelijk', 'kwam via utm_source=linkedin',
    ]);
    expect(scoreLead(lead(), 'nl').reasons[0]!.text).toBe('was er niet bij');
  });
  it('singular and plural forms; the excerpt is at most 80 chars; no em-dashes', () => {
    const s = scoreLead(lead({ chat_messages: ['why?', 'a'], poll_answers: 2, custom_answers_filled: 2, referrals_made: 3 }), 'en');
    expect(s.reasons.map((r) => r.text)).toEqual(expect.arrayContaining([
      "asked 1 question, first: 'why?'", 'sent 1 chat message', 'answered 2 polls', 'filled in 2 registration questions', 'referred 3 people',
    ]));
    const q = /first: '(.*)'$/.exec(scoreLead(full, 'en').reasons.find((r) => r.code === 'questions')!.text)![1]!;
    expect(q.length).toBe(80);
    for (const l of ['en', 'nl'] as const) for (const r of scoreLead(full, l).reasons) expect(r.text).not.toMatch(/[\u2013\u2014]/);
  });
  it('points in the reasons add up to the score (below the cap)', () => {
    const s = scoreLead(attended(20 * 60, { chat_messages: ['hi'], poll_answers: 1 }), 'en');
    expect(s.reasons.reduce((n, r) => n + r.points, 0)).toBe(s.score);
  });
});

describe('sort and output', () => {
  it('score desc, then cta clicks desc, then watch_s desc, then email asc', () => {
    const rows = [
      lead({ email: 'd@x.example', registration_id: 'd' }), // 0
      lead({ email: 'c@x.example', registration_id: 'c', cta_clicks: ['x'] }), // 20, 1 click
      lead({ email: 'b@x.example', registration_id: 'b', chat_messages: ['a?'], referrals_made: 1, poll_answers: 3 }), // 6+6+5 = 17
      attended(60, { email: 'a@x.example', registration_id: 'a', chat_messages: ['hi'], duration_min: 1000 }), // 15+0+3 = 18
      lead({ email: 'e@x.example', registration_id: 'e', chat_messages: ['hi'], poll_answers: 2, custom_answers_filled: 2, came_via_ref: true, referrals_made: 0 }), // 3+6+2+2 = 13
      lead({ email: 'a2@x.example', registration_id: 'a2' }), // 0, email asc before d
    ];
    expect(scoreCallList(rows, 'en').map((r) => [r.registration_id, r.score])).toEqual([
      ['c', 20], ['a', 18], ['b', 17], ['e', 13], ['a2', 0], ['d', 0],
    ]);
  });
  it('ties on score: more CTA clicks first, then longer watch', () => {
    const watch = [
      attended(600, { email: 'a@x.example', registration_id: 'short', duration_min: 10_000 }), // 15 + 0
      attended(1200, { email: 'b@x.example', registration_id: 'long', duration_min: 10_000 }), // 15 + 0
    ];
    expect(scoreCallList(watch, 'en').map((r) => [r.registration_id, r.score])).toEqual([['long', 15], ['short', 15]]);
    const cta = [
      lead({ email: 'a@x.example', registration_id: 'one', cta_clicks: ['x'], chat_messages: ['hi', 'yo'] }), // 20 + 6
      lead({ email: 'b@x.example', registration_id: 'two', cta_clicks: ['x', 'x'], custom_answers_filled: 1 }), // 25 + 1
    ];
    expect(scoreCallList(cta, 'en').map((r) => [r.registration_id, r.score])).toEqual([['two', 26], ['one', 26]]);
  });
  it('signals and followup status are passed through', () => {
    const s = scoreLead(attended(30 * 60, { cta_clicks: ['a', 'b', 'a'], utm: { source: 'nl' }, followup_status: 'approved' }), 'en');
    expect(s.signals).toMatchObject({ watch_pct: 67, cta_clicks: 3, cta_keys: ['a', 'b'], utm_source: 'nl' });
    expect(s.followup).toEqual({ status: 'approved' });
  });
});

describe('edge cases', () => {
  it('watch time beyond the planned duration (webinar ran over): 100%, 30 points, minutes capped at the duration in the reason', () => {
    const s = scoreLead(attended(60 * 60), 'en');
    expect(s.signals.watch_pct).toBe(100);
    expect(s.reasons.find((r) => r.code === 'watched')).toEqual({ code: 'watched', points: 30, text: 'watched 100% (45 of 45 min)' });
  });

  it('the hot rule uses the rounded watch_pct: 49.5% with a click is hot, 49.4% is not', () => {
    // 45 min = 2700 s; 1337 s = 49.52% -> 50; 1334 s = 49.41% -> 49.
    const hot = scoreLead(attended(1337, { cta_clicks: ['book-demo'] }), 'en');
    expect([hot.signals.watch_pct, hot.tier, hot.next_step]).toEqual([50, 'hot', 'call_now']);
    const warm = scoreLead(attended(1334, { cta_clicks: ['book-demo'] }), 'en');
    expect([warm.signals.watch_pct, warm.score, warm.tier, warm.next_step]).toEqual([49, 50, 'warm', 'send_followup']);
  });

  it('a no-show who clicked a CTA (link in a mail) is not hot by the click rule and stays reengage_no_show', () => {
    const s = scoreLead(lead({ cta_clicks: ['book-demo', 'book-demo'] }), 'en');
    expect([s.score, s.tier, s.next_step]).toEqual([25, 'cold', 'reengage_no_show']);
  });

  it('a webinar without a duration gives finite numbers and no watch points', () => {
    const s = scoreLead(attended(600, { duration_min: 0 }), 'en');
    expect(s.signals.watch_pct).toBe(0);
    expect(Number.isFinite(s.score)).toBe(true);
    expect(s.score).toBe(15);
  });

  it('an unsubscribed hot lead is still call_now: unsubscribing stops mail, not a sales call', () => {
    const s = scoreLead(attended(2700, { cta_clicks: ['a', 'a', 'a'], unsubscribed: true }), 'en');
    expect([s.score, s.tier, s.next_step]).toEqual([65, 'hot', 'call_now']);
    expect(s.reasons.find((r) => r.code === 'unsubscribed')!.points).toBe(-10);
  });

  it('the question excerpt collapses newlines and runs of spaces', () => {
    const s = scoreLead(attended(60, { chat_messages: ['  What   does\nit\n\ncost?  '] }), 'en');
    expect(s.reasons.find((r) => r.code === 'questions')!.text).toBe("asked 1 question, first: 'What does it cost?'");
  });

  it('buying intent is taken from the first message that has it, and a message with intent and "?" is a question too', () => {
    const s = scoreLead(attended(60, { chat_messages: ['hello', 'Is there a discount?', 'I want to buy'] }), 'en');
    expect(s.signals.buying_intent).toBe('discount');
    expect(s.signals.questions).toBe(1);
    expect(s.reasons.filter((r) => r.code === 'buying_intent')).toHaveLength(1);
  });

  it('an empty utm_source adds no context reason', () => {
    expect(scoreLead(lead({ utm: { source: '' } }), 'en').reasons.map((r) => r.code)).not.toContain('utm_source');
  });

  it('an empty call list scores to an empty list', () => {
    expect(scoreCallList([], 'nl')).toEqual([]);
  });
});
