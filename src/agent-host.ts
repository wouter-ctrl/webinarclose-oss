import type { Context, Hono } from 'hono';
import type { Config } from './app.js';
import { UUID } from './app.js';
import type { Sql } from './db.js';
import type { Env } from './http.js';
import type { Session } from './session.js';
import { limiter } from './embed.js';
import type { ApiWebinar, Nav } from './host-views.js';
import {
  agentOf, approveProposal, isProvider, MODEL_RE, monthlyBudget, platformAvailable, platformModel, PROVIDERS, rejectProposal,
  sealProviderKey, spentThisMonth, sweepStale, startRun, testProviderKey, unsealProviderKey, AGENT_GROUPS, type AgentDeps, type Provider, type StartRefusal,
} from './agent.js';
import {
  agentSettingsPage, askPanel, inboxPage, runPage, runsPage, type AgentFlash, type InboxFlash, type ProposalView, type RunView, type StepView,
} from './agent-views.js';

/** What the agent routes borrow from registerHostApp (src/host.ts). */
export interface HostKit {
  sql: Sql; cfg: Config; now: () => Date; fetch: typeof fetch;
  guard: (c: Context) => Promise<Session | Response>;
  nav: (c: Context, s?: Session) => Nav;
  page: (c: Context, body: string, status?: 200 | 400 | 403 | 404 | 409) => Response | Promise<Response>;
  notFound: (c: Context, s?: Session) => Response | Promise<Response>;
  webinarOf: (s: Session, id: string) => Promise<ApiWebinar | undefined>;
}

const REFUSALS: readonly StartRefusal[] = ['off', 'no_secret', 'not_entitled', 'platform_unavailable', 'budget_reached', 'busy', 'daily_cap'];
const API_KEY = /^\S{20,300}$/;
const CODE = /^[a-z_]{1,40}(:\d{3})?$/;

export const pendingCount = async (sql: Sql, tenantId: string) =>
  (await sql<{ n: number }[]>`select count(*)::int as n from agent_proposals where tenant_id = ${tenantId} and status = 'pending'`)[0]!.n;

/** The Ask your agent panel for /app (no webinar) or a webinar's overview. agent_error in the query: a refused start. */
export async function askPanelFor(k: HostKit, c: Context, s: Session, webinarId?: string) {
  const a = await agentOf(k.sql, s.tenantId);
  const code = c.req.query('agent_error');
  const n = k.nav(c, s);
  const error = code === 'task' ? n.t.ai_r_task : code && (REFUSALS as readonly string[]).includes(code) ? (n.t as Record<string, string>)[`ai_r_${code}`] : undefined;
  return askPanel(n, { enabled: !!a?.enabled, pending: await pendingCount(k.sql, s.tenantId), webinarId, error, budget: code === 'budget_reached' });
}

const TEST_MAX = 10;

