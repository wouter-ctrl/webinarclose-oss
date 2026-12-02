// Webinarclose host app: forms that call /app/api/v1 (in-process /v1 for the session), search, page editor preview.
// Every state-changing call sends the CSRF token from <meta name="csrf-token">. No inline scripts anywhere.
(() => {
  const csrf = document.querySelector('meta[name="csrf-token"]')?.content || '';
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

  async function api(method, url, body) {
    const res = await fetch(url, {
      method, credentials: 'same-origin',
      headers: { 'X-CSRF-Token': csrf, Accept: 'application/json', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* html preview */ }
    return { ok: res.ok, status: res.status, json, text };
  }
  window.wcApi = api;

  /** "Request body is invalid" plus the field messages, as one readable line. */
  function errorText(json, fallback) {
    const e = json && json.error;
    if (!e) return fallback;
    const f = (e.details && e.details.fieldErrors) || {};
    const parts = Object.entries(f).map(([k, v]) => `${k}: ${[].concat(v).join(', ')}`);
    const form = (e.details && e.details.formErrors) || [];
    return [e.message, ...form, ...parts].filter(Boolean).join('. ');
  }
  window.wcErrorText = errorText;

  // datetime-local shows local time; the API wants ISO with offset.
  const pad = (n) => String(n).padStart(2, '0');
  const toLocalInput = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  $$('input[data-type="datetime"]').forEach((el) => {
    if (el.dataset.iso) el.value = toLocalInput(new Date(el.dataset.iso));
    else if (!el.value) { const d = new Date(Date.now() + 24 * 3600e3); d.setMinutes(0, 0, 0); el.value = toLocalInput(d); }
  });

  function serialize(form) {
    const out = {};
    $$('input[name], select[name], textarea[name]', form).forEach((el) => {
      if (el.name === '_csrf') return;
      const type = el.dataset.type;
      if (type === 'boolean') { out[el.name] = el.checked; return; }
      // Checkboxes sharing a name (webhook events): the checked values as an array.
      if (type === 'list') { out[el.name] = out[el.name] || []; if (el.checked) out[el.name].push(el.value); return; }
      const v = el.value.trim();
      if (el.hasAttribute('data-optional') && !v) return;
      if (type === 'number') out[el.name] = v === '' ? null : Number(v);
      else if (type === 'datetime') out[el.name] = v ? new Date(v).toISOString() : null;
      else if (type === 'lines') out[el.name] = v.split('\n').map((x) => x.trim()).filter(Boolean);
      else out[el.name] = v;
    });
    return out;
  }

  $$('form.api-form').forEach((form) => {
    const msg = form.querySelector('.form-msg');
    const btn = form.querySelector('button[type="submit"]');
    // An edit (PATCH) sends only the fields that changed since the page loaded or the last save: an untouched start
    // time is not cut to the minute, and an untouched max viewers above the plan cap does not block the save.
    const isEdit = form.dataset.api.startsWith('PATCH ');
    let saved = isEdit ? serialize(form) : null;
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const [method, url] = form.dataset.api.split(' ');
      const all = serialize(form);
      const body = isEdit ? Object.fromEntries(Object.entries(all).filter(([k, v]) => JSON.stringify(v) !== JSON.stringify(saved[k]))) : all;
      if (isEdit && !Object.keys(body).length) { msg.classList.remove('err'); msg.textContent = btn.dataset.saved || ''; return; }
      const label = btn.textContent;
      btn.disabled = true;
      if (btn.dataset.busy) btn.textContent = btn.dataset.busy;
      msg.textContent = ''; msg.classList.remove('err');
      try {
        const r = await api(method, url, body);
        if (!r.ok) { msg.textContent = errorText(r.json, document.documentElement.lang === 'nl' ? 'Er ging iets mis.' : 'Something went wrong.'); msg.classList.add('err'); return; }
        if (form.dataset.then) { location.href = form.dataset.then.replace('{id}', encodeURIComponent(r.json.id)); return; }
        if (form.dataset.showKey) {
          const box = document.querySelector(form.dataset.showKey);
          box.querySelector('input').value = r.json[form.dataset.keyField || 'api_key'];
          box.hidden = false;
          box.querySelector('input').select();
          form.reset();
          return;
        }
        if (isEdit) saved = all;
        if (form.hasAttribute('data-reload-on-save')) { location.reload(); return; }
        if (btn.dataset.saved) msg.textContent = btn.dataset.saved;
      } catch {
        msg.textContent = document.documentElement.lang === 'nl' ? 'Geen verbinding. Probeer het opnieuw.' : 'No connection. Please try again.';
        msg.classList.add('err');
      } finally {
        btn.disabled = false;
        btn.textContent = label;
      }
    });
  });

  // Single-action buttons (revoke a key, delete a webhook, send follow-ups): optional confirm, then reload to show the
  // new state. A button inside a no-JS form (send follow-ups) is handled here instead of submitting the form.
  $$('button[data-api]').forEach((b) => b.addEventListener('click', async (e) => {
    e.preventDefault();
    if (b.dataset.confirm && !window.confirm(b.dataset.confirm)) return;
    const [method, url] = b.dataset.api.split(' ');
    b.disabled = true;
    const r = await api(method, url).catch(() => ({ ok: false }));
    if (r.ok && b.dataset.thenSent) { location.href = `${b.dataset.thenSent}?sent=${Number(r.json.queued) || 0}&skipped=${Number(r.json.skipped) || 0}#call-list`; return; }
    if (r.ok && b.hasAttribute('data-reload')) location.reload();
    else b.disabled = false;
  }));

  // Follow-up drafts on the results page: save (PUT) or save and approve (PUT, then approve exactly that version)
  // through the proxy, in place. Without JS the same form posts to /app/webinars/:id/followups/:rid.
  const calls = document.getElementById('call-list');
  const fuCopy = calls ? JSON.parse(calls.dataset.copyFu || '{}') : {};
  const nl = document.documentElement.lang === 'nl';
  const approvedText = calls && calls.querySelector('[data-approved-text]');
  const sendBtn = calls && calls.querySelector('button[data-then-sent]');
  function recount() {
    if (!approvedText) return;
    const n = $$('[data-fu-st].fu-st--approved', calls).length;
    approvedText.textContent = n ? approvedText.dataset.ready.replace('{n}', String(n)) : approvedText.dataset.none;
    if (sendBtn) sendBtn.disabled = n === 0;
  }
  $$('form.fu-form').forEach((form) => {
    const msg = form.querySelector('.form-msg');
    const box = form.closest('.fu');
    const chip = box.querySelector('[data-fu-st]');
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const approve = !!(e.submitter && e.submitter.value === 'approve');
      const rid = encodeURIComponent(form.dataset.rid);
      const buttons = $$('button', form);
      buttons.forEach((x) => { x.disabled = true; });
      msg.textContent = ''; msg.classList.remove('err');
      try {
        let r = await api('PUT', `/app/api/v1/registrations/${rid}/followup`, { subject: form.elements.subject.value, body: form.elements.body.value });
        if (r.ok && approve) r = await api('POST', `/app/api/v1/registrations/${rid}/followup/approve`, { expected_updated_at: r.json.updated_at });
        if (!r.ok) {
          const code = r.json && r.json.error && r.json.error.code;
          msg.textContent = (code && fuCopy[`m_${code}`]) || errorText(r.json, nl ? 'Er ging iets mis.' : 'Something went wrong.');
          msg.classList.add('err');
          return;
        }
        chip.className = `fu-st fu-st--${r.json.status}`;
        chip.textContent = fuCopy[r.json.status] || r.json.status;
        const why = box.querySelector('.fu-why');
        if (why) why.hidden = true;
        msg.textContent = fuCopy[approve ? 'm_approved' : 'm_saved'] || '';
        recount();
      } catch {
        msg.textContent = nl ? 'Geen verbinding. Probeer het opnieuw.' : 'No connection. Please try again.';
        msg.classList.add('err');
      } finally {
        buttons.forEach((x) => { x.disabled = false; });
      }
    });
  });

  // Table search: rows carry a lowercase data-search string.
  $$('input[data-filter]').forEach((input) => {
    const rows = $$(input.dataset.filter);
    const empty = input.dataset.empty && document.querySelector(input.dataset.empty);
    input.addEventListener('input', () => {
      const q = input.value.trim().toLowerCase();
      let shown = 0;
      rows.forEach((r) => { const hit = !q || r.dataset.search.includes(q); r.hidden = !hit; if (hit) shown++; });
      if (empty) empty.hidden = shown > 0;
    });
  });

  // ---------- emails tab ----------
  // Per mail: save (PATCH /emails, empty = back to the default), preview (the real renderer, nothing saved), test to me.
  const mailEditor = document.getElementById('mail-editor');
  if (mailEditor) {
    const id = encodeURIComponent(mailEditor.dataset.id);
    const copy = JSON.parse(document.getElementById('mail-copy')?.textContent || '{}');
    const offline = nl ? 'Geen verbinding. Probeer het opnieuw.' : 'No connection. Please try again.';
    const mframe = mailEditor.querySelector('iframe');
    const merrors = mailEditor.querySelector('.errors');
    const subj = mailEditor.querySelector('[data-preview-subject]');
    const of = mailEditor.querySelector('[data-preview-of]');
    let lastField = null, mseq = 0, mtimer;
    const text = (f) => ({ subject: f.elements.subject.value, intro: f.elements.intro.value });
    async function mailPreview(f) {
      const mine = ++mseq;
      const r = await api('POST', `/app/webinars/${id}/emails/preview`, { kind: f.dataset.kind, ...text(f) }).catch(() => null);
      if (!r || mine !== mseq) return;
      $$('.mail-form', mailEditor).forEach((x) => x.classList.toggle('mail-form--on', x === f));
      of.textContent = (copy.preview_of || '{mail}').replace('{mail}', (copy.kinds || {})[f.dataset.kind] || f.dataset.kind);
      merrors.textContent = '';
      if (r.ok && r.json) { merrors.hidden = true; subj.textContent = r.json.subject; mframe.srcdoc = r.json.html; return; }
      const li = document.createElement('li');
      li.textContent = errorText(r.json, copy.error);
      merrors.append(li);
      merrors.hidden = false;
    }
    $$('.mail-form', mailEditor).forEach((f, i) => {
      const fmsg = f.querySelector('.form-msg');
      const say = (t, bad) => { fmsg.textContent = t; fmsg.classList.toggle('err', !!bad); };
      const test = f.querySelector('[data-mail-test]');
      const testOff = test.disabled; // mails off for this webinar: the server would send the test, but it says nothing useful
      f.addEventListener('focusin', (e) => { if (e.target.matches('input[name="subject"], textarea[name="intro"]')) lastField = e.target; });
      f.addEventListener('input', () => { clearTimeout(mtimer); mtimer = setTimeout(() => mailPreview(f), 400); });
      f.querySelector('[data-mail-preview]').addEventListener('click', () => {
        mailPreview(f);
        if (window.innerWidth < 900) document.getElementById('preview').scrollIntoView();
      });
      async function save(body) {
        const buttons = $$('button', f);
        buttons.forEach((b) => { b.disabled = true; });
        say('');
        try {
          const r = await api('PATCH', `/app/api/v1/webinars/${id}/emails`, { [f.dataset.kind]: body });
          if (!r.ok) { say(errorText(r.json, copy.error), true); return false; }
          say(copy.saved || '');
          return true;
        } catch { say(offline, true); return false; } finally {
          buttons.forEach((b) => { b.disabled = b === test && testOff; });
        }
      }
      // On/off and timing (reminders: minutes before the start). Not sent when the fieldset is disabled (webinar started).
      const UNIT = { minutes: 1, hours: 60, days: 1440 };
      const timing = () => {
        const fs = f.querySelector('fieldset.timing');
        if (!fs || fs.disabled) return {};
        const out = {};
        const on = fs.querySelector('[data-timing="enabled"]');
        if (on) out.enabled = on.checked;
        const amt = fs.querySelector('[data-timing="amount"]'), unit = fs.querySelector('[data-timing="unit"]');
        if (amt) out.offset_minutes = -Math.round(Number(amt.value) * (UNIT[unit.value] || 1));
        return out;
      };
      const timing0 = JSON.stringify(timing());
      f.addEventListener('submit', async (e) => {
        e.preventDefault();
        const t = text(f);
        const tm = timing();
        // A new time changes the "sent ... before" line and the default text: reload to show them.
        // Timing only when it changed: a text save never touches queued reminders.
        const moved = JSON.stringify(tm) !== timing0;
        if (await save({ subject: t.subject.trim() ? t.subject : null, intro: t.intro.trim() ? t.intro : null, ...(moved ? tm : {}) }) && moved) location.reload();
      });
      const reset = f.querySelector('[data-mail-reset]');
      if (reset) reset.addEventListener('click', async () => {
        if (await save({ subject: null, intro: null })) location.reload(); // the texts only; timing stays as set
      });
      test.addEventListener('click', async () => {
        test.disabled = true;
        say('');
        try {
          const r = await api('POST', `/app/api/v1/webinars/${id}/emails/test`, { kind: f.dataset.kind });
          if (r.ok) say((copy.test_sent || '').replace('{to}', r.json.to));
          else say(copy[r.json && r.json.error && r.json.error.code] || errorText(r.json, copy.error), true);
        } catch { say(offline, true); } finally { test.disabled = testOff; }
      });
      if (i === 0) mailPreview(f);
    });
    // Merge field chips: insert at the cursor of the last field used (the first subject when none yet).
    $$('[data-merge]', mailEditor).forEach((b) => b.addEventListener('click', () => {
      const el = lastField || mailEditor.querySelector('.mail-form input[name="subject"]');
      const at = el.selectionStart ?? el.value.length;
      el.value = el.value.slice(0, at) + b.dataset.merge + el.value.slice(el.selectionEnd ?? at);
      el.focus();
      el.setSelectionRange(at + b.dataset.merge.length, at + b.dataset.merge.length);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    }));
  }

  // ---------- page editor ----------
  const editor = document.getElementById('page-editor');
  if (!editor) return;
  const form = editor.querySelector('form');
  const frame = editor.querySelector('iframe');
  const errors = editor.querySelector('.errors');
  const msg = form.querySelector('.form-msg');
  const lines = (s) => s.split('\n').map((x) => x.trim()).filter(Boolean);
  // Empty means UTC on the server, while the app header shows browser-local times: start from the browser's zone,
  // so the preview (which sends this field) and the header agree. Saved with the rest of the page.
  const tz = form.querySelector('[data-page="timezone"]');
  if (tz && !tz.value) { try { tz.value = Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch { /* stays empty = UTC */ } }

  // Repeatable rows (hosts, faq, fields, ctas): add from the <template>, remove per row.
  $$('[data-list]', editor).forEach((list) => {
    const rows = list.querySelector('.list__rows');
    list.querySelector('[data-add]').addEventListener('click', () => {
      rows.append(list.querySelector('template').content.cloneNode(true));
      changed();
    });
    list.addEventListener('click', (e) => {
      if (e.target.matches('[data-remove]')) { e.target.closest('.item').remove(); changed(); }
    });
  });

  /** The PATCH /page body: every field, null where empty (null removes it). */
  function collect() {
    const body = {};
    $$('[data-page]', form).forEach((el) => {
      const k = el.dataset.page;
      if (el.type === 'checkbox') body[k] = el.checked;
      else if (el.hasAttribute('data-lines')) { const l = lines(el.value); body[k] = l.length ? l : null; }
      else body[k] = el.value.trim() || null;
    });
    if (body.slug === null) delete body.slug;
    const row = (item) => {
      const o = {};
      $$('[data-k]', item).forEach((el) => {
        const k = el.dataset.k;
        if (el.type === 'checkbox') { if (el.checked) o[k] = true; }
        else if (el.hasAttribute('data-lines')) { const l = lines(el.value); if (l.length) o[k] = l; }
        else if (el.value.trim()) o[k] = el.value.trim();
      });
      return o;
    };
    $$('[data-list]', form).forEach((list) => {
      let items = $$('.list__rows > .item', list).map(row).filter((o) => Object.keys(o).length);
      if (list.dataset.list === 'fields') items = items.map((f) => { if (f.type === 'text') delete f.type; if (f.type !== 'select') delete f.options; return f; });
      body[list.dataset.list] = items.length ? items : null;
    });
    return body;
  }

  function showErrors(json) {
    errors.textContent = '';
    if (!json) { errors.hidden = true; return; }
    const li = document.createElement('li');
    li.textContent = errorText(json, editor.dataset.error);
    errors.append(li);
    errors.hidden = false;
  }

  let timer, seq = 0;
  async function preview() {
    const mine = ++seq;
    const body = collect();
    delete body.slug;
    const r = await api('POST', `/app/webinars/${editor.dataset.id}/preview`, body).catch(() => null);
    if (!r || mine !== seq) return;
    if (r.ok) { showErrors(null); frame.srcdoc = r.text; } else showErrors(r.json);
  }
  function changed() { clearTimeout(timer); timer = setTimeout(preview, 400); }
  form.addEventListener('input', changed);
  form.addEventListener('change', changed);
  preview();

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    msg.textContent = editor.dataset.saving; msg.classList.remove('err');
    const r = await api('PATCH', `/app/api/v1/webinars/${editor.dataset.id}/page`, collect()).catch(() => null);
    if (r && r.ok) { msg.textContent = editor.dataset.saved; showErrors(null); }
    else { msg.textContent = errorText(r && r.json, editor.dataset.error); msg.classList.add('err'); }
  });
})();
