import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';

// public/assets/chat.js against a tiny fake DOM (no jsdom), like test/player.test.ts: server-relayed chat, only
// server-sent data accepted, AI assistant badge, escaping, pinned bar, host notices, send and hide via fetch.
const SRC = readFileSync('public/assets/chat.js', 'utf8');
const RoomEvent = { DataReceived: 'dr' };

class El {
  children: El[] = []; attrs: Record<string, string> = {}; parentNode: El | null = null; named: Record<string, El> = {};
  innerHTML = ''; className = ''; hidden = false; textContent = ''; value = ''; disabled = true; scrollTop = 0; scrollHeight = 0;
  dataset: Record<string, string> = {}; listeners: Record<string, (e: unknown) => void> = {};
  setAttribute(k: string, v: string) { this.attrs[k] = String(v); }
  getAttribute(k: string) { return this.attrs[k] ?? null; }
  appendChild(c: El) { c.parentNode = this; this.children.push(c); return c; }
  removeChild(c: El) { this.children = this.children.filter((x) => x !== c); c.parentNode = null; }
  get firstChild() { return this.children[0]; }
  querySelector(q: string): El | null {
    const m = q.match(/^\[data-key="(.*)"\]$/);
    if (m) return this.children.find((c) => c.attrs['data-key'] === m[1]!.replace(/\\(.)/g, '$1')) ?? null;
    return this.named[q] ?? null;
  }
  addEventListener(ev: string, f: (e: unknown) => void) { this.listeners[ev] = f; }
}

type Chat = {
  parseServer: (p: unknown) => any; parseNotice: (p: unknown) => any; messageHtml: (m: Record<string, unknown>, o: Record<string, unknown>) => string;
  attach: (room: unknown, el: unknown, opts: Record<string, unknown>) => { enable(): void; load(m: unknown[]): void; pin(p: unknown): void };
};
function load() {
  const ctx: Record<string, unknown> = { TextEncoder, TextDecoder, ArrayBuffer, setTimeout: (f: () => void) => f(), document: { createElement: () => new El() } };
  runInNewContext(SRC, ctx);
  return ctx.WcChat as Chat;
}
const plain = (v: unknown) => JSON.parse(JSON.stringify(v)) as unknown;
const bytes = (o: unknown) => new TextEncoder().encode(JSON.stringify(o));

/** A chat panel like chatPanel() renders, wired to a fake room. */
function panel(o: { isHost?: boolean; token?: string; onNotice?: (n: unknown) => void; responses?: { status: number; body?: unknown }[]; wrapToken?: string } = {}) {
  const chat = load();
  const el = new El(), list = new El(), form = new El(), note = new El(), input = new El(), button = new El(), empty = new El(), pin = new El(), pinBody = new El();
  el.dataset = { wait: 'WAIT', hide: 'Hide', host: 'Host', ai: 'AI assistant', error: 'ERROR', closed: 'CLOSED' };
  el.named = { '.chat-list': list, '.chat-form': form, '.chat-note': note, '.chat-empty': empty, '.chat-pin': pin };
  form.named = { input, button };
  pin.named = { '.pin-body': pinBody };
  pin.hidden = true;
  if (o.wrapToken) { const studio = new El(); studio.setAttribute('data-token', o.wrapToken); el.parentNode = studio; }
  const calls: { url: string; init: { method: string; headers: Record<string, string>; body?: string } }[] = [];
  const responses = [...(o.responses ?? [])];
  const fetch = async (url: string, init: never) => {
    calls.push({ url, init });
    const r = responses.shift() ?? { status: 201, body: {} };
    return { ok: r.status < 300, status: r.status, json: async () => r.body };
  };
  let handler: ((...a: unknown[]) => void) | undefined;
  const room = { on: (ev: string, f: (...a: unknown[]) => void) => { if (ev === RoomEvent.DataReceived) handler = f; } };
  const api = chat.attach(room, el, { RoomEvent, isHost: o.isHost, token: o.token, onNotice: o.onNotice, fetch });
  const data = (topic: string, payload: unknown, participant?: unknown) => handler!(bytes(payload), participant, 0, topic);
  const submit = async (text: string) => { input.value = text; form.listeners.submit!({ preventDefault() {} }); await new Promise((r) => setTimeout(r, 0)); };
  return { chat, el, list, note, input, pin, pinBody, empty, calls, api, data, submit };
}
const msg = (id: string, role = 'viewer', extra: Record<string, unknown> = {}) => ({ t: 'msg', id, text: `text ${id}`, name: `Name ${id}`, role, at: '2026-12-01T15:00:00Z', ...extra });