export function registerAgentHost(app: Hono<Env>, k: HostKit) {
  const testLimit = limiter(TEST_MAX, 60 * 60_000);
  const { sql, cfg } = k;
  const deps = (): AgentDeps => ({ sql, app, cfg, fetch: k.fetch, now: k.now });
  const formStrings = async (c: Context) => Object.fromEntries(Object.entries(await c.req.parseBody()).flatMap(([x, v]) => (typeof v === 'string' && x !== '_csrf' ? [[x, v]] : [])));

  const settingsView = async (s: Session) => {
    const [a, [t]] = await Promise.all([agentOf(sql, s.tenantId), sql<{ assistant_name: string | null; agent_plan: string; paid_at: Date | null; agent_addon_since: Date | null }[]>`
      select assistant_name, agent_plan, paid_at, agent_addon_since from tenants where id = ${s.tenantId}`]);
    const provider: Provider = a?.provider ?? 'anthropic';
    return {
      mode: a?.mode ?? 'byok', provider, model: a?.model ?? PROVIDERS[provider].model, instructions: a?.instructions ?? '', name: t?.assistant_name ?? '',
      enabled: !!a?.enabled, keyHint: a?.key_hint ?? null, autoGroups: a?.auto_groups ?? [], canSaveKey: !!cfg.agent?.keySecret,
      platform: {
        available: platformAvailable(cfg.agent), entitled: t?.agent_plan === 'included', model: platformModel(cfg.agent), provider: cfg.agent?.platformProvider,
        spentCents: await spentThisMonth(sql, s.tenantId, k.now()), budgetCents: monthlyBudget(cfg.agent, t?.paid_at, k.now(), t?.agent_addon_since),
      },
    } as const;
  };

  // ---------- Settings > Agents & API > Your agent ----------
  app.get('/app/account/agent', async (c) => {
    const s = await k.guard(c);
    if (s instanceof Response) return s;
    const test = c.req.query('test');
    const flash: AgentFlash | undefined = c.req.query('saved') === '1' ? { kind: 'saved' } : c.req.query('deleted') === '1' ? { kind: 'key_deleted' }
      : test === 'ok' ? { kind: 'test_ok' } : test && CODE.test(test) ? { kind: 'test_fail', code: test } : undefined;
    return k.page(c, agentSettingsPage(k.nav(c, s), await settingsView(s), { flash }));
  });

  app.post('/app/account/agent', async (c) => {
    const s = await k.guard(c);
    if (s instanceof Response) return s;
    const n = k.nav(c, s), t = n.t;
    const f = await formStrings(c);
    const v = await settingsView(s);
    const cur = await agentOf(sql, s.tenantId);
    const errors: string[] = [];
    const mode = f.mode === 'platform' ? 'platform' : 'byok';
    if (mode === 'platform' && !(v.platform.available && v.platform.entitled)) errors.push(t.ai_mode_platform_locked);
    const provider = isProvider(f.provider) ? f.provider : undefined;
    if (!provider) errors.push(t.ai_err_model);
    const model = (f.model ?? '').trim() || (provider ? PROVIDERS[provider].model : '');
    if (!MODEL_RE.test(model)) errors.push(t.ai_err_model);
    const name = (f.name ?? '').trim();
    if (name.length > 40) errors.push(t.ai_err_name);
    const instructions = (f.instructions ?? '').replace(/\r\n/g, '\n');
    if (instructions.length > 4000) errors.push(t.ai_err_long);
    const newKey = (f.api_key ?? '').trim();
    let sealed = cur?.key_sealed ?? null, hint = cur?.key_hint ?? null;
    if (newKey) {
      if (!cfg.agent?.keySecret) errors.push(t.ai_no_secret);
      else if (!API_KEY.test(newKey)) errors.push(t.ai_err_key_format);
      else { sealed = sealProviderKey(cfg.agent.keySecret, s.tenantId, newKey); hint = newKey.slice(-4); }
    } else if (sealed && cur && provider && provider !== cur.provider) {
      // A key never goes to another provider than the one it was saved for.
      errors.push(t.ai_err_key);
    }
    const enabled = f.enabled === '1';
    if (enabled && mode === 'byok' && !sealed) errors.push(t.ai_err_key);
    if (errors.length) {
      return k.page(c, agentSettingsPage(n, v, { result: { errors: [...new Set(errors)] }, form: f }), 400);
    }
    const auto = AGENT_GROUPS.filter((g) => f[`auto_${g}`] === '1');
    await sql`
      insert into tenant_agents (tenant_id, mode, provider, model, instructions, key_sealed, key_hint, enabled, auto_groups, updated_at)
      values (${s.tenantId}, ${mode}, ${provider!}, ${model}, ${instructions}, ${sealed}, ${hint}, ${enabled}, ${auto}, ${k.now()})
      on conflict (tenant_id) do update set mode = excluded.mode, provider = excluded.provider, model = excluded.model,
        instructions = excluded.instructions, key_sealed = excluded.key_sealed, key_hint = excluded.key_hint, enabled = excluded.enabled,
        auto_groups = excluded.auto_groups, updated_at = excluded.updated_at`;
    await sql`update tenants set assistant_name = ${name || null} where id = ${s.tenantId}`;
    return c.redirect('/app/account/agent?saved=1', 303);
  });

  app.post('/app/account/agent/test', async (c) => {
    const s = await k.guard(c);
    if (s instanceof Response) return s;
    // Each test is a paid call on the customer's key: at most TEST_MAX an hour per tenant.
    if (testLimit.over(s.tenantId)) return c.redirect('/app/account/agent?test=provider_rate', 303);
    testLimit.hit(s.tenantId);
    const a = await agentOf(sql, s.tenantId);
    if (!a?.key_sealed || !cfg.agent?.keySecret) return c.redirect('/app/account/agent?test=no_secret', 303);
    let key: string;
    try { key = unsealProviderKey(cfg.agent.keySecret, s.tenantId, a.key_sealed); } catch { return c.redirect('/app/account/agent?test=no_secret', 303); }
    const r = await testProviderKey(k.fetch, a.provider, a.model, key);
    return c.redirect(`/app/account/agent?test=${r.ok ? 'ok' : encodeURIComponent(r.code)}`, 303);
  });

  app.post('/app/account/agent/key/delete', async (c) => {
    const s = await k.guard(c);
    if (s instanceof Response) return s;
    await sql`update tenant_agents set key_sealed = null, key_hint = null, enabled = false, updated_at = ${k.now()} where tenant_id = ${s.tenantId}`;
    return c.redirect('/app/account/agent?deleted=1', 303);
  });

  // ---------- runs ----------
  app.post('/app/agent/runs', async (c) => {
    const s = await k.guard(c);
    if (s instanceof Response) return s;
    const f = await formStrings(c);
    let webinarId: string | null = null;
    if (f.webinar_id) {
      const w = await k.webinarOf(s, f.webinar_id);
      if (!w) return k.notFound(c, s);
      webinarId = w.id;
    }
    const back = (code: string) => c.redirect(`${webinarId ? `/app/webinars/${webinarId}` : '/app'}?agent_error=${code}#ask`, 303);
    const task = (f.task ?? '').trim();
    if (!task || task.length > 2000) return back('task');
    const r = await startRun(deps(), s, task, webinarId);
    return r.ok ? c.redirect(`/app/agent/runs/${r.runId}`, 303) : back(r.code);
  });

  app.get('/app/agent/runs', async (c) => {
    const s = await k.guard(c);
    if (s instanceof Response) return s;
    const runs = await sql<RunView[]>`
      select r.*, w.title as webinar_title from agent_runs r left join webinars w on w.id = r.webinar_id and w.tenant_id = r.tenant_id
      where r.tenant_id = ${s.tenantId} order by r.created_at desc limit 50`;
    return k.page(c, runsPage(k.nav(c, s), runs));
  });

  app.get('/app/agent/runs/:id', async (c) => {
    const s = await k.guard(c);
    if (s instanceof Response) return s;
    const id = c.req.param('id');
    if (!UUID.test(id)) return k.notFound(c, s);
    await sweepStale(sql, k.now(), s.tenantId);
    const [run] = await sql<RunView[]>`
      select r.*, w.title as webinar_title from agent_runs r left join webinars w on w.id = r.webinar_id and w.tenant_id = r.tenant_id
      where r.id = ${id} and r.tenant_id = ${s.tenantId}`;
    if (!run) return k.notFound(c, s);
    const steps = await sql<StepView[]>`
      select n, kind, tool, args, result, status, text, input_tokens, output_tokens from agent_steps
      where run_id = ${id} and tenant_id = ${s.tenantId} order by n, id`;
    return k.page(c, runPage(k.nav(c, s), run, steps));
  });

  // ---------- inbox ----------
  app.get('/app/agent/inbox', async (c) => {
    const s = await k.guard(c);
    if (s instanceof Response) return s;
    const rows = await sql<ProposalView[]>`
      select p.id, p.tool, p.args, p.preview, p.status, p.result, p.created_at, p.run_id, p.webinar_id, w.title as webinar_title,
        coalesce(nullif(w.page->>'timezone', ''), nullif(t.page_defaults->>'timezone', ''), 'UTC') as tz
      from agent_proposals p left join webinars w on w.id = p.webinar_id and w.tenant_id = p.tenant_id
      join tenants t on t.id = p.tenant_id
      where p.tenant_id = ${s.tenantId} and (p.status = 'pending' or p.decided_at > ${new Date(k.now().getTime() - 7 * 86_400_000)})
      order by p.created_at desc limit 100`;
    const fl = c.req.query('done');
    const flash = (['approved', 'rejected', 'failed', 'gone'] as const).find((x) => x === fl) as InboxFlash | undefined;
    return k.page(c, inboxPage(k.nav(c, s), rows.filter((r) => r.status === 'pending'), rows.filter((r) => r.status !== 'pending'), flash));
  });

  app.post('/app/agent/inbox/:id/approve', async (c) => {
    const s = await k.guard(c);
    if (s instanceof Response) return s;
    const id = c.req.param('id');
    if (!UUID.test(id)) return k.notFound(c, s);
    const r = await approveProposal(deps(), s, id);
    return c.redirect(`/app/agent/inbox?done=${r === 'ok' ? 'approved' : r === 'failed' ? 'failed' : 'gone'}`, 303);
  });

  app.post('/app/agent/inbox/:id/reject', async (c) => {
    const s = await k.guard(c);
    if (s instanceof Response) return s;
    const id = c.req.param('id');
    if (!UUID.test(id)) return k.notFound(c, s);
    return c.redirect(`/app/agent/inbox?done=${await rejectProposal(sql, s.tenantId, id, k.now()) ? 'rejected' : 'gone'}`, 303);
  });
}
