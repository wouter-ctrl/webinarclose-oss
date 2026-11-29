-- OAuth 2.1 for remote MCP (PLAN.md section 1, owner WP5). Access tokens are api_keys rows (scope, expires_at +1 h).
create table oauth_clients (
  id uuid primary key default gen_random_uuid(),
  client_id text not null unique,
  client_secret_hash text, -- null for public clients (token_endpoint_auth_method none)
  name text not null check (char_length(name) between 1 and 100),
  redirect_uris text[] not null check (cardinality(redirect_uris) >= 1),
  client_uri text,
  token_endpoint_auth_method text not null default 'none' check (token_endpoint_auth_method in ('none', 'client_secret_post')),
  created_at timestamptz not null default now(),
  last_used_at timestamptz
);

-- Authorization codes: single use, 10 minutes, PKCE S256 only.
create table oauth_codes (
  code_hash text primary key,
  client_id uuid not null references oauth_clients(id) on delete cascade,
  tenant_id uuid not null references tenants(id) on delete cascade,
  mode text not null check (mode in ('live', 'test')),
  scope text not null check (scope in ('read', 'write', 'admin')),
  redirect_uri text not null,
  code_challenge text not null,
  resource text,
  expires_at timestamptz not null,
  used_at timestamptz,
  family uuid -- the refresh token family the exchange issued: a second use of the code revokes it (RFC 6749 4.1.2)
);
create index oauth_codes_expires_idx on oauth_codes (expires_at);

-- Refresh tokens rotate; reusing a used token revokes the whole family and its keys.
create table oauth_refresh_tokens (
  token_hash text primary key,
  family uuid not null,
  client_id uuid not null references oauth_clients(id) on delete cascade,
  tenant_id uuid not null references tenants(id) on delete cascade,
  api_key_id uuid references api_keys(id) on delete set null,
  scope text not null check (scope in ('read', 'write', 'admin')),
  mode text not null check (mode in ('live', 'test')),
  resource text, -- RFC 8707 resource of the grant; a refresh asking for another resource is refused
  expires_at timestamptz not null,
  used_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz not null default now()
);
create index oauth_refresh_tokens_family_idx on oauth_refresh_tokens (family);
create index oauth_refresh_tokens_tenant_idx on oauth_refresh_tokens (tenant_id, client_id);

alter table api_keys add column oauth_client_id uuid references oauth_clients(id) on delete cascade;
create index api_keys_oauth_client_idx on api_keys (oauth_client_id) where oauth_client_id is not null;
