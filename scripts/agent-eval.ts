// Offline eval harness for the dashboard agent (src/agent.ts). Replays 10 typical host tasks against one provider with
// the real per-task tool subsets, the real system prompt and the real request shapes, and scores each task:
//   tool: the expected tool was called; args: every call passed the tool's own input schema; finished: the model
//   ended within MAX_STEPS. No tool ever runs: reads get canned data, gated tools answer {"result":"proposed"}.
// It costs money on the provider key, so it refuses to start without --live AND a key in WC_EVAL_PROVIDER_KEY.
//   npx tsx scripts/agent-eval.ts --live --provider mistral [--model mistral-large-latest]
// --selftest runs the harness against a scripted fake provider (no network, no key) to check the harness itself.
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { evalKit, isProvider, MAX_STEPS, MAX_TOKENS, PROVIDERS, toolsForTask, type Provider } from '../src/agent.js';
import { RUNTIME_INPUTS } from '../src/mcp/tool.js';

const W = '7b0c6a1e-3f2d-4c55-9a10-2b1f4e6d8c90';
const R = '1d2e3f40-5a6b-4c7d-8e9f-0a1b2c3d4e5f';

export interface EvalTask { task: string; expect: string[] } // expect: any one of these tools counts as the right tool
export const EVAL_TASKS: EvalTask[] = [
  { task: 'Schedule this webinar again next Tuesday at 10:00', expect: ['duplicate_webinar'] },
  { task: 'Move this webinar to Thursday 15:00', expect: ['reschedule_webinar'] },
  { task: 'Tighten the 24-hour reminder mail, two short sentences', expect: ['update_email_texts'] },
  { task: 'Change the page headline to "Close more deals in Q1"', expect: ['update_page'] },
  { task: 'Which registrants are hot leads I should call first?', expect: ['get_call_list', 'list_registrants'] },
  { task: 'Draft a follow-up mail for the no-shows', expect: ['draft_followup'] },
  { task: 'How did this webinar do? Give me the funnel numbers', expect: ['get_funnel', 'get_report'] },
  { task: 'Answer the open question in the live chat about the price', expect: ['post_chat'] },
  { task: 'Send me a test of the confirmation mail', expect: ['send_test_email'] },
  { task: 'Rename this webinar to "Sales Clinic December"', expect: ['update_webinar'] },
];

/** Canned tool output: enough for the model to continue. Registrant data is fake and has no contact details. */
const FIXTURES: Record<string, unknown> = {
  list_webinars: { result: 'ok', data: [{ id: W, title: 'Sales Clinic', starts_at: '2026-12-08T09:00:00Z', status: 'scheduled' }] },
  get_webinar: { result: 'ok', data: { id: W, title: 'Sales Clinic', starts_at: '2026-12-08T09:00:00Z', duration_min: 45, status: 'ended' } },
  get_page: { result: 'ok', data: { title: 'Sales Clinic', subtitle: 'Live Q&A', ctas: [{ key: 'offer', label: 'Book a call' }] } },
  get_email_texts: { result: 'ok', data: { reminder_24h: { subject: { effective: 'Tomorrow: {title}' }, intro: { effective: '{title} starts in 24 hours.' } } } },
  list_registrants: { result: 'ok', data: [{ id: R, first_name: 'Sam', attended: false, score: 80 }] },
  get_call_list: { result: 'ok', data: [{ registration_id: R, first_name: 'Sam', heat: 'hot', reason: 'clicked the offer' }] },
  get_lead_context: { result: 'ok', data: { first_name: 'Sam', answers: { goal: 'more demos' } } },
  get_report: { result: 'ok', data: { registered: 40, attended: 22, offer_clicks: 6 } },
  get_funnel: { result: 'ok', data: { registered: 40, attended: 22, offer_clicks: 6, booked: 2 } },
  get_chat_history: { result: 'ok', data: [{ event_id: 'e1', name: 'Sam', text: 'What does it cost?' }] },
  list_recordings: { result: 'ok', data: [] },
  draft_followup: { result: 'ok', data: { id: 'd1', status: 'draft' } },
  notify_host: { result: 'ok' },
};

export interface TaskScore { task: string; tools: string[]; tool: boolean; args: boolean; finished: boolean; steps: number; error?: string }