describe('chat.js parseServer / parseNotice', () => {
  const chat = load();
  it('accepts server chat payloads: msg, pin, hide, unpin', () => {
    expect(plain(chat.parseServer(bytes(msg('12', 'assistant'))))).toEqual({ t: 'msg', id: '12', text: 'text 12', name: 'Name 12', role: 'assistant' });
    expect(plain(chat.parseServer(JSON.stringify({ t: 'pin', id: '7', text: 'x', name: 'Bo', role: 'host' })))).toEqual({ t: 'pin', id: '7', text: 'x', name: 'Bo', role: 'host' });
    expect(plain(chat.parseServer({ t: 'hide', id: '7' }))).toEqual({ t: 'hide', id: '7' });
    expect(plain(chat.parseServer({ t: 'unpin' }))).toEqual({ t: 'unpin' });
  });
  it('rejects unknown roles, non-numeric ids, over-long text and junk', () => {
    for (const p of [msg('1', 'admin'), msg('abc'), msg('1', 'viewer', { text: 'a'.repeat(501) }), msg('1', 'viewer', { text: ' \u0000 ' }), { t: 'hide', key: 'x' }, { t: 'other' }, 'nope', null]) {
      expect(chat.parseServer(typeof p === 'string' ? p : bytes(p))).toBeNull();
    }
  });
  it('cleans the name: no control or bidi characters, one line, max 80; empty becomes viewer', () => {
    expect(chat.parseServer(bytes(msg('1', 'viewer', { name: ' Ann‮\n de Vries ' }))).name).toBe('Ann de Vries');
    expect(chat.parseServer(bytes(msg('1', 'viewer', { name: 'x'.repeat(200) }))).name).toHaveLength(80);
    expect(chat.parseServer(bytes(msg('1', 'viewer', { name: '' }))).name).toBe('viewer');
  });
  it('parses host notices', () => {
    expect(plain(chat.parseNotice(bytes({ t: 'notice', id: '5', text: 'Show the offer', level: 'warning', from: 'Robin' })))).toEqual({ id: '5', text: 'Show the offer', level: 'warning', from: 'Robin' });
    expect(chat.parseNotice(bytes({ t: 'notice', id: '5', text: 'a'.repeat(301) }))).toBeNull();
    expect(chat.parseNotice(bytes({ t: 'msg', id: '5', text: 'x' }))).toBeNull();
  });
  it('messageHtml: assistant gets the AI assistant badge, host the host badge, everything escaped', () => {
    const ai = chat.messageHtml({ key: '1', name: '<b>Robin</b>', text: '<img src=x onerror=alert(1)>', role: 'assistant' }, { aiLabel: 'AI-assistent' });
    expect(ai).toContain('<span class="badge ai">AI-assistent</span>');
    expect(ai).not.toMatch(/<img|<b>/);
    expect(chat.messageHtml({ key: '1', name: 'H', text: 't', role: 'host' }, { hostLabel: 'Host' })).toContain('<span class="badge">Host</span>');
    expect(chat.messageHtml({ key: '1', name: 'V', text: 't', role: 'viewer' }, {})).not.toContain('badge');
    expect(chat.messageHtml({ key: '1', name: 'V', text: 't', host: true }, {})).toContain('class="badge"'); // first-version shape
  });
});

