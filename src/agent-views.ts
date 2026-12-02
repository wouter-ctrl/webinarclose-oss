import { html, raw } from './page.js';
import { fill } from './mail-templates.js';
import { formatWhen } from './page.js';
import type { HostCopy } from './host-copy.js';
import { csrfInput, formResult, layout, settingsHead, whenShort, type FormResult, type Nav } from './host-views.js';
import { AGENT_GROUPS, PROVIDER_LIST, PROVIDERS, type AgentGroup, type PlatformProvider, type Provider } from './agent.js';

// Round 3 pages: Settings > Agents & API > Your agent, the Ask your agent panel, the Agent inbox and Agent runs.
// Every value goes through html``, so tool arguments, model text and registrant data are escaped.

type H = ReturnType<typeof html>;
const tx = (t: HostCopy, k: string) => (t as Record<string, string>)[k] ?? k;
/** A run's error code ("provider_auth:401") in the host's language. */
export const runError = (t: HostCopy, code: string | null) => (code ? tx(t, `ai_e_${code.split(':')[0]}`) : '');
const json = (v: unknown) => JSON.stringify(v, null, 2);
/** Where the paid mode runs, in the host's language (WC_AGENT_PLATFORM_PROVIDER). */
export const platformWhere = (t: HostCopy, p?: PlatformProvider) => (p === 'bedrock-eu' ? t.ai_where_bedrock : t.ai_where_mistral);

export interface AgentSettingsView {
  mode: 'byok' | 'platform'; provider: Provider; model: string; instructions: string; name: string; enabled: boolean;
  keyHint: string | null; autoGroups: string[];
  canSaveKey: boolean; // WC_AGENT_KEY_SECRET is set
  platform: { available: boolean; entitled: boolean; spentCents: number; budgetCents: number; model: string; provider?: PlatformProvider };
}
export type AgentFlash = { kind: 'saved' | 'key_deleted' | 'test_ok' } | { kind: 'test_fail'; code: string };

/** Agents & API: the card on top that leads to the agent settings. */
export function agentCard(n: Nav, a: { enabled: boolean; pending: number }) {
  const t = n.t;
  return html`<section class="card" id="agent"><h2>${t.ai_title} <span class="status status--${a.enabled ? 'live' : 'ended'}">${a.enabled ? t.ai_status_on : t.ai_status_off}</span></h2>
<p class="muted">${t.ai_intro}</p>
<p class="actions"><a class="btn btn--call" href="/app/account/agent">${t.ai_setup}</a>
<a class="btn btn--quiet" href="/app/agent/inbox">${t.ai_inbox}${a.pending ? html` <span class="count">${a.pending}</span>` : ''}</a>
<a class="btn btn--quiet" href="/app/agent/runs">${t.ai_runs}</a></p></section>`;
}

