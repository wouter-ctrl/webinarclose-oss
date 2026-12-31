// Viewer player: subscribe-only LiveKit connection. Starts muted (autoplay rules), tap to unmute.
// Offer banner, poll card and pinned message come from the server only (LiveKit data without a participant, and
// GET /live/state after connecting). Text goes in with textContent; poll bars are sized through CSSOM (CSP-safe).
(() => {
  const el = document.getElementById('player');
  if (!el || !window.LivekitClient) return;
  const { Room, RoomEvent, Track, DisconnectReason } = window.LivekitClient;
  const video = el.querySelector('video:not(.pip)'), pip = el.querySelector('video.pip'), btn = el.querySelector('.unmute'), st = el.querySelector('.st');
  const d = el.dataset;
  const say = (msg) => { st.textContent = msg; st.hidden = !msg; };
  const reload = (ms) => setTimeout(() => location.reload(), ms);
  const room = new Room({ adaptiveStream: true });
  let hasVideo = false, elsewhere = false;
  // Up to 3 presenters. Screen share: the newest one in the main video, the active speaker's camera in the pip.
  // No share: the active speaker's camera in the main video, the other cameras in the row below the player.
  const rowEl = document.getElementById('player-row');
  const HOLD_MS = 1500; // a new speaker takes the big picture only after talking this long; silence changes nothing
  const cams = new Map(); // track -> presenter identity, oldest first
  const screens = new Map(); // same, the last one is shown
  const shown = new Map(); // camera or screen track -> { slot, e }
  const off = new Set(); // muted cameras (camera turned off): no tile, their audio keeps playing
  const audios = new Map(); // audio track -> its own <audio>: one element plays only one audio track
  let speaker = '', next = '', hold = 0, sound = false;
  const showPip = (on) => { if (!pip) return; pip.hidden = !on; pip.style.display = on ? '' : 'none'; };
  const unshow = (track) => {
    const s = shown.get(track);
    if (!s) return;
    track.detach(s.e);
    if (s.slot === 'row') s.e.remove();
    shown.delete(track);
  };
  const camOf = (id) => [...cams].find(([t, who]) => who === id && !off.has(t))?.[0];
  const layout = () => {
    const [screen, sharer] = [...screens].at(-1) || [];
    const share = screen && pip;
    const on = [...cams.keys()].filter((t) => !off.has(t));
    const first = on[0];
    const big = camOf(speaker) || (share && camOf(sharer)) || first;
    const want = new Map();
    if (screen) want.set(screen, video);
    if (big) want.set(big, share ? pip : video);
    if (!screen && rowEl) on.forEach((t) => { if (t !== big) want.set(t, 'row'); });
    // Detach everything that moves first: an element holds one video track at a time.
    [...shown].forEach(([t, s]) => { if (want.get(t) !== s.slot) unshow(t); });
    want.forEach((slot, t) => {
      if (shown.has(t)) return;
      let e = slot;
      if (slot === 'row') { e = t.attach(); rowEl.appendChild(e); } else t.attach(e);
      shown.set(t, { slot, e });
    });
    if (rowEl) rowEl.hidden = ![...want.values()].includes('row');
    showPip(!!(share && big));
    hasVideo = !!(cams.size || screens.size);
    if (hasVideo) { say(''); play(); }
  };
  showPip(false);
  // Muted autoplay can still be refused (iOS Low Power Mode): then the same button starts playback on tap.
  const play = () => video.play().catch(() => { btn.hidden = false; });
  const hear = (a) => { a.muted = !sound; a.play().catch(() => { btn.hidden = false; }); };
  room.on(RoomEvent.TrackSubscribed, (track, publication, participant) => {
    if (track.kind === Track.Kind.Video) {
      if (publication?.isMuted && track.source !== Track.Source.ScreenShare) off.add(track); // published with the camera off
      (track.source === Track.Source.ScreenShare ? screens : cams).set(track, participant?.identity || '');
      return layout();
    }
    if (track.kind !== Track.Kind.Audio) return;
    const a = track.attach();
    el.appendChild(a);
    audios.set(track, a);
    hear(a);
    if (!sound) btn.hidden = false;
  });
  room.on(RoomEvent.TrackUnsubscribed, (track) => {
    if (track.kind !== Track.Kind.Video) {
      track.detach();
      audios.get(track)?.remove();
      audios.delete(track);
      return;
    }
    unshow(track);
    track.detach();
    cams.delete(track);
    screens.delete(track);
    off.delete(track);
    layout();
    if (!hasVideo) say(d.novideo);
  });
  const camMuted = (publication, muted) => {
    const track = publication.track;
    if (!cams.has(track)) return;
    if (muted) off.add(track); else off.delete(track);
    layout();
  };
  room.on(RoomEvent.TrackMuted, (publication) => camMuted(publication, true));
  room.on(RoomEvent.TrackUnmuted, (publication) => camMuted(publication, false));
  room.on(RoomEvent.ActiveSpeakersChanged, (speakers) => {
    const loudest = speakers.find((p) => camOf(p.identity))?.identity || '';
    const candidate = loudest === speaker ? '' : loudest;
    if (candidate === next) return;
    next = candidate;
    clearTimeout(hold);
    if (next) hold = setTimeout(() => { speaker = next; next = ''; layout(); }, HOLD_MS);
  });
  // Host left (crash, reload, wifi): say so instead of a bare black player. They have 30 minutes to come back.
  const hostIn = () => [...room.remoteParticipants.values()].some((p) => p.identity.startsWith('host:'));
  room.on(RoomEvent.ParticipantDisconnected, (p) => { if (p.identity.startsWith('host:') && !hostIn()) say(d.away); });
  room.on(RoomEvent.ParticipantConnected, (p) => { if (p.identity.startsWith('host:')) say(hasVideo ? '' : d.novideo); });
  // Network blip: livekit-client resumes or rejoins by itself; without this the last frame just freezes.
  room.on(RoomEvent.Reconnecting, () => say(d.reconnecting));
  room.on(RoomEvent.Reconnected, () => { say(hasVideo ? '' : d.novideo); loadState(); }); // loadState: below
  room.on(RoomEvent.Disconnected, (reason) => {
    // Same personal link open in another tab or device: LiveKit keeps one connection per registration.
    // Reloading here would kick the other tab, which reloads and kicks this one, forever.
    if (reason === DisconnectReason.DUPLICATE_IDENTITY) {
      elsewhere = true;
      say(d.elsewhere);
      btn.textContent = d.here;
      btn.hidden = false;
      return;
    }
    // The host ended the room (or we lost it): reload, the server shows the right next state.
    reload(3000);
  });
  btn.addEventListener('click', () => {
    if (elsewhere) return location.reload();
    sound = true;
    btn.hidden = true;
    video.muted = false;
    video.play().catch(() => {});
    audios.forEach(hear);
    shown.forEach((s) => { if (s.e !== video) s.e.play?.().catch(() => {}); });
    room.startAudio();
  });
  const chatEl = document.getElementById('chat');
  const chat = chatEl && window.WcChat ? window.WcChat.attach(room, chatEl, { RoomEvent, isHost: false, token: d.token }) : null;

  // ---------- offer, poll, pinned message ----------
  const offerEl = document.getElementById('offer'), pollEl = document.getElementById('poll');
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const HREF = /^\/c\/[0-9a-f-]{36}\/[a-z0-9-]{1,32}$/;
  const clean = (v, max) => (typeof v === 'string' ? [...v.replace(/[\u0000-\u001F\u007F\u202A-\u202E\u2066-\u2069]/g, '').trim()].slice(0, max).join('') : '');
  const api = (method, path, body) => fetch(path, {
    method, headers: { Authorization: `Bearer ${d.token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined,
  });
  let r = ''; // the viewer's join token: offer links go through /c/...?r= so the click counts in the funnel
  let poll = null; // { id, options }

  const showOffer = (o) => {
    if (!offerEl || !o || !HREF.test(o.href || '')) return;
    const label = clean(o.label, 80);
    if (!label) return;
    offerEl.querySelector('.offer-h').textContent = clean(o.headline, 80) || label;
    const a = offerEl.querySelector('.offer-go');
    a.textContent = label;
    a.href = o.href + (r ? `?r=${encodeURIComponent(r)}` : '');
    offerEl.hidden = false;
  };
  const hideOffer = () => { if (offerEl) offerEl.hidden = true; };

  const pollParts = () => ({
    q: pollEl.querySelector('.poll-q'), hint: pollEl.querySelector('.poll-hint'), form: pollEl.querySelector('.poll-form'),
    opts: pollEl.querySelector('.poll-opts'), note: pollEl.querySelector('.poll-note'), res: pollEl.querySelector('.poll-res'),
  });
  const showPoll = (p) => {
    if (!pollEl || !p || !UUID.test(p.id || '') || !Array.isArray(p.options) || p.options.length < 2 || p.options.length > 6) return;
    const options = p.options.map((o) => clean(o, 80));
    const question = clean(p.question, 200);
    if (!question || options.some((o) => !o)) return;
    poll = { id: p.id, options };
    const x = pollParts();
    x.q.textContent = question;
    x.hint.textContent = p.multi ? pollEl.dataset.multi : '';
    x.opts.textContent = '';
    options.forEach((o, i) => {
      const label = document.createElement('label'), input = document.createElement('input'), span = document.createElement('span');
      input.type = p.multi ? 'checkbox' : 'radio';
      input.name = 'wc-poll';
      input.value = String(i);
      span.textContent = o;
      label.append(input, span);
      x.opts.append(label);
    });
    const answered = Array.isArray(p.answered);
    x.form.hidden = answered;
    x.note.textContent = answered ? pollEl.dataset.thanks : '';
    x.res.hidden = true;
    pollEl.hidden = false;
  };
  const endPoll = (id, results) => {
    if (!pollEl || !poll || poll.id !== id || !results) return;
    const { counts, pct, total } = results;
    const ok = (a) => Array.isArray(a) && a.length === poll.options.length && a.every((n) => Number.isInteger(n) && n >= 0);
    if (!ok(counts) || !ok(pct) || !Number.isInteger(total)) return;
    const x = pollParts();
    x.form.hidden = true;
    x.res.textContent = '';
    poll.options.forEach((o, i) => {
      const li = document.createElement('li'), bar = document.createElement('div'), fill = document.createElement('span');
      li.textContent = `${o}: ${Math.min(100, pct[i])}%`;
      bar.className = 'bar';
      fill.style.width = `${Math.min(100, pct[i])}%`; // CSSOM, not an inline style attribute
      bar.append(fill);
      li.append(bar);
      x.res.append(li);
    });
    x.res.hidden = false;
    x.note.textContent = `${pollEl.dataset.results}: ${(pollEl.dataset.votes || '{n}').replace('{n}', String(total))}`;
    pollEl.hidden = false;
  };
  if (pollEl) {
    pollParts().form.addEventListener('submit', (e) => {
      e.preventDefault();
      if (!poll) return;
      const x = pollParts();
      const choices = [...x.opts.querySelectorAll('input')].filter((i) => i.checked).map((i) => Number(i.value));
      if (!choices.length) return;
      const id = poll.id;
      api('POST', `/live/polls/${id}/answer`, { choices }).then((res) => {
        if (res.status !== 201 && res.status !== 409) return; // 409: already answered (another tab) or just closed
        if (!poll || poll.id !== id) return;
        x.form.hidden = true;
        if (x.res.hidden) x.note.textContent = pollEl.dataset.thanks;
      }).catch(() => {});
    });
  }

  room.on(RoomEvent.DataReceived, (payload, participant, _kind, topic) => {
    if (participant || (topic !== 'offer' && topic !== 'poll')) return; // server-sent only
    let m;
    try { m = JSON.parse(new TextDecoder().decode(payload)); } catch { return; }
    if (!m || typeof m !== 'object') return;
    if (topic === 'offer') { if (m.t === 'show') showOffer(m); else if (m.t === 'hide') hideOffer(); return; }
    if (m.t === 'start') showPoll(m);
    else if (m.t === 'end') endPoll(m.id, m.results);
  });

  /** Offer, open poll, pinned message and recent chat as they are now (after connecting and after a reconnect). */
  const loadState = () => Promise.resolve()
    .then(() => api('GET', '/live/state'))
    .then((res) => (res.ok ? res.json() : null))
    .then((s) => {
      if (!s) return;
      r = typeof s.r === 'string' && UUID.test(s.r) ? s.r : '';
      if (s.offer) showOffer(s.offer); else hideOffer();
      if (s.poll) showPoll(s.poll);
      if (chat) { chat.load(s.chat); chat.pin(s.pinned); }
    })
    .catch(() => {});

  room.connect(d.url, d.token)
    .then(() => { if (!hasVideo) say(d.novideo); if (chat) chat.enable(); loadState(); })
    // LiveKit unreachable (restart, outage): keep trying instead of leaving the viewer on an error for good.
    .catch(() => { say(d.error); reload(10000); });
})();
