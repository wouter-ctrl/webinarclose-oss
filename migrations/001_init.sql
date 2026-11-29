create table tenants (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  created_at timestamptz not null default now()
);

create table api_keys (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants(id) on delete cascade,
  mode text not null check (mode in ('live', 'test')),
  key_hash text not null unique, -- sha256 hex of the full key; the key itself is never stored
  key_hint text not null,        -- last 4 chars, for display only
  created_at timestamptz not null default now(),
  revoked_at timestamptz
);

create table webinars (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants(id) on delete cascade,
  title text not null,
  starts_at timestamptz not null,
  duration_min integer not null check (duration_min > 0),
  status text not null default 'scheduled' check (status in ('scheduled', 'live', 'ended')),
  max_viewers integer not null check (max_viewers > 0),
  created_at timestamptz not null default now(),
  ended_at timestamptz
);
create index webinars_tenant_idx on webinars (tenant_id, starts_at);

create table registrations (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants(id) on delete cascade,
  webinar_id uuid not null references webinars(id) on delete cascade,
  email text not null,
  name text not null,
  join_token uuid not null unique default gen_random_uuid(),
  created_at timestamptz not null default now(),
  unique (webinar_id, email)
);

create table attendance (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants(id) on delete cascade,
  webinar_id uuid not null references webinars(id) on delete cascade,
  registration_id uuid not null references registrations(id) on delete cascade,
  participant_sid text,
  joined_at timestamptz not null,
  left_at timestamptz,
  seconds integer generated always as (extract(epoch from (left_at - joined_at))::integer) stored
);
create index attendance_open_idx on attendance (webinar_id) where left_at is null;

create table events (
  id bigint generated always as identity primary key,
  tenant_id uuid references tenants(id) on delete cascade,
  webinar_id uuid references webinars(id) on delete cascade,
  type text not null,
  source_id text unique, -- LiveKit webhook event id, makes webhook retries idempotent
  payload jsonb not null default '{}',
  created_at timestamptz not null default now()
);
