import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';

// Runs public/assets/studio.js against a fake DOM and livekit-client: one screen share at a time, and what a
// presenter on an invite link is told when the connection is closed for good.
const SRC = readFileSync('public/assets/studio.js', 'utf8');
const COPY = { pres_taken: '{name} is sharing now', pres_sharing: '{name} shares', pres_revoked: 'REVOKED', studio_ended: 'ENDED', conn_lost: 'LOST' };
const RoomEvent = { TrackPublished: 'tp', TrackSubscribed: 'ts', Disconnected: 'dc', LocalTrackUnpublished: 'ltu', TrackUnsubscribed: 'tu' };
const DisconnectReason = { ROOM_DELETED: 5, PARTICIPANT_REMOVED: 4 };

/** An element that accepts anything studio.js does to it. */
const element = () => {
  const e = {
    textContent: '', value: '', hidden: false, disabled: false, className: '', title: '', dataset: {}, style: {}, options: [], listeners: {} as Record<string, () => unknown>,
    addEventListener(ev: string, f: () => unknown) { e.listeners[ev] = f; }, setAttribute() {}, appendChild() {},
    querySelector: () => null, closest: () => ({ insertAdjacentElement() {} }),
  };
  return e;
};

async function studio({ owner = false } = {}) {
  const els: Record<string, ReturnType<typeof element>> = {};
  const q = (sel: string) => (owner || sel !== '[data-act="end"]' ? (els[sel] ??= element()) : null);
  const handlers: Record<string, (...a: unknown[]) => void> = {};
  const unpublished: unknown[] = [];
  const screen = { kind: 'video', attach() {}, detach() {}, stop() {} };
  class Room {
    remoteParticipants = new Map();
    localParticipant = {
      publishTrack: async () => {},
      unpublishTrack: async (t: unknown) => { unpublished.push(t); handlers[RoomEvent.LocalTrackUnpublished]!({ source: 'screen_share', track: t }); },
    };
    on(ev: string, f: (...a: unknown[]) => void) { handlers[ev] = f; return this; }
    async connect() {}
    async startAudio() {}
    async disconnect() {}
  }
  const el = { dataset: { url: 'wss://lk', token: 't', id: 'w' }, querySelector: q };
  runInNewContext(SRC, {
    document: { getElementById: (id: string) => (id === 'studio' ? el : id === 'studio-copy' ? { textContent: JSON.stringify(COPY) } : null), querySelector: () => null, createElement: element, hidden: false },
    window: { LivekitClient: { Room, RoomEvent, Track: { Kind: { Video: 'video', Audio: 'audio' }, Source: { ScreenShare: 'screen_share' } }, TrackEvent: {}, createLocalTracks: async () => [], createLocalScreenTracks: async () => [screen], DisconnectReason }, addEventListener() {} },
    navigator: { mediaDevices: { getDisplayMedia() {}, enumerateDevices: async () => [] } },
    fetch: async () => ({ ok: false }), setInterval: () => 0,
  });
  const tick = () => new Promise((r) => setTimeout(r, 0));
  const click = async (act: string) => { els[`[data-act="${act}"]`]!.listeners.click!(); await tick(); };
  const published = (identity: string, source = 'screen_share') => handlers[RoomEvent.TrackPublished]!({ source }, { identity, name: 'Kim' });
  await click('live');
  return { els, handlers, unpublished, published, click };
}

describe('studio: one screen share at a time', () => {
  it('a share started after mine stops mine and says who took over', async () => {
    const s = await studio();
    s.published('host:kim'); // not sharing yet: nothing to stop
    await s.click('screen');
    s.published('viewer:x');
    s.published('host:kim', 'camera');
    expect(s.unpublished).toEqual([]);
    s.published('host:kim');
    expect(s.unpublished.length).toBe(1);
    s.handlers[RoomEvent.TrackSubscribed]!({ kind: 'video', source: 'screen_share', attach: element }, {}, { identity: 'host:kim', name: 'Kim' });
    expect(s.els['[data-share-note]']!.textContent).toBe('Kim is sharing now');
  });

  it('closed for good: a presenter link says revoked or ended, the owner keeps the usual message', async () => {
    for (const [owner, reason, text] of [[false, 4, 'REVOKED'], [false, 5, 'ENDED'], [true, 4, 'LOST']] as const) {
      const s = await studio({ owner });
      s.handlers[RoomEvent.Disconnected]!(reason);
      expect(s.els['.stage__st']!.textContent).toBe(text);
    }
  });
});

describe('studio: other presenters', () => {
  it('removes a presenter tile even when livekit already detached it', async () => {
    const s = await studio();
    let removed = 0;
    const track = { source: 'screen_share', attach: () => ({ title: '', remove: () => { removed++; } }), detach: () => [] };
    s.handlers[RoomEvent.TrackSubscribed]!(track, {}, { identity: 'host:kim', name: 'Kim' });
    s.handlers[RoomEvent.TrackUnsubscribed]!(track);
    expect(removed).toBe(1);
  });
});
