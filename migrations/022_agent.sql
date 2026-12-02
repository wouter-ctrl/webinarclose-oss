-- Round 3: an agent that lives in the dashboard (src/agent.ts). Two modes per tenant:
--   byok: the customer's own provider key, sealed with AES-256-GCM (WC_AGENT_KEY_SECRET), never shown again.
--   platform: "Webinarclose AI" on the server's provider key, only with agent_plan = 'included' (set by billing),
--             metered in cents against a monthly budget.
-- Every run, model step and tool call is logged with the token counts the provider returned.

alter table tenants add column agent_plan text not null default 'none' check (agent_plan in ('none', 'included'));

create table tenant_agents (
  tenant_id uuid primary key references tenants(id) on delete cascade,
  mode text not null default 'byok' check (mode in ('byok', 'platform')),
  provider text not null default 'anthropic' check (provider in ('anthropic', 'openai', 'xai', 'openrouter')),
  model text not null check (char_length(model) between 1 and 100 and model ~ '^[A-Za-z0-9._:/-]+$'),
  instructions text not null default '' check (char_length(instructions) <= 4000),
  key_sealed text, -- base64(iv | tag | ciphertext); null = no key saved
  key_hint text check (key_hint is null or char_length(key_hint) <= 4),
  enabled boolean not null default false,
  auto_groups text[] not null default '{}', -- tool groups that act without asking (src/agent.ts AGENT_GROUPS)
  updated_at timestamptz not null default now()
);

create table agent_runs (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants(id) on delete cascade,
  webinar_id uuid references webinars(id) on delete set null,
  mode text not null check (mode in ('byok', 'platform')),
  provider text not null,
  model text not null,
  task text not null check (char_length(task) between 1 and 2000),
  status text not null default 'running' check (status in ('running', 'done', 'error', 'stopped')),
  result text,
  error text,
  steps int not null default 0,
  input_tokens int not null default 0,
  output_tokens int not null default 0,
  cost_cents numeric(12, 4) not null default 0, -- platform mode only; byok runs stay 0 (the customer's provider bills them)
  key_mode text not null default 'test' check (key_mode in ('live', 'test')),
  created_at timestamptz not null default now(),
  finished_at timestamptz
);
create index agent_runs_tenant on agent_runs (tenant_id, created_at desc);
-- One run at a time per tenant.
create unique index agent_runs_one_running on agent_runs (tenant_id) where status = 'running';

create table agent_steps (
  id bigserial primary key,
  run_id uuid not null references agent_runs(id) on delete cascade,
  tenant_id uuid not null references tenants(id) on delete cascade,
  n int not null,
  kind text not null check (kind in ('model', 'tool')),
  tool text,
  args jsonb,
  result jsonb, -- tool output, truncated
  status text not null check (status in ('ok', 'error', 'proposed')),
  text text, -- model step: what the model said
  input_tokens int not null default 0,
  output_tokens int not null default 0,
  created_at timestamptz not null default now()
);
create index agent_steps_run on agent_steps (run_id, id);

create table agent_proposals (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants(id) on delete cascade,
  run_id uuid references agent_runs(id) on delete set null,
  webinar_id uuid references webinars(id) on delete set null,
  tool text not null,
  args jsonb not null,
  preview jsonb, -- the dry run: {status, changes, data}
  status text not null default 'pending' check (status in ('pending', 'executing', 'approved', 'rejected', 'failed')), -- executing: approved, the tool is running
  key_mode text not null default 'test' check (key_mode in ('live', 'test')), -- the run's mode; approval runs the tool in it
  result jsonb,
  created_at timestamptz not null default now(),
  decided_at timestamptz
);
create index agent_proposals_tenant on agent_proposals (tenant_id, status, created_at desc);

-- The agent's own /v1 calls are audited as actor 'agent' (scope write, in-process, src/agent.ts).
alter table audit_log drop constraint audit_log_actor_check;
alter table audit_log add constraint audit_log_actor_check check (actor in ('key', 'session', 'oauth', 'agent'));