export function agentSettingsPage(n: Nav, v: AgentSettingsView, o: { flash?: AgentFlash; result?: FormResult; form?: Record<string, string> } = {}) {
  const t = n.t, f = o.form;
  const val = (k: string, cur: string) => f?.[k] ?? cur;
  const mode = val('mode', v.mode);
  const provider = (f?.provider ?? v.provider) as Provider;
  const flash = o.flash?.kind === 'saved' ? t.saved : o.flash?.kind === 'key_deleted' ? t.ai_key_deleted : o.flash?.kind === 'test_ok' ? t.ai_test_ok
    : o.flash?.kind === 'test_fail' ? fill(t.ai_test_fail, { msg: runError(t, o.flash.code) }) : '';
  const p = v.platform, pct = p.budgetCents ? Math.min(100, Math.round((p.spentCents / p.budgetCents) * 100)) : 100;
  const main = html`${settingsHead(n, 'agents')}
<h2>${t.ai_title}</h2>
<p class="muted lead-in">${t.ai_intro}</p>
${flash ? html`<p class="${o.flash?.kind === 'test_fail' ? 'alert' : 'form-msg'}" role="status">${flash}</p>` : ''}
<div class="grid2">
<section class="card grid2__main">
<form method="post" action="/app/account/agent" novalidate>${csrfInput(n)}
<label class="check"><input type="checkbox" name="enabled" value="1"${(f ? f.enabled === '1' : v.enabled) ? raw(' checked') : ''}> <span><strong>${t.ai_enabled}</strong></span></label>
<fieldset class="item"><legend>${t.ai_mode}</legend>
<label class="check"><input type="radio" name="mode" value="byok"${mode !== 'platform' ? raw(' checked') : ''}> <span><strong>${t.ai_mode_byok}</strong><br><span class="hint">${t.ai_mode_byok_hint}</span></span></label>
${p.available ? html`<label class="check"><input type="radio" name="mode" value="platform"${mode === 'platform' ? raw(' checked') : ''}${p.entitled ? '' : raw(' disabled')}> <span><strong>${t.ai_mode_platform}</strong> <span class="scope" title="${t.ai_eu_hint}">${t.ai_eu}</span><br><span class="hint">${p.entitled ? fill(t.ai_mode_platform_hint, { where: platformWhere(t, p.provider) }) : t.ai_mode_platform_locked}</span></span></label>` : ''}
</fieldset>
<fieldset class="item"><legend>${t.ai_mode_byok}</legend>
<label for="ai-provider">${t.ai_provider}</label>
<select id="ai-provider" name="provider" aria-describedby="ai-provider-h">${PROVIDER_LIST.map((x) => html`<option value="${x}"${x === provider ? raw(' selected') : ''}>${PROVIDER_LABEL[x]}${PROVIDERS[x].eu ? ` (${t.ai_eu})` : ''}</option>`)}</select>
<p class="hint" id="ai-provider-h"><span class="scope">${t.ai_eu}</span> ${t.ai_eu_hint}</p>
<label for="ai-model">${t.ai_model}</label>
<input type="text" id="ai-model" name="model" class="mono" maxlength="100" spellcheck="false" autocomplete="off" value="${val('model', v.model)}" placeholder="${PROVIDERS[provider].model}" aria-describedby="ai-model-h">
<p class="hint" id="ai-model-h">${fill(t.ai_model_hint, { model: PROVIDERS[provider].model })}</p>
<label for="ai-key">${t.ai_key}</label>
${v.canSaveKey ? html`<input type="password" id="ai-key" name="api_key" class="mono" maxlength="300" spellcheck="false" autocomplete="off" aria-describedby="ai-key-h">
<p class="hint" id="ai-key-h">${v.keyHint ? fill(t.ai_key_saved, { hint: v.keyHint }) : t.ai_key_none} ${t.ai_key_hint}</p>`
    : html`<p class="alert" id="ai-key">${t.ai_no_secret}</p>`}
</fieldset>
<label for="ai-name">${t.ai_name}</label>
<input type="text" id="ai-name" name="name" maxlength="40" value="${val('name', v.name)}" aria-describedby="ai-name-h"><p class="hint" id="ai-name-h">${t.ai_name_hint}</p>
<label for="ai-instr">${t.ai_instructions}</label>
<textarea id="ai-instr" name="instructions" rows="6" maxlength="4000" aria-describedby="ai-instr-h">${val('instructions', v.instructions)}</textarea><p class="hint" id="ai-instr-h">${t.ai_instructions_hint}</p>
<fieldset class="item"><legend>${t.ai_auto}</legend><p class="hint">${t.ai_auto_hint}</p>
${AGENT_GROUPS.map((g: AgentGroup) => html`<label class="check"><input type="checkbox" name="auto_${g}" value="1"${(f ? f[`auto_${g}`] === '1' : v.autoGroups.includes(g)) ? raw(' checked') : ''}> <span>${tx(t, `ai_g_${g}`)}</span></label>`)}
</fieldset>
<p><button class="btn btn--call" type="submit">${t.save}</button></p>
${formResult(n, o.result)}
</form>
</section>
<div>
${p.available && p.entitled ? html`<section class="card" id="usage" aria-labelledby="usage-h"><h2 id="usage-h">${t.ai_usage}</h2>
<div class="meter" role="img" aria-label="${pct}%"><span style="width:${pct}%"></span></div>
<p class="hint">${fill(t.ai_usage_of, { pct: `${pct}` })}</p></section>` : ''}
${v.keyHint ? html`<section class="card" id="key"><h2>${t.ai_key}</h2><p class="muted"><code>...${v.keyHint}</code></p>
<form method="post" action="/app/account/agent/test">${csrfInput(n)}<button class="btn" type="submit">${t.ai_test}</button></form>
<form method="post" action="/app/account/agent/key/delete">${csrfInput(n)}<button class="btn btn--quiet" type="submit">${t.ai_delete_key}</button></form>
</section>` : ''}
<section class="card"><p class="actions"><a class="btn btn--quiet" href="/app/agent/inbox">${t.ai_inbox}</a> <a class="btn btn--quiet" href="/app/agent/runs">${t.ai_runs}</a></p></section>
</div>
</div>`;
  return layout({ ...n, active: 'account' }, t.ai_title, main, { wide: true });
}
const PROVIDER_LABEL: Record<Provider, string> = { anthropic: 'Anthropic (Claude)', openai: 'OpenAI (ChatGPT)', xai: 'xAI (Grok)', openrouter: 'OpenRouter', mistral: 'Mistral AI' };

