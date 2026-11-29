-- Host app (/app): magic-link login, sessions, API key management, account mails.
-- The account email is tenants.billing_email (set by the Stripe checkout); manual tenants can get one by SQL.
create index tenants_billing_email_idx on tenants (lower(billing_email)) where billing_email is not null;

-- Magic links: only the sha256 of the token is stored. Single use, 15 minutes.
create table app_login_tokens (
  token_hash text primary key,
  tenant_id uuid not null references tenants(id) on delete cascade,
  expires_at timestamptz not null,
  used_at timestamptz,
  created_at timestamptz not null default now()
);
create index app_login_tokens_tenant_idx on app_login_tokens (tenant_id);

-- Browser sessions: the cookie holds a random token, the database only its sha256.
-- api_key_id: the key a session was started with (via api_key); revoking that key ends the session.
create table app_sessions (
  token_hash text primary key,
  tenant_id uuid not null references tenants(id) on delete cascade,
  via text not null check (via in ('magic_link', 'api_key', 'claim')),
  api_key_id uuid references api_keys(id) on delete cascade,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  revoked_at timestamptz
);
create index app_sessions_tenant_idx on app_sessions (tenant_id);

alter table api_keys
  add column label text,
  add column last_used_at timestamptz; -- updated at most once a minute per key

-- Account mails (login link, welcome) go through the same outbox, without a registration.
-- secret: the raw login link until the row is sent or given up, then null (the token itself is stored hashed).
alter table mail_outbox
  alter column registration_id drop not null,
  add column to_email text,
  add column lang text check (lang in ('en', 'nl')),
  add column secret text,
  drop constraint mail_outbox_kind_check,
  add constraint mail_outbox_kind_check check (kind in ('confirmation', 'reminder_24h', 'reminder_1h', 'live', 'login', 'welcome')),
  add constraint mail_outbox_target_check check (registration_id is not null or to_email is not null);
