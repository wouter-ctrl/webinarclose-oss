/*! Webinarclose registration embed, AGPL-3.0. Docs: docs/embed.md */
(function () {
  var script = document.currentScript;
  var base = script ? new URL(script.src).origin : '';
  var T = {
    en: { name: 'Your name', email: 'Email address', submit: 'Save my seat', busy: 'One moment...', done: "You're registered",
      next: 'Add it to your calendar. Your personal link opens the webinar at the start time.', ics: 'Apple / Outlook (.ics)',
      gcal: 'Google Calendar', join: 'Open my webinar page', ename: 'Please enter your name.', eemail: 'Please enter a valid email address.',
      erate: 'Too many attempts. Please wait a few minutes.', efail: 'Something went wrong. Please try again.', inbox: 'Check your inbox. We sent your personal link to this email address.', eclosed: 'Registration is closed.',
      already: "You're already registered. Use the link from your confirmation or contact the host.", ecap: 'Registration is full for today. Please try again tomorrow.',
      optional: 'optional', choose: 'Choose one', erequired: 'Please fill in this field.', einvalid: 'Please check this field.' },
    nl: { name: 'Je naam', email: 'E-mailadres', submit: 'Reserveer mijn plek', busy: 'Even geduld...', done: 'Je bent aangemeld',
      next: 'Zet het in je agenda. Je persoonlijke link opent het webinar op het starttijdstip.', ics: 'Apple / Outlook (.ics)',
      gcal: 'Google Agenda', join: 'Open mijn webinarpagina', ename: 'Vul je naam in.', eemail: 'Vul een geldig e-mailadres in.',
      erate: 'Te veel pogingen. Wacht een paar minuten.', efail: 'Er ging iets mis. Probeer het opnieuw.', inbox: 'Kijk in je inbox. We hebben je persoonlijke link naar dit e-mailadres gestuurd.', eclosed: 'Aanmelden is gesloten.',
      already: 'Je bent al aangemeld. Gebruik de link uit je bevestiging of neem contact op met de host.', ecap: 'Aanmelden zit voor vandaag vol. Probeer het morgen opnieuw.',
      optional: 'optioneel', choose: 'Maak een keuze', erequired: 'Vul dit veld in.', einvalid: 'Controleer dit veld.' }
  };
  var CSS = ':host{all:initial;display:block;font:16px/1.5 ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,Arial,sans-serif;color:#111827}' +
    '*{box-sizing:border-box}form,.ok{display:block;max-width:480px}h3{font-size:20px;margin:0 0 4px}p{margin:0 0 12px}.m{color:#4b5563}' +
    'label{display:block;font-weight:600;font-size:15px;margin:12px 0 6px}' +
    'input[type=text],input[type=email],input[type=tel],select,textarea{width:100%;font:inherit;font-size:16px;padding:12px 14px;border:1px solid #d1d5db;border-radius:10px;background:#fff;color:#111827}' +
    '.c{display:flex;gap:10px;align-items:flex-start;font-weight:400;font-size:14px;color:#374151}.c input{width:20px;height:20px;margin:2px 0 0;flex:none}' +
    'textarea{min-height:96px}.op{font-weight:400;color:#6b7280}' +
    '.hp{position:absolute;left:-10000px;width:1px;height:1px;overflow:hidden}' +
    '.b{display:flex;align-items:center;justify-content:center;width:100%;min-height:52px;margin-top:16px;padding:12px 18px;border:0;border-radius:12px;background:var(--b);color:var(--o);font:inherit;font-size:17px;font-weight:700;text-decoration:none;cursor:pointer}' +
    '.b.a{background:#fff;color:#111827;border:1px solid #d1d5db;font-weight:600;min-height:48px;margin-top:10px}.b[disabled]{opacity:.7;cursor:wait}' +
    ':focus-visible{outline:3px solid var(--b);outline-offset:2px}.e{color:#b91c1c;font-size:14px;margin:8px 0 0}';

  function h(tag, attrs, kids) {
    var el = document.createElement(tag);
    for (var k in attrs || {}) if (attrs[k] != null) el.setAttribute(k, attrs[k]);
    (kids || []).forEach(function (c) { el.append(c); });
    return el;
  }
  function when(iso, lang) {
    return new Intl.DateTimeFormat(lang === 'nl' ? 'nl-NL' : 'en-GB', { weekday: 'long', day: 'numeric', month: 'long',
      hour: '2-digit', minute: '2-digit', timeZoneName: 'short' }).format(new Date(iso));
  }
  function hexOk(c) { return /^#[0-9a-fA-F]{6}$/.test(c || ''); }
  function textOn(hex) { // black or white, whichever has more contrast
    var l = [1, 3, 5].map(function (i) { var v = parseInt(hex.substr(i, 2), 16) / 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); });
    var L = 0.2126 * l[0] + 0.7152 * l[1] + 0.0722 * l[2];
    return (L + 0.05) / 0.05 >= 1.05 / (L + 0.05) ? '#000' : '#fff';
  }

  // Where the visitor came from: the host page's utm_* and ref, and its referrer. Sent on load (page view) and on register.
  function source() {
    var q = new URLSearchParams(location.search), utm = {}, out = {};
    ['source', 'medium', 'campaign', 'content', 'term'].forEach(function (k) { var v = q.get('utm_' + k); if (v) utm[k] = v.slice(0, 200); });
    if (Object.keys(utm).length) out.utm = utm;
    var ref = q.get('ref');
    if (ref && /^[A-Za-z0-9_-]{1,64}$/.test(ref)) out.ref = ref;
    if (/^https?:\/\//.test(document.referrer)) out.referrer = document.referrer.slice(0, 500);
    return out;
  }
  function query(src) {
    var p = new URLSearchParams();
    for (var k in src.utm || {}) p.set('utm_' + k, src.utm[k]);
    if (src.ref) p.set('ref', src.ref);
    if (src.referrer) p.set('referrer', src.referrer);
    var s = p.toString();
    return s ? '?' + s : '';
  }

  function mount(el) {
    if (el.__wc) return;
    el.__wc = 1;
    var id = el.getAttribute('data-webinarclose-register'), key = el.getAttribute('data-key');
    var auth = { Authorization: 'Bearer ' + key };
    var root = el.attachShadow ? el.attachShadow({ mode: 'open' }) : el;
    fetch(base + '/public/v1/webinars/' + encodeURIComponent(id) + query(source()), { headers: auth })
      .then(function (r) { if (!r.ok) throw r.status; return r.json(); })
      .then(function (w) { render(el, root, w, auth); })
      .catch(function (e) { console.error('[webinarclose] could not load webinar ' + id + ' (' + e + '). Check data-key and allowed origins.'); });
  }

  function render(el, root, w, auth) {
    var lang = el.getAttribute('data-lang') || w.page.language || 'en', t = T[lang] || T.en;
    var color = hexOk(el.getAttribute('data-color')) ? el.getAttribute('data-color') : w.brand_color;
    var consent = el.getAttribute('data-consent') || w.page.consent_text;
    var redirect = el.getAttribute('data-redirect');
    var uid = 'wc' + Math.random().toString(36).slice(2, 8);
    var style = h('style');
    style.textContent = CSS + ':host{--b:' + color + ';--o:' + textOn(color) + '}';
    var err = h('p', { class: 'e', role: 'alert', hidden: '' });
    var name = h('input', { type: 'text', id: uid + 'n', name: 'name', autocomplete: 'name', required: '', maxlength: '200' });
    var email = h('input', { type: 'email', id: uid + 'e', name: 'email', autocomplete: 'email', inputmode: 'email', required: '', maxlength: '320' });
    var hp = h('input', { type: 'text', name: 'website', tabindex: '-1', autocomplete: 'off' });
    var box = consent ? h('input', { type: 'checkbox', name: 'consent' }) : null;
    var btn = h('button', { class: 'b', type: 'submit' }, [t.submit]);
    // Custom fields (page.fields, labels resolved by the server)
    var extra = (w.fields || []).map(function (f) {
      var fid = uid + 'f' + f.key, input;
      var attrs = { id: fid, name: f.key, required: f.required ? '' : null };
      if (f.type === 'textarea') input = h('textarea', Object.assign({ maxlength: '5000' }, attrs));
      else if (f.type === 'select') input = h('select', attrs, [h('option', { value: '' }, [t.choose])].concat(f.options.map(function (o) { return h('option', {}, [o]); })));
      else input = h('input', Object.assign({ type: f.type === 'checkbox' ? 'checkbox' : f.type, maxlength: f.type === 'checkbox' ? null : '500',
        inputmode: f.type === 'tel' ? 'tel' : f.type === 'email' ? 'email' : null, autocomplete: f.type === 'tel' ? 'tel' : f.key === 'company' ? 'organization' : null }, attrs));
      var text = [f.label].concat(f.required ? [] : [' ', h('span', { class: 'op' }, ['(' + t.optional + ')'])]);
      var label = f.type === 'checkbox' ? h('label', { class: 'c' }, [input, h('span', {}, text)]) : h('label', { for: fid }, text);
      return { f: f, input: input, nodes: f.type === 'checkbox' ? [label] : [label, input] };
    });
    var form = h('form', { novalidate: '' }, [
      h('h3', {}, [w.title]), h('p', { class: 'm' }, [when(w.starts_at, lang)]),
      h('label', { for: uid + 'n' }, [t.name]), name, h('label', { for: uid + 'e' }, [t.email]), email,
      h('div', {}, [].concat.apply([], extra.map(function (x) { return x.nodes; }))),
      box ? h('label', { class: 'c' }, [box, h('span', {}, [consent])]) : '',
      h('div', { class: 'hp', 'aria-hidden': 'true' }, [hp]), err, btn
    ]);
    root.append(style, form);

    function fail(msg, field) {
      err.textContent = msg; err.hidden = false;
      btn.disabled = false; btn.textContent = t.submit;
      if (field) { field.setAttribute('aria-invalid', 'true'); field.focus(); }
    }
    form.addEventListener('submit', function (ev) {
      ev.preventDefault();
      name.removeAttribute('aria-invalid'); email.removeAttribute('aria-invalid'); err.hidden = true;
      extra.forEach(function (x) { x.input.removeAttribute('aria-invalid'); });
      if (!name.value.trim()) return fail(t.ename, name);
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.value.trim())) return fail(t.eemail, email);
      var answers = {};
      for (var i = 0; i < extra.length; i++) {
        var x = extra[i], v = x.f.type === 'checkbox' ? x.input.checked : x.input.value.trim();
        if (x.f.required && !v) return fail(t.erequired, x.input);
        if (v !== '' && v !== false) answers[x.f.key] = v;
      }
      btn.disabled = true; btn.textContent = t.busy;
      fetch(base + '/public/v1/webinars/' + encodeURIComponent(w.id) + '/registrations', {
        method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, auth),
        body: JSON.stringify(Object.assign({ name: name.value.trim(), email: email.value.trim(), consent: box ? box.checked : undefined, website: hp.value,
          answers: extra.length ? answers : undefined }, source()))
      }).then(function (r) {
        return r.json().catch(function () { return {}; }).then(function (b) { return { s: r.status, b: b }; });
      }).then(function (res) {
        if (res.s === 429) return fail(res.b.error && res.b.error.code === 'daily_cap' ? t.ecap : t.erate);
        if (res.s === 409) return fail(t.eclosed);
        if (res.s === 400) {
          var bad = res.b.error && res.b.error.details && res.b.error.details.answers;
          var first = bad && extra.filter(function (x) { return bad[x.f.key]; })[0];
          return first ? fail(bad[first.f.key] === 'required' ? t.erequired : t.einvalid, first.input) : fail(t.eemail, email);
        }
        if (res.s === 202) {
          var sent = h('div', { class: 'ok', role: 'status', tabindex: '-1' }, [h('h3', {}, [t.done]), h('p', {}, [res.b.email_sent === false ? t.already : t.inbox])]);
          form.replaceWith(sent); sent.focus(); return;
        }
        if (res.s !== 201 || !res.b.token) return fail(t.efail);
        var r = res.b;
        el.dispatchEvent(new CustomEvent('webinarclose:registered', { bubbles: true, detail: r }));
        if (redirect && /^https?:\/\//.test(redirect)) {
          var u = new URL(redirect); u.searchParams.set('wc_token', r.token); location.href = u.href; return;
        }
        var ok = h('div', { class: 'ok', role: 'status', tabindex: '-1' }, [
          h('h3', {}, [t.done]), h('p', { class: 'm' }, [when(w.starts_at, lang)]), h('p', {}, [t.next]),
          h('a', { class: 'b', href: r.ics_url }, [t.ics]),
          h('a', { class: 'b a', href: r.google_calendar_url, target: '_blank', rel: 'noopener' }, [t.gcal]),
          h('a', { class: 'b a', href: r.join_url, target: '_blank', rel: 'noopener' }, [t.join])
        ].concat(r.next_step ? [h('a', { class: 'b', href: r.next_step.url, target: '_top' }, [r.next_step.label])] : []));
        form.replaceWith(ok); ok.focus();
      }).catch(function () { fail(t.efail); });
    });
  }

  function scan() { document.querySelectorAll('[data-webinarclose-register]').forEach(mount); }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', scan); else scan();
})();
