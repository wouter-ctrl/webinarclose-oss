import { describe, expect, it } from 'vitest';
import { renderJoin, renderRegistrationPage, renderReplay, replayOpen, replayUntil, type JoinState, type Page, type WebinarRow } from '../src/page.js';

// Pure render checks for the hosted page polish (PLAN S8): one primary button on a bare page,
// no "Live webinar" eyebrow once ended, the webinar title on every join screen, brand font stack.
const webinar = (page: Page = {}, status: WebinarRow['status'] = 'scheduled'): WebinarRow => ({
  id: '00000000-0000-4000-8000-000000000001', tenant_id: '00000000-0000-4000-8000-000000000002',
  title: 'Close more deals', slug: 'close-more-deals', starts_at: new Date('2026-12-03T15:00:00Z'), duration_min: 60,
  status, max_viewers: 100, page,
});
const links = { page: '/w/close-more-deals', join: 'https://wc.example/w/close-more-deals/join?r=x', ics: '/i.ics', gcal: 'https://calendar.google.com/x' };
const absolute = (p: string) => `https://wc.example${p}`;
const reg = (w: WebinarRow) => renderRegistrationPage(w, links, absolute);
const join = (w: WebinarRow, state: JoinState) => renderJoin(w, state, links, { absolute, livekitScript: '' });
const bodyOf = (h: string) => h.slice(h.indexOf('<body>'));
const count = (h: string, s: string) => h.split(s).length - 1;

const rich: Page = {
  description: 'One hour on closing.', learn: ['Open strong'], agenda: ['Intro'], faq: [{ q: 'Recording?', a: 'Not yet.' }],
};

