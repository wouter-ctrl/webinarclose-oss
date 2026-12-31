// Host studio: device check with preview and level meter, go live (publish camera + mic), mute, camera off,
// screen share with the camera as picture-in-picture, live viewer count, chat and end webinar.
// Markup: studioPage() in src/host-views.ts. Strings: the JSON block #studio-copy. No inline scripts.
(() => {
  const el = document.getElementById('studio');
  if (!el || !window.LivekitClient) return;
  const LK = window.LivekitClient;
  const { Room, RoomEvent, Track, TrackEvent, createLocalTracks, createLocalScreenTracks } = LK;
  const copyEl = document.getElementById('studio-copy');
  const T = copyEl ? JSON.parse(copyEl.textContent || '{}') : {};
  const d = el.dataset;
  const $ = (sel) => el.querySelector(sel);
  const main = $('.stage__main'), pip = $('.stage__pip'), st = $('.stage__st');
  const camSel = $('select[data-dev="videoinput"]'), micSel = $('select[data-dev="audioinput"]');
  const meter = $('.meter'), bar = meter && meter.querySelector('span');
  const btn = {
    allow: $('[data-act="allow"]'), live: $('[data-act="live"]'), mic: $('[data-act="mic"]'),
    cam: $('[data-act="cam"]'), screen: $('[data-act="screen"]'), end: $('[data-act="end"]'),
  };
  const viewersEl = $('[data-viewers]');
  const chatEl = document.getElementById('chat');
  const noticesEl = document.getElementById('notices');
  const noticeList = noticesEl && noticesEl.querySelector('.notices__list');
  const noticeEmpty = noticesEl && noticesEl.querySelector('.notices__empty');
  const stateEl = document.getElementById('live-state');

  const say = (msg) => { st.textContent = msg || ''; };
  const showPip = (on) => { pip.hidden = !on; pip.style.display = on ? '' : 'none'; };
  const room = new Room({ adaptiveStream: false, dynacast: true });
  let cam = null, mic = null, screen = null;
  let shared = false, takenBy = ''; // my screen share is published; who took over from me
  let live = false, connecting = false, ending = false, pendingCamId = '';
  let audioCtx = null, meterSrc = null, raf = 0;

  showPip(false);

  // ---------- devices ----------

  const deviceId = (track) => (track && track.mediaStreamTrack.getSettings().deviceId) || '';
  async function fillSelects() {
    const list = await navigator.mediaDevices.enumerateDevices();
    for (const [sel, kind, track] of [[camSel, 'videoinput', cam], [micSel, 'audioinput', mic]]) {
      const current = sel.value || deviceId(track);
      const label = document.querySelector(`label[for="${sel.id}"]`);
      const base = label ? label.textContent.trim() : '';
      sel.textContent = '';
      list.filter((x) => x.kind === kind && x.deviceId).forEach((x, i) => {
        const o = document.createElement('option');
        o.value = x.deviceId;
        o.textContent = x.label || `${base} ${i + 1}`;
        sel.appendChild(o);
      });
      if (current && Array.from(sel.options).some((o) => o.value === current)) sel.value = current;
      sel.disabled = sel.options.length === 0;
    }
  }

  const constraint = (sel) => (sel.value ? { deviceId: { exact: sel.value } } : true);
  async function createTracks() {
    [cam, mic].forEach((x) => { if (x) { x.detach(); x.stop(); } });
    const tracks = await createLocalTracks({ video: constraint(camSel), audio: constraint(micSel) });
    cam = tracks.find((x) => x.kind === Track.Kind.Video) || null;
    mic = tracks.find((x) => x.kind === Track.Kind.Audio) || null;
    if (cam) cam.attach(main);
    if (mic) mic.on(TrackEvent.Restarted, startMeter); // new device or re-acquired after mute: new MediaStreamTrack
    startMeter();
    setPressed(btn.mic, false, T.mute);
    setPressed(btn.cam, false, T.cam_off);
  }
  const trackDead = (track) => !track || track.mediaStreamTrack.readyState === 'ended';

  async function allow() {
    btn.allow.disabled = true;
    try {
      await createTracks();
      await fillSelects();
      btn.allow.hidden = true;
      btn.live.classList.add('btn--call'); // one main action per screen: it moves from Allow to Go live
      btn.live.disabled = false;
      btn.mic.disabled = !mic;
      btn.cam.disabled = !cam;
      say(T.not_live);
    } catch (e) {
      btn.allow.disabled = false;
      say(T.devices_denied);
    }
  }

  async function switchDevice(sel) {
    const id = sel.value;
    try {
      if (sel === camSel && cam) {
        // A camera that is off has no live device; use the new one when it is turned on again.
        if (cam.isMuted) pendingCamId = id;
        else await cam.restartTrack({ deviceId: { exact: id } });
      } else if (sel === micSel && mic) {
        await mic.restartTrack({ deviceId: { exact: id } });
      }
    } catch (e) {
      say(T.devices_denied);
    }
  }

  // ---------- level meter ----------

  function startMeter() {
    if (!mic || !meter) return;
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    if (!audioCtx) audioCtx = new AC();
    if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
    if (meterSrc) meterSrc.disconnect();
    meterSrc = audioCtx.createMediaStreamSource(new MediaStream([mic.mediaStreamTrack]));
    const analyser = audioCtx.createAnalyser();
    analyser.fftSize = 512;
    meterSrc.connect(analyser);
    const data = new Uint8Array(analyser.fftSize);
    cancelAnimationFrame(raf);
    let shown = -1;
    const tick = () => {
      analyser.getByteTimeDomainData(data);
      let sum = 0;
      for (let i = 0; i < data.length; i++) { const v = (data[i] - 128) / 128; sum += v * v; }
      const level = mic && !mic.isMuted ? Math.min(100, Math.round(Math.sqrt(sum / data.length) * 300)) : 0;
      if (level !== shown) {
        shown = level;
        bar.style.width = `${level}%`;
        meter.setAttribute('aria-valuenow', String(level));
      }
      raf = requestAnimationFrame(tick);
    };
    tick();
  }
  function stopMeter() {
    cancelAnimationFrame(raf);
    if (meterSrc) meterSrc.disconnect();
    if (audioCtx) audioCtx.close().catch(() => {});
    meterSrc = null; audioCtx = null;
  }

  // ---------- controls ----------

  function setPressed(b, pressed, label) {
    b.setAttribute('aria-pressed', pressed ? 'true' : 'false');
    b.textContent = label;
  }

  async function toggleMic() {
    if (!mic) return;
    btn.mic.disabled = true;
    try {
      if (mic.isMuted) await mic.unmute(); else await mic.mute();
      setPressed(btn.mic, mic.isMuted, mic.isMuted ? T.unmute : T.mute);
    } finally { btn.mic.disabled = false; }
  }

  async function toggleCam() {
    if (!cam) return;
    btn.cam.disabled = true;
    try {
      if (cam.isMuted) {
        await cam.unmute();
        if (pendingCamId) { const id = pendingCamId; pendingCamId = ''; await cam.restartTrack({ deviceId: { exact: id } }); }
      } else await cam.mute();
      setPressed(btn.cam, cam.isMuted, cam.isMuted ? T.cam_on : T.cam_off);
      if (screen) showPip(!cam.isMuted);
    } catch (e) {
      say(T.devices_denied);
    } finally { btn.cam.disabled = false; }
  }

  const canShare = !!(navigator.mediaDevices && navigator.mediaDevices.getDisplayMedia);
  if (!canShare) {
    btn.screen.title = T.screen_unsupported || '';
    const note = document.createElement('p');
    note.className = 'hint';
    note.textContent = T.screen_unsupported || '';
    btn.screen.closest('.controls').insertAdjacentElement('afterend', note);
  }

  async function toggleScreen() {
    if (screen) { await room.localParticipant.unpublishTrack(screen, true); return; } // restore happens in onUnpublished
    btn.screen.disabled = true;
    try {
      const tracks = await createLocalScreenTracks({ audio: false });
      screen = tracks.find((x) => x.kind === Track.Kind.Video) || null;
      tracks.filter((x) => x !== screen).forEach((x) => x.stop());
      if (!screen) return;
      takenBy = '';
      await room.localParticipant.publishTrack(screen, { source: Track.Source.ScreenShare });
      shared = true;
      if (cam) { cam.detach(main); cam.attach(pip); }
      screen.attach(main);
      showPip(!!cam && !cam.isMuted);
      setPressed(btn.screen, true, T.stop_share);
    } catch (e) {
      // Cancelled in the browser picker, or refused: nothing changes.
      if (screen) screen.stop();
      screen = null;
    } finally { btn.screen.disabled = !live; }
  }

  function restoreCamera() {
    if (screen) { screen.detach(); screen = null; }
    shared = false;
    showPip(false);
    if (cam) { cam.detach(pip); cam.attach(main); }
    setPressed(btn.screen, false, T.share_screen);
  }
  // Fires for our own stop and for the browser's "Stop sharing" bar (livekit unpublishes an ended screen track).
  room.on(RoomEvent.LocalTrackUnpublished, (pub) => {
    if (pub.source === Track.Source.ScreenShare || (screen && pub.track === screen)) restoreCamera();
  });

  // ---------- other presenters ----------
  // Hear and see them. One screen share at a time: a share that starts after mine stops mine, so every viewer
  // (late joiners too) sees the same one.

  const others = $('[data-others]'), shareNote = $('[data-share-note]');
  const sharers = new Map(); // remote screen track -> presenter name
  const tiles = new Map(); // remote track -> its element: track.detach() can come back empty once livekit detached it
  const noteShare = () => {
    if (!shareNote) return;
    const name = [...sharers.values()].at(-1);
    shareNote.hidden = !sharers.size;
    const text = name === takenBy ? T.pres_taken : T.pres_sharing;
    shareNote.textContent = sharers.size ? (text || '{name}').replace('{name}', () => name) : '';
  };
  // TrackPublished only fires for publications made after I joined; `shared` keeps a share that was already there
  // when I started (or while mine was going up) from stopping me.
  // shortcut: two shares started within the same second can both stop (or both stay), rare; upgrade with a server-side arbiter if it happens.
  room.on(RoomEvent.TrackPublished, (publication, p) => {
    if (!shared || publication.source !== Track.Source.ScreenShare || p.identity.indexOf('host:') !== 0) return;
    shared = false;
    takenBy = p.name || '';
    room.localParticipant.unpublishTrack(screen, true).catch(() => {}); // the camera comes back in LocalTrackUnpublished
  });
  room.on(RoomEvent.TrackSubscribed, (track, _publication, p) => {
    if (!others || !p || p.identity.indexOf('host:') !== 0) return;
    const media = track.attach();
    media.title = p.name || '';
    others.appendChild(media);
    tiles.set(track, media);
    if (track.source === Track.Source.ScreenShare) { sharers.set(track, p.name || ''); noteShare(); }
  });
  room.on(RoomEvent.TrackUnsubscribed, (track) => {
    track.detach().forEach((media) => media.remove());
    tiles.get(track)?.remove();
    tiles.delete(track);
    if (sharers.delete(track)) noteShare();
  });

  // ---------- viewers ----------

  function countViewers() {
    let n = 0;
    room.remoteParticipants.forEach((p) => { if (typeof p.identity === 'string' && p.identity.indexOf('viewer:') === 0) n++; });
    if (viewersEl) viewersEl.textContent = (T.viewers || '{n}').replace('{n}', String(n));
  }
  room.on(RoomEvent.ParticipantConnected, countViewers);
  room.on(RoomEvent.ParticipantDisconnected, countViewers);

  // ---------- going live ----------

  const chat = chatEl && window.WcChat ? window.WcChat.attach(room, chatEl, { RoomEvent, isHost: true, onNotice: addNotice }) : null;

  // ---------- notes from the assistant (host.notice), offer and poll chips, chat history ----------
  // New notes arrive as server-sent LiveKit data (chat.js onNotice, only to host identities); the history and anything
  // missed while not connected come from /v1 live events through the app proxy. Every text goes in with textContent.

  function addNotice(n) {
    if (!noticeList || !n || !n.id || noticeList.querySelector(`[data-id="${String(n.id).replace(/\D/g, '')}"]`)) return;
    const li = document.createElement('li');
    li.className = n.level === 'warning' ? 'notice notice--warning' : 'notice';
    li.dataset.id = String(n.id);
    const meta = document.createElement('p');
    meta.className = 'notice__meta';
    if (n.level === 'warning') { const b = document.createElement('strong'); b.textContent = T.notice_warning || ''; meta.append(b, ' '); }
    meta.append((T.notice_from || '{name}').replace('{name}', n.from || ''));
    const at = n.at ? new Date(n.at) : new Date();
    if (!isNaN(at)) {
      const time = document.createElement('time');
      time.dateTime = at.toISOString();
      time.textContent = ` · ${at.toLocaleTimeString(document.documentElement.lang, { hour: '2-digit', minute: '2-digit' })}`;
      meta.append(time);
    }
    const text = document.createElement('p');
    text.className = 'notice__text';
    text.textContent = n.text || '';
    li.append(meta, text);
    // Newest first, by event id.
    const after = Array.from(noticeList.children).find((x) => Number(x.dataset.id) < Number(n.id));
    noticeList.insertBefore(li, after || null);
    if (noticeEmpty) noticeEmpty.hidden = true;
  }

  let noticeCursor = 0;
  async function loadNotices() {
    if (!noticeList || !window.wcApi) return;
    for (let page = 0; page < 10; page++) {
      const r = await window.wcApi('GET', `/app/api/v1/webinars/${encodeURIComponent(d.id)}/live/events?types=host.notice&limit=200&after=${noticeCursor}`).catch(() => null);
      if (!r || !r.ok || !r.json || !Array.isArray(r.json.events)) return;
      r.json.events.forEach((e) => {
        const x = e.data || {};
        if (typeof x.text === 'string') addNotice({ id: String(e.id), text: x.text.slice(0, 300), level: x.level === 'warning' ? 'warning' : 'info', from: String(x.from || '').slice(0, 80), at: e.created_at });
      });
      noticeCursor = r.json.cursor || noticeCursor;
      if (r.json.events.length < 200) return;
    }
  }

  function setChip(kind, value) {
    const chip = stateEl && stateEl.querySelector(`[data-chip="${kind}"]`);
    if (!chip) return;
    chip.querySelector('.chip__v').textContent = value || '';
    chip.hidden = !value;
    const none = stateEl.querySelector('.livestate__none');
    if (none) none.hidden = stateEl.querySelectorAll('.chip:not([hidden])').length > 0;
  }
  const offerText = (o) => (o && typeof o === 'object' ? String(o.headline || o.label || o.key || '').slice(0, 120) : '');
  const pollText = (p) => (p && typeof p === 'object' ? String(p.question || '').slice(0, 200) : '');

  // The host's own LiveKit token reads the live state: open offer and poll, pinned message and the recent chat.
  async function loadState() {
    const res = await fetch('/live/state', { headers: { Authorization: `Bearer ${d.token}` }, credentials: 'omit' }).catch(() => null);
    if (!res || !res.ok) return;
    const s = await res.json().catch(() => null);
    if (!s) return;
    setChip('offer', offerText(s.offer));
    setChip('poll', pollText(s.poll));
    if (chat) { chat.load(s.chat); chat.pin(s.pinned); }
  }

  room.on(RoomEvent.DataReceived, (payload, participant, _kind, topic) => {
    if (participant || (topic !== 'offer' && topic !== 'poll')) return; // server-sent only
    let m = null;
    try { m = JSON.parse(new TextDecoder().decode(payload)); } catch { return; }
    if (!m || typeof m !== 'object') return;
    if (topic === 'offer') setChip('offer', m.t === 'show' ? offerText(m) : '');
    else setChip('poll', m.t === 'start' ? pollText(m) : '');
  });

  loadState();
  loadNotices();
  setInterval(() => { if (!document.hidden) loadNotices(); }, 30_000);

  function setLiveUi(on) {
    live = on;
    btn.live.disabled = on || connecting;
    btn.live.textContent = on ? T.live_now : connecting ? T.going_live : T.go_live;
    btn.live.setAttribute('aria-pressed', on ? 'true' : 'false');
    btn.screen.disabled = !on || !canShare;
    const pill = document.querySelector('[data-studio-status]');
    if (pill) {
      pill.className = `status status--${on ? 'live' : 'scheduled'}`;
      pill.textContent = on ? T.status_live : T.status_off_air;
    }
  }

  async function goLive() {
    if (live || connecting) return;
    connecting = true;
    setLiveUi(false);
    say(T.going_live);
    try {
      // After a dropped connection livekit has stopped the old tracks: take fresh ones with the same devices.
      if (trackDead(cam) && trackDead(mic)) await createTracks();
      await room.connect(d.url, d.token);
      room.startAudio().catch(() => {}); // still inside the Go live tap: other presenters can be heard
      if (mic) await room.localParticipant.publishTrack(mic, { source: Track.Source.Microphone });
      if (cam) {
        // A camera that is off has a stopped device: publish it live, then turn it off again.
        const off = cam.isMuted;
        if (off) await cam.unmute();
        if (off && pendingCamId) { const id = pendingCamId; pendingCamId = ''; await cam.restartTrack({ deviceId: { exact: id } }); }
        await room.localParticipant.publishTrack(cam, { source: Track.Source.Camera });
        if (off) await cam.mute();
      }
      connecting = false;
      setLiveUi(true);
      btn.mic.disabled = !mic;
      btn.cam.disabled = !cam;
      say(T.live_now);
      countViewers();
      if (chat) chat.enable();
    } catch (e) {
      await room.disconnect().catch(() => {}); // still `connecting`, so the Disconnected handler stays out of it
      connecting = false;
      setLiveUi(false);
      say(T.conn_error);
      if (trackDead(cam) && trackDead(mic)) createTracks().catch(() => say(T.devices_denied));
    }
  }

  room.on(RoomEvent.Reconnecting, () => { if (!ending) say(T.conn_lost); });
  room.on(RoomEvent.Reconnected, () => { if (!ending) { say(T.live_now); countViewers(); } });
  room.on(RoomEvent.Disconnected, (reason) => {
    if (ending || connecting) return;
    if (screen) restoreCamera();
    setLiveUi(false);
    // Invite link: the owner ended the webinar or revoked the link, so there is nothing to go back to.
    const gone = !btn.end && (reason === LK.DisconnectReason.ROOM_DELETED || reason === LK.DisconnectReason.PARTICIPANT_REMOVED);
    if (gone) btn.live.disabled = true;
    say(gone ? (reason === LK.DisconnectReason.PARTICIPANT_REMOVED ? T.pres_revoked : T.studio_ended) : T.conn_lost);
    countViewers();
    // livekit stops published tracks on disconnect: bring the preview back so the host can go live again.
    if (trackDead(cam) && trackDead(mic)) createTracks().catch(() => say(T.devices_denied));
  });

  // ---------- end ----------

  async function end() {
    if (!window.confirm(T.end_confirm)) return;
    ending = true;
    btn.end.disabled = true;
    const res = await window.wcApi('POST', `/app/api/v1/webinars/${encodeURIComponent(d.id)}/end`).catch(() => null);
    if (!res || !res.ok) {
      ending = false;
      btn.end.disabled = false;
      say(res && window.wcErrorText ? window.wcErrorText(res.json, T.conn_error) : T.conn_error);
      return;
    }
    say(T.studio_ended);
    await room.disconnect().catch(() => {});
    [cam, mic, screen].forEach((x) => { if (x) x.stop(); });
    stopMeter();
    location.href = d.results;
  }

  btn.allow.addEventListener('click', allow);
  btn.live.addEventListener('click', goLive);
  btn.mic.addEventListener('click', toggleMic);
  btn.cam.addEventListener('click', toggleCam);
  btn.screen.addEventListener('click', () => { if (live && canShare) toggleScreen(); });
  if (btn.end) btn.end.addEventListener('click', end); // presenters on an invite link cannot end the webinar
  camSel.addEventListener('change', () => switchDevice(camSel));
  micSel.addEventListener('change', () => switchDevice(micSel));
  if (navigator.mediaDevices && navigator.mediaDevices.addEventListener) {
    navigator.mediaDevices.addEventListener('devicechange', () => { if (cam || mic) fillSelects().catch(() => {}); });
  }
  window.addEventListener('pagehide', () => { if (live) room.disconnect(); });
})();
