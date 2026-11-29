-- Agent safety (PLAN.md section 1, owner WP1): key scopes and expiry, audit log, Idempotency-Key store.
-- Scopes are hierarchical: read < write < admin. Existing keys become admin, so nothing changes for them.
alter table api_keys
  add column scope text not null default 'admin' check (scope in ('read', 'write', 'admin')),
  add column expires_at timestamptz; -- null = never; OAuth access tokens expire after 1 h

-- One row per /v1 write (and per idempotent replay). Never the body: only its sha256 (args_hash).
create table audit_log (
  id bigint generated always as identity primary key,
  tenant_id uuid not null references tenants(id) on delete cascade,
  created_at timestamptz not null default now(),
  actor text not null check (actor in ('key', 'session', 'oauth')),
  api_key_id uuid references api_keys(id) on delete set null,
  oauth_client_id uuid,
  session_via text,
  tool text check (tool ~ '^[a-z_]{3,40}$'), -- MCP tool name from the X-Webinarclose-Tool header
  method text not null,
  path text not null,                        -- without the query string
  args_hash text,
  status integer not null,
  dry_run boolean not null default false,
  idempotent_replay boolean not null default false,
  ip text,                                   -- caller address (IPv6 as its /64); null in-process (host app)
  event text check (event in ('oauth_grant', 'oauth_token', 'oauth_code_reuse', 'oauth_refresh_reuse', 'oauth_revoke'))
                                             -- OAuth events outside /v1 (src/oauth.ts); null for /v1 writes
);
create index audit_log_tenant_idx on audit_log (tenant_id, id desc);
create index audit_log_key_idx on audit_log (tenant_id, api_key_id, id);

-- Idempotency-Key: same key + same fingerprint within 24 h replays the stored answer. status null = in flight.
create table idempotency_keys (
  tenant_id uuid not null references tenants(id) on delete cascade,
  key text not null check (key ~ '^[\x21-\x7e]{1,255}$'),
  fingerprint text not null, -- sha256 of caller (key id or session, mode) + method + path + body
  status integer,
  body jsonb,                -- never a credential: those fields are stored as null and named in redacted
  redacted text[],
  claim uuid not null default gen_random_uuid(), -- token of the request that holds the key; store and cleanup compare it
  created_at timestamptz not null default now(),
  primary key (tenant_id, key)
);
create index idempotency_keys_created_idx on idempotency_keys (created_at);
