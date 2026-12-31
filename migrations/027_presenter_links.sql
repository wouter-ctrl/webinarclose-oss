-- Invite links for extra presenters (max 2 active per webinar, enforced in src/presenters.ts).
-- Only the sha256 of the token is stored. Revoke keeps the row: its id is the LiveKit identity host:<id> we refuse.
create table presenter_links (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants(id) on delete cascade,
  webinar_id uuid not null references webinars(id) on delete cascade,
  name text not null,
  token_hash text not null unique,
  created_at timestamptz not null default now(),
  revoked_at timestamptz
);
create index presenter_links_webinar on presenter_links (webinar_id);