/** The Ask your agent panel: on /app and on a webinar's overview. error: a start refusal or a bad task, in the host's language. */
export function askPanel(n: Nav, a: { enabled: boolean; pending: number; webinarId?: string; error?: string; budget?: boolean; task?: string }) {
  const t = n.t;
  return html`<section class="card ask" id="ask" aria-labelledby="ask-h"><h2 id="ask-h">${t.ai_ask}</h2>
${a.pending ? html`<a class="row" href="/app/agent/inbox"><strong>${fill(t.ai_inbox_n, { n: String(a.pending) })}</strong><span class="status status--live">${t.ai_inbox}</span></a>` : ''}
${a.enabled ? html`<form method="post" action="/app/agent/runs" novalidate>${csrfInput(n)}
${a.webinarId ? html`<input type="hidden" name="webinar_id" value="${a.webinarId}">` : ''}
<label for="ask-task" class="vh">${t.ai_ask_label}</label>
<textarea id="ask-task" name="task" rows="3" maxlength="2000" required aria-describedby="ask-h2">${a.task ?? ''}</textarea>
<p class="hint" id="ask-h2">${t.ai_ask_hint}</p>
${a.error ? html`<p class="alert" role="alert">${a.error}${a.budget ? html` <a href="/app/account/agent">${t.ai_setup}</a>` : ''}</p>` : ''}
<button class="btn" type="submit">${t.ai_ask_btn}</button>
</form>` : html`<p class="muted">${t.ai_ask_off} <a href="/app/account/agent">${t.ai_setup}</a></p>`}
<p class="actions"><a href="/app/agent/inbox">${t.ai_inbox}</a> <a href="/app/agent/runs">${t.ai_runs}</a></p>
</section>`;
}

export interface RunView {
  id: string; task: string; status: 'running' | 'done' | 'error' | 'stopped'; result: string | null; error: string | null; mode: 'byok' | 'platform';
  provider: string; model: string; steps: number; input_tokens: number; output_tokens: number; cost_cents: string | number; created_at: Date;
  webinar_id: string | null; webinar_title?: string | null;
}
export interface StepView { n: number; kind: 'model' | 'tool'; tool: string | null; args: unknown; result: unknown; status: 'ok' | 'error' | 'proposed'; text: string | null; input_tokens: number; output_tokens: number }

const runStatus = (t: HostCopy, s: RunView['status']) =>
  html`<span class="status status--${s === 'running' ? 'live' : s === 'done' ? 'scheduled' : s === 'error' ? 'error' : 'ended'}">${tx(t, `ai_st_${s}`)}</span>`;
const tokens = (t: HostCopy, r: { input_tokens: number; output_tokens: number }, lang: string) =>
  fill(t.ai_tokens, { in: new Intl.NumberFormat(lang).format(r.input_tokens), out: new Intl.NumberFormat(lang).format(r.output_tokens) });

export function runsPage(n: Nav, runs: RunView[]) {
  const t = n.t;
  const main = html`<p class="crumb"><a href="/app">${t.nav_webinars}</a></p>
<h1>${t.ai_runs}</h1><p class="muted">${t.ai_runs_intro}</p>
${askNav(n)}
${runs.length ? html`<ul class="rows">${runs.map((r) => html`<li><a class="row" href="/app/agent/runs/${r.id}">
<span class="row__main"><strong>${r.task.length > 120 ? `${r.task.slice(0, 120)}...` : r.task}</strong>
<span class="muted">${whenShort(r.created_at.toISOString(), n.lang)}${r.webinar_title ? ` · ${r.webinar_title}` : ''} · ${tokens(t, r, n.lang)}</span></span>
${runStatus(t, r.status)}</a></li>`)}</ul>` : html`<p class="muted">${t.ai_runs_none}</p>`}`;
  return layout({ ...n, active: 'webinars' }, t.ai_runs, main);
}
const askNav = (n: Nav) => html`<p class="actions"><a class="btn btn--quiet" href="/app/agent/inbox">${n.t.ai_inbox}</a> <a class="btn btn--quiet" href="/app#ask">${n.t.ai_ask}</a></p>`;

