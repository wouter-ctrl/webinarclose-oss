import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';

// Runs public/assets/player.js against a fake DOM and a fake livekit-client, so its reactions to
// LiveKit events are checked without a browser. scripts/chaos-local.ts covers the same paths for real.
const SRC = readFileSync('public/assets/player.js', 'utf8');
const RoomEvent = { TrackSubscribed: 'ts', TrackUnsubscribed: 'tu', Reconnecting: 'rcing', Reconnected: 'rced', Disconnected: 'dc', ParticipantConnected: 'pc', ParticipantDisconnected: 'pd', ActiveSpeakersChanged: 'as', TrackMuted: 'tm', TrackUnmuted: 'tum' };
const DisconnectReason = { CLIENT_INITIATED: 1, DUPLICATE_IDENTITY: 2, ROOM_DELETED: 5 };

function load({ connect = Promise.resolve(), play = Promise.resolve() }: { connect?: Promise<void>; play?: Promise<void> } = {}) {
  const handlers: Record<string, (...a: unknown[]) => void> = {};
  const remote = new Map<string, { identity: string }>();
  const timers: number[] = [];
  const pending = new Map<number, () => void>(); // the speaker hold timer: tests fire it by hand
  let timerId = 0;
  /** An element livekit makes for a track (a row camera or a presenter's audio). */
  const made = () => { const e = { name: `el${++timerId}`, muted: true, removed: false, play: () => Promise.resolve(), remove() { e.removed = true; } }; return e; };
  type Made = ReturnType<typeof made>;
  const audios: Made[] = [], tiles: Made[] = [];
  const row = { hidden: true, appendChild: (e: Made) => { tiles.push(e); } };
  let reloads = 0, clicks: (() => void) | undefined;
  const st = { textContent: 'Connecting...', hidden: false };
  const btn = { textContent: 'Tap to unmute', hidden: true, addEventListener: (_: string, f: () => void) => { clicks = f; } };
  const video = { name: 'main', muted: true, play: () => play };
  const pip = { name: 'pip', hidden: false, style: { display: '' } }; // small host camera during a screen share
  const el = {
    dataset: { url: 'wss://lk', token: 't', novideo: 'NOVIDEO', error: 'ERROR', reconnecting: 'RECONNECTING', away: 'AWAY', elsewhere: 'ELSEWHERE', here: 'HERE' },
    querySelector: (q: string) => ({ 'video:not(.pip)': video, 'video.pip': pip, '.unmute': btn, '.st': st } as Record<string, unknown>)[q],
    appendChild: (e: Made) => { audios.push(e); },
  };
  class Room {
    remoteParticipants = remote;
    on(ev: string, f: (...a: unknown[]) => void) { handlers[ev] = f; return this; }
    connect() { return connect; }
    startAudio() { return Promise.resolve(); }
  }
  runInNewContext(SRC, {
    document: { getElementById: (id: string) => ({ player: el, 'player-row': row } as Record<string, unknown>)[id] ?? null }, // no chat panel here
    window: { LivekitClient: { Room, RoomEvent, Track: { Kind: { Video: 'video', Audio: 'audio' }, Source: { Camera: 'camera', ScreenShare: 'screen_share' } }, DisconnectReason } },
    location: { reload: () => { reloads++; } },
    setTimeout: (f: () => void, ms: number) => {
      if (ms === 1500) { pending.set(++timerId, f); return timerId; }
      timers.push(ms); f();
    },
    clearTimeout: (id: number) => { pending.delete(id); },
  });
  /** A fake remote track; `on` is the element it is attached to (by name). */
  const track = (kind: string, source = 'camera') => {
    const t = {
      kind, source, on: '' as string,
      attach(e?: { name: string }) { const to = e ?? made(); t.on = to.name; return to; },
      detach(e?: { name: string }) { if (!e || e.name === t.on) t.on = ''; return []; },
    };
    return t;
  };
  /** A presenter's camera (or screen), subscribed. */
  const publish = (identity: string, kind = 'video', source = 'camera', isMuted = false) => {
    const t = track(kind, source);
    handlers[RoomEvent.TrackSubscribed]!(t, { isMuted }, { identity });
    return t;
  };
  const speak = (...ids: string[]) => handlers[RoomEvent.ActiveSpeakersChanged]!(ids.map((identity) => ({ identity })));
  const holdEnds = () => { const fs = [...pending.values()]; pending.clear(); fs.forEach((f) => f()); };
  return { handlers, remote, st, btn, pip, row, audios, tiles, publish, speak, holdEnds, holding: () => pending.size, timers, reloads: () => reloads, click: () => clicks!(), track };
}
const tick = () => new Promise((r) => setTimeout(r, 0));

