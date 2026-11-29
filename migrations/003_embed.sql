-- Slice 3: embeddable registration and hosted pages.
-- publishable_key is public by design (it goes in the client's HTML), so it is stored as is.
-- It can only read public webinar info and register attendees for its own tenant.
alter table tenants
  add column publishable_key text not null unique default ('wc_pub_' || replace(gen_random_uuid()::text, '-', '')),
  add column allowed_origins text[] not null default '{}';

-- Globally unique slug: the hosted page lives at /w/{slug}, no tenant in the URL.
alter table webinars
  add column slug text unique,
  add column page jsonb not null default '{}';
update webinars set slug = 'w-' || left(replace(id::text, '-', ''), 12) where slug is null;
alter table webinars alter column slug set not null;

alter table registrations add column consent_at timestamptz;