describe('registration page', () => {
  it('bare page has exactly one button and no .main', () => {
    const h = bodyOf(reg(webinar()));
    expect(count(h, 'class="btn')).toBe(1);
    expect(h).toContain('<button class="btn" type="submit">Save my seat</button>');
    expect(h).not.toContain('class="main"');
    expect(h).toContain('class="wrap grid bare"');
  });

  it('bare nl page has one button too', () => {
    const h = bodyOf(reg(webinar({ language: 'nl' })));
    expect(count(h, 'class="btn')).toBe(1);
    expect(h).not.toContain('Reserveer je plek</a>');
  });

  it('rich page keeps the back-to-form button, marked again (hidden on desktop)', () => {
    const page = reg(webinar(rich));
    const h = bodyOf(page);
    expect(h).toContain('class="main"');
    expect(h).toContain('<a class="btn again" href="#register">Save your seat</a>');
    expect(h).not.toContain('grid bare');
    expect(page).toMatch(/@media \(min-width:900px\)\{[^@]*\.again\{display:none\}/);
  });

  it('scheduled page shows the Live webinar eyebrow', () => {
    expect(bodyOf(reg(webinar()))).toContain('Live webinar</p>');
  });

  it('ended page drops the Live webinar eyebrow (en + nl)', () => {
    const en = bodyOf(reg(webinar(rich, 'ended')));
    expect(en).not.toMatch(/live webinar/i);
    expect(en).toContain('<p class="eyebrow ended"><span class="dot" aria-hidden="true"></span>Webinar ended</p>');
    expect(en).not.toContain('btn again');
    const nl = bodyOf(reg(webinar({ ...rich, language: 'nl' }, 'ended')));
    expect(nl).not.toMatch(/live webinar/i);
    expect(nl).toContain('Webinar afgelopen</p>');
  });

  it('ended card body does not repeat "ended" (en + nl)', () => {
    const en = bodyOf(reg(webinar(rich, 'ended')));
    expect(en).toContain('<h2>This webinar has ended</h2><p class="muted">Registration is closed.</p>');
    const nl = bodyOf(reg(webinar({ ...rich, language: 'nl' }, 'ended')));
    expect(nl).toContain('<h2>Dit webinar is afgelopen</h2><p class="muted">Aanmelden is gesloten.</p>');
  });

  it('live page keeps the Live now eyebrow', () => {
    expect(bodyOf(reg(webinar({}, 'live')))).toContain('<p class="eyebrow live"><span class="dot" aria-hidden="true"></span>Live now</p>');
  });

  it('keeps the tenant brand colour', () => {
    expect(reg(webinar({ brand_color: '#0f766e' }))).toContain('--brand:#0f766e');
  });
});

describe('join screens name the webinar', () => {
  const titled = '<p class="sub"><strong>Close more deals</strong></p>';
  it('fresh waiting room shows the title outside <title>', () => {
    const h = bodyOf(join(webinar(), { kind: 'waiting', fresh: true, startsSoon: false }));
    expect(h).toContain("You&#39;re registered");
    expect(h).toContain(titled);
  });
  it('fresh waiting room in nl, with a page title override', () => {
    const h = bodyOf(join(webinar({ language: 'nl', title: 'Meer deals sluiten' }), { kind: 'waiting', fresh: true, startsSoon: true }));
    expect(h).toContain('Je bent aangemeld');
    expect(h).toContain('<strong>Meer deals sluiten</strong>');
  });
  it('full and ended screens show the title', () => {
    expect(bodyOf(join(webinar(), { kind: 'full' }))).toContain(titled);
    expect(bodyOf(join(webinar({}, 'ended'), { kind: 'ended' }))).toContain(titled);
  });
  it('escapes the title', () => {
    const h = bodyOf(join(webinar({ title: '<b>x</b>' }), { kind: 'full' }));
    expect(h).toContain('<strong>&lt;b&gt;x&lt;/b&gt;</strong>');
  });
});

describe('fonts', () => {
  it('uses the Onest text and Outfit heading stack, no web font requests', () => {
    const h = reg(webinar());
    expect(h).toContain('body{margin:0;font:16px/1.55 Onest,ui-sans-serif,system-ui,');
    expect(h).toContain('h1,h2{font-family:Outfit,Onest,ui-sans-serif,');
    expect(h).not.toMatch(/fonts\.googleapis|fonts\.gstatic|@font-face|\.woff2/);
  });
  it('no em-dashes in rendered pages', () => {
    for (const h of [reg(webinar(rich)), reg(webinar({ ...rich, language: 'nl' }, 'ended')), join(webinar(), { kind: 'waiting', fresh: true, startsSoon: false })]) {
      expect(h).not.toContain('\u2014');
    }
  });
});

describe('replay expired page and dates (design fixes 3, 4, 7)', () => {
  const expired = (page: Page) => bodyOf(renderReplay(webinar(page, 'ended'), { kind: 'expired', until: new Date('2026-11-27T12:00:00Z') }, links, { scripts: [] }));

  it('no button back to the webinar page (a loop) without website_url; the host site button with one', () => {
    const h = expired({});
    expect(h).toContain('This replay is no longer available');
    expect(count(h, 'class="btn')).toBe(0);
    expect(h).not.toContain(`href="${links.page}"`);
    const site = expired({ website_url: 'https://acme.example' });
    expect(count(site, 'class="btn')).toBe(1);
    expect(site).toContain('href="https://acme.example"');
  });

  it('names the organiser (header and line) and escapes it; the badge text has at least 4.5:1 contrast', () => {
    const full = renderReplay(webinar({}, 'ended'), { kind: 'expired', until: new Date('2026-11-27T12:00:00Z') }, links, { scripts: [], host: 'Acme & $& Co' });
    expect(full).toContain('<span class="name">Acme &amp; $&amp; Co</span>');
    expect(full).toContain('<p>Organised by Acme &amp; $&amp; Co</p>');
    const nl = renderReplay(webinar({ language: 'nl' }, 'ended'), { kind: 'expired', until: new Date('2026-11-27T12:00:00Z') }, links, { scripts: [], host: 'Acme' });
    expect(nl).toContain('<p>Georganiseerd door Acme</p>');
    expect(expired({})).not.toContain('Organised by');
    // WCAG relative luminance of the footer colour on the white page.
    const hex = /footer a\{color:#([0-9a-f]{6})/.exec(full)![1]!;
    const lum = (h: string) => [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4))
      .reduce((a, c, i) => a + c * [0.2126, 0.7152, 0.0722][i]!, 0);
    expect(1.05 / (lum(hex) + 0.05)).toBeGreaterThanOrEqual(4.5);
  });

  it('the date never breaks: a <time> element, nowrap in the CSS; h1 balanced, muted text pretty', () => {
    expect(expired({ language: 'nl' })).toContain('De opname was beschikbaar tot <time class="day" datetime="2026-11-27">27 november 2026</time>.');
    const full = renderReplay(webinar({}, 'ended'), { kind: 'expired', until: new Date('2026-11-27T12:00:00Z') }, links, { scripts: [] });
    expect(full).toContain('.day{white-space:nowrap}');
    expect(full).toMatch(/h1\{[^}]*text-wrap:balance/);
    expect(full).toMatch(/\.muted\{[^}]*text-wrap:pretty/);
    // The datetime is the day in the page time zone.
    expect(expired({ timezone: 'Pacific/Auckland' })).toContain('<time class="day" datetime="2026-11-28">28 November 2026</time>');
  });

  it('nowrap is scoped to fillDay dates: no global time rule, the .when start time can wrap', () => {
    const full = renderReplay(webinar({}, 'ended'), { kind: 'expired', until: new Date('2026-11-27T12:00:00Z') }, links, { scripts: [] });
    const css = full.slice(full.indexOf('<style'), full.indexOf('</style>'));
    expect(css).not.toMatch(/(^|[}\s,>])time\s*\{[^}]*white-space:\s*nowrap/);
    expect(css).not.toMatch(/\.when[^{]*\{[^}]*white-space:\s*nowrap/);
    expect(css).toContain('.day{white-space:nowrap}');
    expect(full).toContain('<time class="day" datetime="2026-11-27">27 November 2026</time>');
    const r = reg(webinar());
    expect(r).toMatch(/<p class="when"><time datetime="[^"]+" data-local="en">/);
    expect(r).not.toMatch(/<p class="when"><time class="day"/);
  });

  it('unavailable: no button back to the webinar page without website_url; the host site button with one', () => {
    const unavailable = (page: Page) => bodyOf(renderReplay(webinar(page, 'ended'), { kind: 'unavailable' }, links, { scripts: [] }));
    const h = unavailable({});
    expect(h).toContain('<strong>Close more deals</strong>');
    expect(count(h, 'class="btn')).toBe(0);
    expect(h).not.toContain(`href="${links.page}"`);
    const site = unavailable({ website_url: 'https://acme.example' });
    expect(count(site, 'class="btn')).toBe(1);
    expect(site).toContain('href="https://acme.example"');
  });

  it('replayOpen is closed once the recording is gone; replayUntil is the earlier date', () => {
    const w = webinar({ replay: { enabled: true } }, 'ended');
    const now = new Date('2026-12-01T00:00:00Z');
    expect(replayOpen(w, now)).toBe(true);
    expect(replayOpen({ ...w, replay_gone: true }, now)).toBe(false);
    const a = new Date('2026-12-10T00:00:00Z'), b = new Date('2026-12-20T00:00:00Z');
    expect(replayUntil(b, a)).toBe(a);
    expect(replayUntil(a, b)).toBe(a);
    expect(replayUntil(undefined, a)).toBe(a);
    expect(replayUntil(b, null)).toBe(b);
    expect(replayUntil(undefined, null)).toBeUndefined();
  });
});