describe('chat.js attach', () => {
  it('shows server-sent messages; ignores anything a participant publishes (a viewer cannot forge the assistant)', () => {
    const p = panel();
    p.data('chat', msg('10', 'assistant'), { identity: 'viewer:evil', name: 'Robin' });
    expect(p.list.children).toHaveLength(0);
    p.data('chat', msg('10', 'assistant', { name: '<i>Robin</i>' }));
    p.data('chat', msg('10', 'assistant')); // same id twice: shown once
    p.data('chat', msg('11', 'viewer'));
    expect(p.list.children).toHaveLength(2);
    const [ai, viewer] = p.list.children;
    expect(ai!.className).toBe('assistant');
    expect(ai!.innerHTML).toContain('<span class="badge ai">AI assistant</span>');
    expect(ai!.innerHTML).toContain('&lt;i&gt;Robin&lt;/i&gt;');
    expect(viewer!.className).toBe('');
    expect(p.empty.hidden).toBe(true);
    p.data('chat', { t: 'hide', id: '11' });
    expect(p.list.children.map((c) => c.attrs['data-key'])).toEqual(['10']);
    p.data('offer', msg('12')); // other topics are not chat
    expect(p.list.children).toHaveLength(1);
  });

  it('pinned bar: pin shows it with the badge, unpin hides it; participant-sent pins are ignored', () => {
    const p = panel();
    p.data('chat', { t: 'pin', id: '3', text: 'Read this', name: 'Robin', role: 'assistant' }, { identity: 'viewer:x' });
    expect(p.pin.hidden).toBe(true);
    p.data('chat', { t: 'pin', id: '3', text: 'Read this', name: 'Robin', role: 'assistant' });
    expect(p.pin.hidden).toBe(false);
    expect(p.pinBody.innerHTML).toContain('AI assistant');
    expect(p.pinBody.innerHTML).not.toContain('data-hide');
    expect(p.pin.attrs['data-role'], 'pinned bar carries the role so the AI tint applies').toBe('assistant');
    p.data('chat', { t: 'pin', id: '4', text: 'Hi', name: 'Bo', role: 'host' });
    expect(p.pin.attrs['data-role']).toBe('host');
    p.data('chat', { t: 'unpin' });
    expect(p.pin.hidden).toBe(true);
    expect(p.pin.attrs['data-role']).toBe('');
  });

  it('a scrolled list is marked, so its top edge fades instead of showing a cut-off line under the pinned bar', () => {
    const p = panel();
    p.api.load([msg('1'), msg('2')]);
    expect(p.list.attrs['data-scrolled'], 'everything fits: no fade').toBe('0');
    p.list.scrollHeight = 900;
    p.api.load([msg('3')]); // a new message scrolls to the bottom
    expect(p.list.attrs['data-scrolled']).toBe('1');
    p.list.scrollTop = 0;
    p.list.listeners.scroll!({});
    expect(p.list.attrs['data-scrolled'], 'scrolled back to the first message').toBe('0');
  });

  it('load() and pin() take the state from GET /live/state', () => {
    const p = panel();
    p.api.load([msg('1'), msg('2', 'assistant'), { t: 'msg', id: 'bad' }]);
    expect(p.list.children.map((c) => c.attrs['data-key'])).toEqual(['1', '2']);
    p.api.pin({ t: 'pin', id: '2', text: 'x', name: 'R', role: 'assistant' });
    expect(p.pin.hidden).toBe(false);
    p.api.pin(null);
    expect(p.pin.hidden).toBe(true);
  });

  it('host notices go to onNotice for hosts only, and only when server-sent', () => {
    const got: unknown[] = [];
    const host = panel({ isHost: true, onNotice: (n) => got.push(plain(n)) });
    host.data('notice', { t: 'notice', id: '9', text: 'Pricing questions', level: 'info', from: 'Robin' }, { identity: 'viewer:x' });
    host.data('notice', { t: 'notice', id: '9', text: 'Pricing questions', level: 'info', from: 'Robin' });
    expect(got).toEqual([{ id: '9', text: 'Pricing questions', level: 'info', from: 'Robin' }]);
    const seen: unknown[] = [];
    const viewer = panel({ onNotice: (n) => seen.push(n) });
    viewer.data('notice', { t: 'notice', id: '9', text: 'x', level: 'info', from: 'R' });
    expect(seen).toEqual([]);
  });

  it('send: POST /live/chat with the LiveKit token as Bearer; the answer is shown; a second send within 2 s waits', async () => {
    const p = panel({ token: 'lk.jwt', responses: [{ status: 201, body: { id: 44, client_id: 'x', text: 'Hello', name: 'Ann', role: 'viewer' } }] });
    await p.submit('  Hello\u0007 ');
    expect(p.calls[0]!.url).toBe('/live/chat');
    expect(p.calls[0]!.init.method).toBe('POST');
    expect(p.calls[0]!.init.headers.Authorization).toBe('Bearer lk.jwt');
    const body = JSON.parse(p.calls[0]!.init.body!);
    expect(body.text).toBe('Hello');
    expect(body.id).toMatch(/^[a-z0-9]{12}$/);
    expect(p.list.children.map((c) => c.attrs['data-key'])).toEqual(['44']);
    expect(p.input.value).toBe('');
    await p.submit('again'); // within 2 s of the last send: refused on the client
    expect(p.note.textContent).toBe('WAIT');
    expect(p.calls).toHaveLength(1);
  });

  it('server answers map to notes (429 wait, 409 closed, other error) and the studio token comes from an ancestor', async () => {
    for (const [status, note] of [[429, 'WAIT'], [409, 'CLOSED'], [502, 'ERROR']] as const) {
      const p = panel({ wrapToken: 'studio.jwt', responses: [{ status }] });
      await p.submit('hi');
      expect(p.calls[0]!.init.headers.Authorization).toBe('Bearer studio.jwt');
      expect(p.note.textContent).toBe(note);
      expect(p.list.children).toHaveLength(0);
    }
  });

  it('host hide button: POST /live/chat/:id/hide, removes the message when it worked', async () => {
    const p = panel({ isHost: true, token: 'host.jwt', responses: [{ status: 200, body: { id: 5, hidden: true } }] });
    p.data('chat', msg('5'));
    expect(p.list.children[0]!.innerHTML).toContain('data-hide="5"');
    p.list.listeners.click!({ target: { getAttribute: (k: string) => (k === 'data-hide' ? '5' : null) } });
    await new Promise((r) => setTimeout(r, 0));
    expect(p.calls[0]).toMatchObject({ url: '/live/chat/5/hide', init: { method: 'POST', headers: { Authorization: 'Bearer host.jwt' } } });
    expect(p.list.children).toHaveLength(0);
    const v = panel();
    v.data('chat', msg('5'));
    expect(v.list.children[0]!.innerHTML).not.toContain('data-hide');
  });
});