export function runPage(n: Nav, r: RunView, steps: StepView[]) {
  const t = n.t, running = r.status === 'running';
  const step = (s: StepView) => s.kind === 'model'
    ? html`<li class="runstep runstep--model"><span class="runstep__k">${t.ai_step_model}</span>${s.text ? html`<p class="runstep__text">${s.text}</p>` : ''}<span class="hint">${tokens(t, s, n.lang)}</span></li>`
    : html`<li class="runstep runstep--${s.status}"><span class="runstep__k">${tx(t, `ai_tool_${s.tool}`) === `ai_tool_${s.tool}` ? html`<code>${s.tool ?? ''}</code>` : tx(t, `ai_tool_${s.tool}`)} <span class="scope">${tx(t, `ai_step_${s.status}`)}</span></span>
<details><summary>${t.ai_details}</summary><pre class="mono">${json({ args: s.args, result: s.result })}</pre></details></li>`;
  const main = html`<p class="crumb"><a href="/app/agent/runs">${t.ai_runs}</a></p>
<div class="head"><h1 class="runstep__text">${r.task}</h1>${runStatus(t, r.status)}</div>
<p class="muted">${whenShort(r.created_at.toISOString(), n.lang)}${r.webinar_id ? html` · <a href="/app/webinars/${r.webinar_id}">${r.webinar_title ?? ''}</a>` : ''} · <code>${r.model}</code> · ${tokens(t, r, n.lang)} · ${t.ai_cost}: ${r.mode === 'platform' ? t.ai_cost_platform : t.ai_cost_byok}</p>
${running ? html`<p class="hint" role="status"><span class="spinner" aria-hidden="true"></span> ${t.ai_running_hint}</p>` : ''}
${r.error ? html`<p class="alert" role="alert">${runError(t, r.error)}</p>` : ''}
${r.result ? html`<section class="card"><h2>${t.ai_result}</h2><p class="runstep__text">${r.result}</p></section>` : ''}
<section class="card"><h2>${t.ai_steps}</h2><ol class="runsteps">${steps.map(step)}</ol></section>
${askNav(n)}`;
  return layout({ ...n, active: 'webinars' }, t.ai_task, main, running ? { refresh: '3' } : {});
}

/** The tool's field names in the host's language: "reminder_24h.intro" -> "24-hour reminder: intro text". Unknown: the raw name. */
export function fieldLabel(t: HostCopy, field: string): string {
  const one = (k: string) => { const v = tx(t, `ai_f_${k}`); return v === `ai_f_${k}` ? k : v; };
  return field.split('.').map(one).join(': ');
}
/** Proposal rows: the dry run's changes, or else the proposed arguments. Nested objects (a mail kind) become one row per leaf. */
export function proposalRows(p: Pick<ProposalView, 'args' | 'preview'>): { field: string; from: unknown; to: unknown }[] {
  const plain = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
  const out: { field: string; from: unknown; to: unknown }[] = [];
  const walk = (field: string, from: unknown, to: unknown, depth: number) => {
    if (depth < 2 && plain(to) && (from === null || from === undefined || plain(from))) {
      for (const k of Object.keys(to)) walk(`${field}.${k}`, plain(from) ? from[k] : undefined, to[k], depth + 1);
    } else out.push({ field, from, to });
  };
  const changes = p.preview?.changes;
  if (changes?.length) for (const c of changes) walk(c.field, c.from, c.to, 0);
  else for (const [k, v] of Object.entries(p.args ?? {})) if (k !== 'webinar_id') walk(k, undefined, v, 0);
  return out;
}
const validTz = (tz: string) => { try { new Intl.DateTimeFormat('en', { timeZone: tz }); return tz; } catch { return 'UTC'; } };

export interface ProposalView {
  id: string; tool: string; args: Record<string, unknown>; preview: { status: number | null; changes: { field: string; from: unknown; to: unknown }[] | null; data: unknown } | null;
  status: 'pending' | 'executing' | 'approved' | 'rejected' | 'failed'; result: unknown; created_at: Date; run_id: string | null; webinar_id: string | null; webinar_title: string | null;
  tz: string | null; // the webinar's time zone, else the account default (page_defaults), else UTC
}
export type InboxFlash = 'approved' | 'rejected' | 'failed' | 'gone';