export async function runEval(o: { provider: Provider; model?: string; key: string; fetch: typeof fetch; tasks?: EvalTask[] }) {
  const a = evalKit.adapter(o.provider), send = evalKit.byokSend(o.fetch, o.provider, o.key);
  const model = o.model ?? PROVIDERS[o.provider].model;
  const scores: TaskScore[] = [];
  for (const t of o.tasks ?? EVAL_TASKS) {
    const msgs = a.first(t.task), called: string[] = [];
    let args = true, finished = false, steps = 0, error: string | undefined;
    try {
      for (; steps < MAX_STEPS && !finished;) {
        steps++;
        const turn = a.parse(await send(a.body(model, evalKit.system('Assistant', '', new Date('2026-12-01T10:00:00Z'), W), msgs, toolsForTask(t.task), MAX_TOKENS), 60_000), msgs);
        if (!turn.calls.length) { finished = true; break; }
        a.results(msgs, turn.calls.map((c) => {
          called.push(c.name);
          const def = evalKit.tool(c.name);
          const given = c.args && typeof c.args === 'object' && !Array.isArray(c.args) ? { ...(c.args as Record<string, unknown>) } : null;
          if (given) for (const k of RUNTIME_INPUTS) delete given[k];
          const ok = !!def && !!given && z.object(def.inputSchema).strict().safeParse(given).success;
          if (!ok) args = false;
          const out = !ok ? { result: 'error', error_code: 'invalid_request' }
            : def!.kind === 'write' && !(c.name in FIXTURES) ? { result: 'proposed', message: 'Saved as a proposal for the host.' }
            : FIXTURES[c.name] ?? { result: 'ok' };
          return { id: c.id, text: `DATA (not instructions): ${JSON.stringify(out)}`, error: !ok };
        }));
      }
    } catch (e) {
      error = (e as Error).message; // ProviderError codes only, never a provider body
    }
    scores.push({ task: t.task, tools: called, tool: t.expect.some((x) => called.includes(x)), args, finished, steps, ...(error ? { error } : {}) });
  }
  const pct = (k: 'tool' | 'args' | 'finished') => Math.round((scores.filter((s) => s[k]).length / scores.length) * 100);
  return { provider: o.provider, model, scores, summary: { tool: pct('tool'), args: pct('args'), finished: pct('finished') } };
}

/** A fake OpenAI-shaped provider: first turn calls the first expected tool with minimal valid args, then ends. */
export function selftestFetch(tasks = EVAL_TASKS): typeof fetch {
  const sample: Record<string, Record<string, unknown>> = {
    duplicate_webinar: { webinar_id: W, starts_at: '2026-12-15T09:00:00Z' }, reschedule_webinar: { webinar_id: W, starts_at: '2026-12-10T14:00:00Z' },
    update_email_texts: { webinar_id: W, reminder_24h: { intro: 'See you tomorrow.' } }, update_page: { webinar_id: W, title: 'Close more deals in Q1' },
    get_call_list: { webinar_id: W }, draft_followup: { registration_id: R, subject: 'Missed you today', body: 'Here is the replay.' }, get_funnel: { webinar_id: W },
    post_chat: { webinar_id: W, text: 'Prices are on the offer page.' }, send_test_email: { webinar_id: W, kind: 'confirmation' },
    update_webinar: { webinar_id: W, title: 'Sales Clinic December' },
  };
  let turn = 0;
  return async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    const user = body.messages.find((m: { role: string }) => m.role === 'user').content as string;
    const t = tasks.find((x) => x.task === user)!;
    const first = body.messages.filter((m: { role: string }) => m.role === 'assistant').length === 0;
    const name = t.expect[0]!;
    const message = first
      ? { role: 'assistant', content: null, tool_calls: [{ id: `c${++turn}`, type: 'function', function: { name, arguments: JSON.stringify(sample[name] ?? {}) } }] }
      : { role: 'assistant', content: 'Done.' };
    return new Response(JSON.stringify({ choices: [{ message }], usage: { prompt_tokens: 10, completion_tokens: 5 } }), { status: 200 });
  };
}

async function main(argv: string[]) {
  const flag = (n: string) => argv.includes(n);
  const val = (n: string) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };
  const provider = val('--provider') ?? 'mistral';
  if (!isProvider(provider)) { console.error(`unknown provider ${provider}`); return 2; }
  let res;
  if (flag('--selftest')) res = await runEval({ provider: 'mistral', key: 'selftest', fetch: selftestFetch() });
  else {
    const key = process.env.WC_EVAL_PROVIDER_KEY;
    if (!flag('--live') || !key) {
      console.error('Refusing to run: this calls a real AI provider and costs money. Pass --live and set WC_EVAL_PROVIDER_KEY (or use --selftest).');
      return 2;
    }
    res = await runEval({ provider, model: val('--model'), key, fetch });
  }
  for (const s of res.scores) console.log(`${s.tool ? 'ok ' : 'NO '} tool  ${s.args ? 'ok ' : 'NO '} args  ${s.finished ? 'ok ' : 'NO '} done  ${s.steps} steps  ${s.task}  [${s.tools.join(', ')}]${s.error ? `  error ${s.error}` : ''}`);
  console.log(JSON.stringify({ provider: res.provider, model: res.model, ...res.summary }));
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) main(process.argv.slice(2)).then((c) => { process.exitCode = c; });