describe('viewer player (public/assets/player.js)', () => {
  it('shows a reconnecting notice during a network blip and clears it when back', async () => {
    const p = load();
    await tick();
    p.handlers[RoomEvent.TrackSubscribed]!(p.track('video'));
    p.handlers[RoomEvent.Reconnecting]!();
    expect(p.st).toMatchObject({ textContent: 'RECONNECTING', hidden: false });
    p.handlers[RoomEvent.Reconnected]!();
    expect(p.st.hidden).toBe(true);
    expect(p.reloads()).toBe(0);
  });

  it('same link in another tab: no reload (that ping-pongs between the tabs), offers "watch here"', async () => {
    const p = load();
    await tick();
    p.handlers[RoomEvent.Disconnected]!(DisconnectReason.DUPLICATE_IDENTITY);
    expect(p.reloads()).toBe(0);
    expect(p.st.textContent).toBe('ELSEWHERE');
    expect(p.btn).toMatchObject({ textContent: 'HERE', hidden: false });
    p.click();
    expect(p.reloads()).toBe(1);
  });

  it('room ended or lost: reloads so the server shows the next state', async () => {
    const p = load();
    await tick();
    p.handlers[RoomEvent.Disconnected]!(DisconnectReason.ROOM_DELETED);
    expect(p.reloads()).toBe(1);
  });

  it('LiveKit unreachable at connect: shows the error and retries instead of stopping', async () => {
    const p = load({ connect: Promise.reject(new Error('could not establish signal connection')) });
    await tick();
    expect(p.st.textContent).toBe('ERROR');
    expect(p.timers).toEqual([10000]);
    expect(p.reloads()).toBe(1);
  });

  it('host screen share: the screen fills the main video, the camera moves to the picture-in-picture', async () => {
    const p = load();
    await tick();
    const cam = p.track('video', 'camera'), screen = p.track('video', 'screen_share');
    p.handlers[RoomEvent.TrackSubscribed]!(cam);
    expect([cam.on, p.pip.hidden]).toEqual(['main', true]);
    p.handlers[RoomEvent.TrackSubscribed]!(screen);
    expect([screen.on, cam.on, p.pip.hidden]).toEqual(['main', 'pip', false]);
  });

  it('screen share stops: the camera goes back to the main video and the picture-in-picture hides', async () => {
    const p = load();
    await tick();
    const cam = p.track('video', 'camera'), screen = p.track('video', 'screen_share');
    p.handlers[RoomEvent.TrackSubscribed]!(cam);
    p.handlers[RoomEvent.TrackSubscribed]!(screen);
    p.handlers[RoomEvent.TrackUnsubscribed]!(screen);
    expect([cam.on, p.pip.hidden]).toEqual(['main', true]);
    expect(p.st.hidden).toBe(true);
  });

  it('muted autoplay refused (iOS Low Power Mode): shows the tap button even for video only', async () => {
    const refused = Promise.reject(new Error('NotAllowedError'));
    refused.catch(() => {});
    const p = load({ play: refused });
    await tick();
    p.handlers[RoomEvent.TrackSubscribed]!(p.track('video'));
    await tick();
    expect(p.btn.hidden).toBe(false);
  });

  it('host leaves: "right back" (not a bare black player); host back: the notice goes', async () => {
    const p = load();
    await tick();
    p.handlers[RoomEvent.TrackSubscribed]!(p.track('video'));
    p.remote.set('h2', { identity: 'host:2' });
    p.handlers[RoomEvent.ParticipantDisconnected]!({ identity: 'host:1' });
    expect(p.st.hidden).toBe(true); // a co-host is still in
    p.remote.delete('h2');
    p.handlers[RoomEvent.ParticipantDisconnected]!({ identity: 'host:2' });
    expect(p.st).toMatchObject({ textContent: 'AWAY', hidden: false });
    p.handlers[RoomEvent.ParticipantDisconnected]!({ identity: 'viewer:x' });
    expect(p.st.textContent).toBe('AWAY');
    p.handlers[RoomEvent.ParticipantConnected]!({ identity: 'host:3' });
    expect(p.st.hidden).toBe(true);
    expect(p.reloads()).toBe(0);
  });
});

