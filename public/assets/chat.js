// Chat for the viewer player and the host studio. Messages are relayed by the server: the client POSTs to /live/chat
// with its LiveKit token as Bearer, the server stores the message and broadcasts it over LiveKit data (topic "chat").
// Only server-sent data (no participant) is accepted, so a viewer cannot forge a name, a host badge or the
// "AI assistant" badge. Every piece of text is escaped before it touches the DOM. Max 500 characters; the server
// allows one message per 2 seconds per sender.
(function (root) {
  var MAX = 500, GAP_MS = 2000, KEEP = 200, NAME_MAX = 80, NOTICE_MAX = 300;
  var ID = /^[A-Za-z0-9]{8,16}$/, EVENT_ID = /^\d{1,18}$/;
  var ROLES = { viewer: true, host: true, assistant: true };
  var ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;', '`': '&#96;' };

  function escapeHtml(s) { return String(s == null ? '' : s).replace(/[&<>"'`]/g, function (c) { return ESC[c]; }); }

  /** Control characters out, trimmed, at most MAX characters. */
  function clean(text) {
    if (typeof text !== 'string') return '';
    return Array.from(text.replace(/[\u0000-\u0008\u000B-\u001F\u007F\u202A-\u202E\u2066-\u2069]/g, '').trim()).slice(0, MAX).join('');
  }

  function json(payload) {
    var s = typeof payload === 'string' ? payload : new TextDecoder().decode(payload);
    if (s.length > 4 * MAX + 600) return null;
    var m;
    try { m = JSON.parse(s); } catch (e) { return null; }
    return m && typeof m === 'object' && !Array.isArray(m) ? m : null;
  }

  /**
   * The peer-to-peer message format of the first chat version ({ t: 'msg', id, text } | { t: 'hide', key }).
   * attach() no longer uses it (chat is server-relayed); kept for its existing tests in test/host-app.test.ts.
   */
  function parse(payload) {
    var m = json(payload);
    if (!m) return null;
    if (m.t === 'msg' && typeof m.id === 'string' && ID.test(m.id) && typeof m.text === 'string') {
      if (Array.from(m.text).length > MAX) return null;
      var text = clean(m.text);
      return text ? { t: 'msg', id: m.id, text: text } : null;
    }
    if (m.t === 'hide' && typeof m.key === 'string' && m.key.length <= 300) return { t: 'hide', key: m.key };
    return null;
  }

  /** A display name: cleaned, on one line, max 80 characters; 'viewer' when empty. */
  function senderName(participant) {
    var name = Array.from(clean(participant && participant.name).replace(/\s+/g, ' ')).slice(0, NAME_MAX).join('').trim();
    return name || 'viewer';
  }

  function encode(m) { return new TextEncoder().encode(JSON.stringify(m)); }

  /**
   * A server-sent chat payload: { t: 'msg' | 'pin', id, text, name, role } | { t: 'hide', id } | { t: 'unpin' },
   * or null when it is not valid. id is the server's event id (digits).
   */
  function parseServer(payload) {
    var m = typeof payload === 'string' || ArrayBuffer.isView(payload) ? json(payload) : payload; // bytes, text or a parsed object
    if (!m || typeof m !== 'object') return null;
    if (m.t === 'msg' || m.t === 'pin') {
      if (typeof m.id !== 'string' || !EVENT_ID.test(m.id) || typeof m.text !== 'string' || Array.from(m.text).length > MAX) return null;
      if (typeof m.role !== 'string' || !ROLES.hasOwnProperty(m.role)) return null;
      var text = clean(m.text);
      return text ? { t: m.t, id: m.id, text: text, name: senderName({ name: m.name }), role: m.role } : null;
    }
    if (m.t === 'hide' && typeof m.id === 'string' && EVENT_ID.test(m.id)) return { t: 'hide', id: m.id };
    if (m.t === 'unpin') return { t: 'unpin' };
    return null;
  }

  /** A server-sent host notice (topic "notice", only ever sent to host identities): { id, text, level, from } or null. */
  function parseNotice(payload) {
    var m = json(payload);
    if (!m || m.t !== 'notice' || typeof m.id !== 'string' || !EVENT_ID.test(m.id) || typeof m.text !== 'string') return null;
    if (Array.from(m.text).length > NOTICE_MAX) return null;
    var text = clean(m.text);
    if (!text) return null;
    return { id: m.id, text: text, level: m.level === 'warning' ? 'warning' : 'info', from: senderName({ name: m.from }) };
  }

  /** The HTML of one message: role badge (host, or "AI assistant" for the assistant), name, text. All escaped. */
  function messageHtml(m, o) {
    var role = m.role || (m.host ? 'host' : 'viewer');
    var badge = role === 'assistant' ? '<span class="badge ai">' + escapeHtml(o.aiLabel || 'AI assistant') + '</span>'
      : role === 'host' ? '<span class="badge">' + escapeHtml(o.hostLabel || 'Host') + '</span>' : '';
    return badge
      + '<span class="who">' + escapeHtml(m.name) + '</span>'
      + '<span class="txt">' + escapeHtml(m.text) + '</span>'
      + (o.isHost && !o.noHide ? '<button type="button" class="hide" data-hide="' + escapeHtml(m.key) + '">' + escapeHtml(o.hideLabel || 'Hide') + '</button>' : '');
  }

  var newId = function () { var a = ''; while (a.length < 12) a += Math.random().toString(36).slice(2).replace(/[^a-z0-9]/g, ''); return a.slice(0, 12); };

  /** The LiveKit token: opts.token, or data-token on the panel or an ancestor (the studio container). */
  function tokenOf(el) {
    for (var n = el; n && n.getAttribute; n = n.parentNode) { var t = n.getAttribute('data-token'); if (t) return t; }
    return '';
  }

  /**
   * Wires a chat panel (see chatPanel() in src/page.ts) to a LiveKit room.
   * opts: { RoomEvent, isHost, token?, onNotice?(notice), fetch?, now? }. onNotice gets host notices (studio).
   * Returns { enable, load(messages), pin(pinned) } for the state from GET /live/state.
   */
  function attach(room, el, opts) {
    var RoomEvent = opts.RoomEvent, isHost = !!opts.isHost, now = opts.now || Date.now;
    var doFetch = opts.fetch || (typeof fetch !== 'undefined' ? fetch : null);
    var token = opts.token || tokenOf(el);
    var list = el.querySelector('.chat-list'), form = el.querySelector('.chat-form'), note = el.querySelector('.chat-note');
    var input = form.querySelector('input'), button = form.querySelector('button'), empty = el.querySelector('.chat-empty');
    var pinEl = el.querySelector('.chat-pin'), pinBody = pinEl && pinEl.querySelector('.pin-body');
    var labels = { isHost: isHost, hideLabel: el.dataset.hide, hostLabel: el.dataset.host, aiLabel: el.dataset.ai };
    var aiNotice = el.dataset.aiNotice; // shown once, above the first AI answer (EU AI Act art. 50)
    var last = 0;

    function post(path, body) {
      return doFetch(path, {
        method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    }
    function show(m) {
      if (list.querySelector('[data-key="' + cssEscape(m.id) + '"]')) return;
      var li = document.createElement('li');
      li.setAttribute('data-key', m.id);
      if (m.role === 'assistant') li.className = 'assistant';
      if (m.role === 'assistant' && aiNotice) {
        var n = document.createElement('li');
        n.className = 'chat-ai-notice';
        n.textContent = aiNotice;
        list.appendChild(n);
        aiNotice = '';
      }
      li.innerHTML = messageHtml({ key: m.id, name: m.name, text: m.text, role: m.role }, labels);
      list.appendChild(li);
      while (list.children.length > KEEP) list.removeChild(list.firstChild);
      if (empty) empty.hidden = true;
      list.scrollTop = list.scrollHeight;
      edge();
    }
    // Scrolled: the list's top edge fades (CSS), so a half-scrolled message never shows as a text fragment under the pinned bar.
    function edge() { list.setAttribute('data-scrolled', list.scrollTop > 0 ? '1' : '0'); }
    function hide(id) {
      var li = list.querySelector('[data-key="' + cssEscape(id) + '"]');
      if (li) li.parentNode.removeChild(li);
    }
    function pin(p) {
      if (!pinEl) return;
      if (!p) { pinEl.hidden = true; pinBody.innerHTML = ''; pinEl.setAttribute('data-role', ''); return; }
      pinEl.setAttribute('data-role', p.role === 'assistant' || p.role === 'host' ? p.role : 'viewer');
      pinBody.innerHTML = messageHtml({ key: p.id, name: p.name, text: p.text, role: p.role }, { aiLabel: labels.aiLabel, hostLabel: labels.hostLabel, noHide: true });
      pinEl.hidden = false;
    }
    function apply(m) {
      if (!m) return;
      if (m.t === 'msg') show(m);
      else if (m.t === 'hide') hide(m.id);
      else if (m.t === 'pin') pin(m);
      else if (m.t === 'unpin') pin(null);
    }

    room.on(RoomEvent.DataReceived, function (payload, participant, _kind, topic) {
      if (participant) return; // server-sent data has no participant; anything a participant publishes is ignored
      if (topic === 'chat') apply(parseServer(payload));
      else if (topic === 'notice' && isHost && opts.onNotice) {
        var n = parseNotice(payload);
        if (n) opts.onNotice(n);
      }
    });

    list.addEventListener('scroll', edge);
    list.addEventListener('click', function (e) {
      var id = e.target && e.target.getAttribute && e.target.getAttribute('data-hide');
      if (!id || !isHost || !EVENT_ID.test(id)) return;
      post('/live/chat/' + id + '/hide').then(function (res) {
        if (res.ok) hide(id); else note.textContent = el.dataset.error || '';
      }, function () { note.textContent = el.dataset.error || ''; });
    });

    form.addEventListener('submit', function (e) {
      e.preventDefault();
      var text = clean(input.value);
      if (!text) return;
      if (now() - last < GAP_MS) { note.textContent = el.dataset.wait; return; }
      last = now();
      note.textContent = '';
      button.disabled = true;
      var done = function () { setTimeout(function () { button.disabled = false; }, GAP_MS); };
      post('/live/chat', { id: newId(), text: text }).then(function (res) {
        done();
        if (res.status === 201) {
          input.value = '';
          return res.json().then(function (m) { apply(parseServer({ t: 'msg', id: String(m.id), text: m.text, name: m.name, role: m.role })); });
        }
        note.textContent = res.status === 429 ? el.dataset.wait : res.status === 409 ? el.dataset.closed : el.dataset.error;
      }, function () { done(); note.textContent = el.dataset.error || ''; });
    });

    return {
      enable: function () { input.disabled = false; button.disabled = false; },
      load: function (messages) { (messages || []).forEach(function (m) { apply(parseServer(m)); }); },
      pin: function (p) { var m = p && parseServer(p); pin(m && m.t === 'pin' ? m : null); },
    };
  }

  function cssEscape(s) { return String(s).replace(/["\\]/g, '\\$&'); }

  root.WcChat = {
    MAX: MAX, GAP_MS: GAP_MS, escapeHtml: escapeHtml, clean: clean, senderName: senderName, parse: parse, encode: encode,
    parseServer: parseServer, parseNotice: parseNotice, messageHtml: messageHtml, attach: attach,
  };
})(typeof window !== 'undefined' ? window : this);