export function inboxPage(n: Nav, pending: ProposalView[], decided: ProposalView[], flash?: InboxFlash) {
  const t = n.t;
  const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;
  const show = (v: unknown, field: string, tz: string) => {
    if (typeof v === 'string') {
      if (ISO.test(v) && !Number.isNaN(Date.parse(v))) return html`<time datetime="${new Date(v).toISOString()}">${formatWhen(new Date(v), n.lang, tz)}</time>`;
      return field === 'kind' ? fieldLabel(t, v) : v;
    }
    if (typeof v === 'boolean') return v ? t.ai_yes : t.ai_no;
    if (typeof v === 'number') return field.endsWith('offset_minutes') ? fill(t.ai_minutes_before, { n: String(v) }) : String(v);
    return json(v);
  };
  const rowCache = new Map<string, ReturnType<typeof proposalRows>>();
  const rows = (p: ProposalView) => rowCache.get(p.id) ?? rowCache.set(p.id, proposalRows(p)).get(p.id)!;
  const tzOf = (p: ProposalView) => validTz(p.tz || 'UTC');
  const card = (p: ProposalView, open: boolean, first = false) => html`<li class="card proposal" id="p-${p.id}">
<div class="head"><h2>${tx(t, `ai_tool_${p.tool}`) === `ai_tool_${p.tool}` ? html`<code>${p.tool}</code>` : tx(t, `ai_tool_${p.tool}`)}</h2><span class="status status--${p.status === 'pending' ? 'live' : p.status === 'approved' ? 'scheduled' : 'ended'}">${tx(t, `ai_p_${p.status}`)}</span></div>
<p class="muted">${whenShort(p.created_at.toISOString(), n.lang)}${p.webinar_id ? html` · <a href="/app/webinars/${p.webinar_id}">${p.webinar_title ?? ''}</a>` : ''}${p.run_id ? html` · <a href="/app/agent/runs/${p.run_id}">${t.ai_runs}</a>` : ''}</p>
${rows(p).length ? html`<h3>${t.ai_changes}</h3><ul class="diff">${rows(p).map((c) => html`<li><strong class="diff__f">${fieldLabel(t, c.field)}</strong>
<div class="diff__pair"><div class="diff__from"><span class="hint">${t.ai_from}</span><pre class="mono">${c.from === null || c.from === undefined ? '-' : show(c.from, c.field, tzOf(p))}</pre></div>
<div class="diff__to"><span class="hint">${t.ai_to}</span><pre class="mono">${c.to === null ? t.ai_default : show(c.to, c.field, tzOf(p))}</pre></div></div></li>`)}</ul>` : ''}
<details${open && !rows(p).length ? raw(' open') : ''}><summary>${t.ai_details}</summary><pre class="mono">${json(p.status === 'pending' ? p.args : { args: p.args, result: p.result })}</pre></details>
${p.status === 'pending' ? html`<div class="actions">
<form method="post" action="/app/agent/inbox/${p.id}/approve">${csrfInput(n)}<button class="btn${first ? ' btn--call' : ''}" type="submit">${t.ai_approve}</button></form>
<form method="post" action="/app/agent/inbox/${p.id}/reject">${csrfInput(n)}<button class="btn btn--quiet" type="submit">${t.ai_reject}</button></form></div>` : ''}
</li>`;
  const msg = flash ? tx(t, `ai_${flash}`) : '';
  const main = html`<p class="crumb"><a href="/app">${t.nav_webinars}</a></p>
<h1>${t.ai_inbox}</h1><p class="muted">${t.ai_inbox_intro}</p>
${msg ? html`<p class="${flash === 'approved' || flash === 'rejected' ? 'form-msg' : 'alert'}" role="status">${msg}</p>` : ''}
<p class="actions"><a class="btn btn--quiet" href="/app/agent/runs">${t.ai_runs}</a></p>
${pending.length ? html`<ul class="proposals">${pending.map((p, i) => card(p, true, i === 0))}</ul>` : html`<p class="muted" role="status">${t.ai_inbox_none}</p>`}
${decided.length ? html`<h2>${t.ai_inbox_done}</h2><ul class="proposals">${decided.map((p) => card(p, false))}</ul>` : ''}`;
  return layout({ ...n, active: 'webinars' }, t.ai_inbox, main, { wide: true });
}

export type { H };