describe('viewer player with 2 or 3 presenters', () => {
  it('no share: one camera big, the others in the row; a new speaker takes over only after holding', async () => {
    const p = load();
    await tick();
    const a = p.publish('host:a');
    expect([a.on, p.row.hidden]).toEqual(['main', true]); // one presenter: as before
    const b = p.publish('host:b'), c = p.publish('host:c');
    expect([a.on, p.row.hidden, p.tiles.length]).toEqual(['main', false, 2]);
    p.speak('host:b');
    expect([b.on === 'main', p.holding()]).toEqual([false, 1]);
    p.speak(); // a short cough: back to silence before the hold ran out
    expect(p.holding()).toBe(0);
    p.speak('host:b');
    p.holdEnds();
    expect([b.on, a.on === 'main', c.on === 'main']).toEqual(['main', false, false]);
    p.speak(); // silence keeps the current speaker
    p.holdEnds();
    expect(b.on).toBe('main');
    p.handlers[RoomEvent.TrackUnsubscribed]!(b);
    expect(a.on).toBe('main');
  });

  it('share: screen big, the active speaker in the pip (else the sharer), the newest share wins', async () => {
    const p = load();
    await tick();
    const a = p.publish('host:a'), b = p.publish('host:b');
    const first = p.publish('host:b', 'video', 'screen_share');
    expect([first.on, b.on, a.on, p.pip.hidden, p.row.hidden]).toEqual(['main', 'pip', '', false, true]);
    p.speak('host:a');
    p.holdEnds();
    expect([first.on, a.on, b.on]).toEqual(['main', 'pip', '']);
    const second = p.publish('host:a', 'video', 'screen_share');
    expect([second.on, first.on]).toEqual(['main', '']);
    p.handlers[RoomEvent.TrackUnsubscribed]!(second);
    expect(first.on).toBe('main');
  });

  it('camera off: no black tile; the big picture goes to the next presenter with video, audio stays', async () => {
    const p = load();
    await tick();
    const a = p.publish('host:a'), b = p.publish('host:b', 'video', 'camera', true); // b joins with the camera off
    expect([a.on, b.on, p.row.hidden]).toEqual(['main', '', true]);
    p.handlers[RoomEvent.TrackUnmuted]!({ track: b });
    expect([p.row.hidden, p.tiles.length]).toEqual([false, 1]);
    p.publish('host:a', 'audio', 'mic');
    p.handlers[RoomEvent.TrackMuted]!({ track: a }); // the big one turns the camera off
    expect([a.on, b.on, p.row.hidden, p.audios.map((x) => x.removed)]).toEqual(['', 'main', true, [false]]);
    p.speak('host:a'); // talking without a camera: nothing to switch to
    expect([p.holding(), b.on]).toEqual([0, 'main']);
    p.handlers[RoomEvent.TrackUnmuted]!({ track: a });
    expect([a.on, b.on === 'main', p.row.hidden]).toEqual(['main', false, false]);
  });

  it('every presenter has their own audio element; one tap unmutes all, also a late one', async () => {
    const p = load();
    await tick();
    p.publish('host:a', 'audio', 'mic');
    const b = p.publish('host:b', 'audio', 'mic');
    expect([p.audios.map((x) => x.muted), p.btn.hidden]).toEqual([[true, true], false]);
    p.click();
    p.publish('host:c', 'audio', 'mic');
    expect([p.audios.map((x) => x.muted), p.btn.hidden]).toEqual([[false, false, false], true]);
    p.handlers[RoomEvent.TrackUnsubscribed]!(b);
    expect(p.audios.map((x) => x.removed)).toEqual([false, true, false]);
  });
});

