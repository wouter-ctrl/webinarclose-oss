// Replay player: hls.js (adaptive, quality menu) on Chrome/Firefox/Android, native HLS on Safari/iOS,
// MP4 fallback otherwise. Speed menu, resume position, play/progress beacons (25/50/75/100 % actually played).
(() => {
  const box = document.getElementById('replay');
  if (!box) return;
  const v = box.querySelector('video');
  const d = box.dataset;
  const speed = document.getElementById('wc-speed');
  const qualityL = document.getElementById('wc-quality-l');
  const quality = document.getElementById('wc-quality');
  const posKey = `wc-replay-pos:${d.id}`;
  const store = {
    get: () => { try { return Number(localStorage.getItem(posKey)) || 0; } catch { return 0; } },
    set: (t) => { try { localStorage.setItem(posKey, String(Math.floor(t))); } catch { /* private mode */ } },
  };

  // ---------- source ----------
  const ua = navigator.userAgent;
  const appleNative = v.canPlayType('application/vnd.apple.mpegurl') && /Safari/.test(ua) && !/Chrome|Chromium|CriOS|Android|Edg/.test(ua);
  let hls;
  const useMp4 = () => { if (hls) { hls.destroy(); hls = undefined; } v.src = d.mp4; qualityL.hidden = true; };
  if (appleNative) v.src = d.hls;
  else if (window.Hls && window.Hls.isSupported()) {
    hls = new window.Hls({ enableWorker: false, capLevelToPlayerSize: true, startLevel: -1 });
    hls.loadSource(d.hls);
    hls.attachMedia(v);
    hls.on(window.Hls.Events.MANIFEST_PARSED, (_e, data) => {
      data.levels.map((l, i) => [l.height, i]).sort((a, b) => b[0] - a[0]).forEach(([h, i]) => {
        const o = document.createElement('option');
        o.value = String(i); o.textContent = `${h}p`;
        quality.appendChild(o);
      });
      qualityL.hidden = data.levels.length < 2;
    });
    let recovered = 0;
    hls.on(window.Hls.Events.ERROR, (_e, data) => {
      if (!data.fatal) return;
      if (data.type === window.Hls.ErrorTypes.MEDIA_ERROR && recovered++ < 2) hls.recoverMediaError();
      else if (data.type === window.Hls.ErrorTypes.NETWORK_ERROR && recovered++ < 3) hls.startLoad();
      else { const t = v.currentTime; useMp4(); v.currentTime = t; }
    });
    quality.addEventListener('change', () => { hls.currentLevel = Number(quality.value); });
  } else useMp4();

  // The presigned MP4 URL behind our redirect expires: on an error ask our endpoint again and keep the position.
  let retries = 0;
  v.addEventListener('error', () => {
    if (hls || retries++ > 3) return;
    const t = v.currentTime, playing = !v.paused;
    v.src = `${d.mp4}${d.mp4.includes('?') ? '&' : '?'}n=${retries}`;
    v.currentTime = t;
    if (playing) v.play().catch(() => {});
  });

  // ---------- speed, resume, keyboard ----------
  speed.addEventListener('change', () => { v.playbackRate = Number(speed.value); });
  v.addEventListener('ratechange', () => { speed.value = String(v.playbackRate); });
  v.addEventListener('loadedmetadata', () => {
    const t = store.get();
    if (t > 5 && t < v.duration - 10) v.currentTime = t;
    v.playbackRate = Number(speed.value);
  }, { once: true });
  let lastSave = 0;
  v.addEventListener('timeupdate', () => {
    if (Date.now() - lastSave > 5000) { lastSave = Date.now(); store.set(v.currentTime); }
  });
  v.addEventListener('ended', () => store.set(0));
  box.tabIndex = -1;
  document.addEventListener('keydown', (e) => {
    if (e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement || e.metaKey || e.ctrlKey || e.altKey) return;
    const k = e.key;
    if (k === ' ' || k === 'k') { if (e.target === v && k === ' ') return; e.preventDefault(); v.paused ? v.play() : v.pause(); }
    else if (k === 'ArrowLeft' || k === 'j') { v.currentTime = Math.max(0, v.currentTime - (k === 'j' ? 10 : 5)); }
    else if (k === 'ArrowRight' || k === 'l') { v.currentTime = Math.min(v.duration || 0, v.currentTime + (k === 'l' ? 10 : 5)); }
    else if (k === 'f') { document.fullscreenElement ? document.exitFullscreen() : (v.requestFullscreen?.() ?? v.webkitEnterFullscreen?.()); }
    else if (k === 'm') { v.muted = !v.muted; }
  });

  // ---------- beacons ----------
  const send = (body) => {
    const b = JSON.stringify({ ...(d.token ? { r: d.token } : {}), ...body });
    fetch(d.beacon, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: b, keepalive: true }).catch(() => {});
  };
  v.addEventListener('play', () => send({ event: 'play' }), { once: true });
  const sent = new Set();
  const played = () => { let s = 0; for (let i = 0; i < v.played.length; i++) s += v.played.end(i) - v.played.start(i); return s; };
  setInterval(() => {
    if (!v.duration || !isFinite(v.duration) || !d.token) return;
    const pct = (played() / v.duration) * 100;
    for (const b of [25, 50, 75, 100]) {
      // 100 % allows the last 2 % to be skipped (credits, the host saying goodbye).
      if (!sent.has(b) && pct >= (b === 100 ? 98 : b)) { sent.add(b); send({ event: 'progress', pct: b }); }
    }
  }, 3000);
})();