// ---------- offer banner, poll card, live state (server-sent only) ----------

class PEl {
  tag: string; children: PEl[] = []; hidden = false; href = ''; type = ''; name = ''; value = ''; checked = false; className = '';
  style: Record<string, string> = {}; dataset: Record<string, string> = {}; named: Record<string, PEl> = {}; listeners: Record<string, (e: unknown) => void> = {};
  private text = '';
  constructor(tag = 'div') { this.tag = tag; }
  get textContent() { return this.text; }
  set textContent(v: string) { this.text = v; if (v === '') this.children = []; }
  append(...c: PEl[]) { this.children.push(...c); }
  querySelector(q: string) { return this.named[q] ?? null; }
  querySelectorAll(tag: string): PEl[] { return this.children.flatMap((c) => [...(c.tag === tag ? [c] : []), ...c.querySelectorAll(tag)]); }
  addEventListener(ev: string, f: (e: unknown) => void) { this.listeners[ev] = f; }
}
const W = '6f1c2a9e-3b4d-4e5f-8a7b-9c0d1e2f3a4b', P = '0b5c9d3e-1f2a-4b3c-8d4e-5f6a7b8c9d0e', R = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';

function loadLive(state: unknown = { status: 'live', r: R, offer: null, poll: null, pinned: null, chat: [] }) {
  const handlers: Record<string, (...a: unknown[]) => void> = {};
  const calls: { url: string; init: { method: string; headers: Record<string, string>; body?: string } }[] = [];
  const el = {
    dataset: { url: 'wss://lk', token: 'viewer.jwt', novideo: 'NOVIDEO', error: 'ERROR', reconnecting: 'R', away: 'A', elsewhere: 'E', here: 'H' },
    querySelector: (q: string) => ({ 'video:not(.pip)': { muted: true, play: () => Promise.resolve() }, 'video.pip': { hidden: true, style: {} }, '.unmute': { hidden: true, addEventListener() {} }, '.st': { textContent: '', hidden: false } } as Record<string, unknown>)[q],
  };
  const offer = new PEl(), head = new PEl('p'), go = new PEl('a');
  offer.hidden = true;
  offer.named = { '.offer-h': head, '.offer-go': go };
  const poll = new PEl(), q = new PEl(), hint = new PEl(), form = new PEl('form'), opts = new PEl(), note = new PEl(), res = new PEl('ol');
  poll.hidden = true;
  res.hidden = true;
  poll.dataset = { thanks: 'THANKS', results: 'Results', votes: '{n} votes', multi: 'MULTI' };
  poll.named = { '.poll-q': q, '.poll-hint': hint, '.poll-form': form, '.poll-opts': opts, '.poll-note': note, '.poll-res': res };
  class Room {
    remoteParticipants = new Map();
    on(ev: string, f: (...a: unknown[]) => void) { handlers[ev] = f; return this; }
    connect() { return Promise.resolve(); }
    startAudio() { return Promise.resolve(); }
  }
  const fetch = async (url: string, init: never) => {
    calls.push({ url, init });
    return url === '/live/state' ? { ok: true, status: 200, json: async () => state } : { ok: true, status: 201, json: async () => ({}) };
  };
  runInNewContext(SRC, {
    document: { getElementById: (id: string) => ({ player: el, offer, poll } as Record<string, unknown>)[id] ?? null, createElement: (t: string) => new PEl(t) },
    window: { LivekitClient: { Room, RoomEvent: { ...RoomEvent, DataReceived: 'data' }, Track: { Kind: { Video: 'video', Audio: 'audio' }, Source: {} }, DisconnectReason } },
    location: { reload() {} }, setTimeout, fetch, TextDecoder,
  });
  const data = (topic: string, payload: unknown, participant?: unknown) => handlers.data!(new TextEncoder().encode(JSON.stringify(payload)), participant, 0, topic);
  return { calls, offer, head, go, poll, q, hint, form, opts, note, res, data };
}
const settle = () => new Promise((r) => setTimeout(r, 10));

describe('viewer player: offer, poll and live state', () => {
  it('after connecting it loads GET /live/state with the LiveKit token and shows the offer with the funnel link', async () => {
    const p = loadLive({ status: 'live', r: R, offer: { key: 'book-demo', label: 'Book a demo', headline: null, href: `/c/${W}/book-demo` }, poll: null, pinned: null, chat: [] });
    await settle();
    expect(p.calls[0]).toMatchObject({ url: '/live/state', init: { method: 'GET', headers: { Authorization: 'Bearer viewer.jwt' } } });
    expect([p.offer.hidden, p.head.textContent, p.go.textContent, p.go.href]).toEqual([false, 'Book a demo', 'Book a demo', `/c/${W}/book-demo?r=${R}`]);
  });

  it('offer show/hide only from the server; a link outside /c is refused', async () => {
    const p = loadLive();
    await settle();
    const show = { t: 'show', key: 'trial', label: 'Start trial', headline: 'Only today', href: `/c/${W}/trial` };
    p.data('offer', show, { identity: 'viewer:evil' });
    expect(p.offer.hidden).toBe(true);
    p.data('offer', { ...show, href: 'https://evil.example/phish' });
    expect(p.offer.hidden).toBe(true);
    p.data('offer', show);
    expect([p.offer.hidden, p.head.textContent, p.go.href]).toEqual([false, 'Only today', `/c/${W}/trial?r=${R}`]);
    p.data('offer', { t: 'hide' });
    expect(p.offer.hidden).toBe(true);
  });

  it('poll: options as radios, a vote POSTs the choice, then thanks; end shows bars sized via CSSOM', async () => {
    const p = loadLive();
    await settle();
    p.data('poll', { t: 'start', id: P, question: 'Team size?', options: ['1-10', '11-50', '51+'], multi: false }, { identity: 'viewer:evil' });
    expect(p.poll.hidden).toBe(true);
    p.data('poll', { t: 'start', id: P, question: 'Team size?', options: ['1-10', '11-50', '51+'], multi: false });
    expect([p.poll.hidden, p.q.textContent, p.hint.textContent]).toEqual([false, 'Team size?', '']);
    const inputs = p.opts.querySelectorAll('input');
    expect(inputs.map((i) => [i.type, i.value])).toEqual([['radio', '0'], ['radio', '1'], ['radio', '2']]);
    inputs[1]!.checked = true;
    p.form.listeners.submit!({ preventDefault() {} });
    await settle();
    expect(p.calls.at(-1)).toMatchObject({ url: `/live/polls/${P}/answer`, init: { method: 'POST', body: '{"choices":[1]}' } });
    expect([p.form.hidden, p.note.textContent]).toEqual([true, 'THANKS']);
    p.data('poll', { t: 'end', id: P, results: { counts: [1, 2, 0], pct: [33, 67, 0], total: 3 } });
    expect(p.res.hidden).toBe(false);
    expect(p.res.children.map((li) => li.textContent)).toEqual(['1-10: 33%', '11-50: 67%', '51+: 0%']);
    expect(p.res.children[1]!.children[0]!.children[0]!.style.width).toBe('67%');
    expect(p.note.textContent).toBe('Results: 3 votes');
  });

  it('a poll already answered (from /live/state) shows thanks without the form; multi uses checkboxes', async () => {
    const p = loadLive({ status: 'live', r: R, offer: null, pinned: null, chat: [], poll: { id: P, question: 'Pick', options: ['a', 'b'], multi: true, answered: [0] } });
    await settle();
    expect([p.poll.hidden, p.form.hidden, p.note.textContent, p.hint.textContent]).toEqual([false, true, 'THANKS', 'MULTI']);
    expect(p.opts.querySelectorAll('input').map((i) => i.type)).toEqual(['checkbox', 'checkbox']);
  });
});
