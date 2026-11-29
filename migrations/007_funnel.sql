-- Slice 5: funnel foundation and personalization.
-- answers: custom registration fields (page.fields), validated in code.
-- utm / referrer / ref: first touch, never overwritten by a later registration with the same email.
-- ref_code: this registrant's own share code (/w/{slug}?ref={ref_code}); registrations whose ref matches count as referrals.
alter table registrations
  add column answers jsonb not null default '{}',
  add column utm jsonb not null default '{}',
  add column referrer text,
  add column ref text,
  add column ref_code text not null unique default substr(replace(gen_random_uuid()::text, '-', ''), 1, 10);
create index registrations_ref_idx on registrations (webinar_id, ref) where ref is not null;

-- One row per funnel step. data carries utm_source and ref (copied from the registration for
-- registration-bound events) so the funnel can be broken down without joins.
create table funnel_events (
  id bigint generated always as identity primary key,
  tenant_id uuid not null references tenants(id) on delete cascade,
  webinar_id uuid not null references webinars(id) on delete cascade,
  registration_id uuid references registrations(id) on delete cascade, -- null for anonymous page views
  type text not null check (type in ('page_view', 'registered', 'joined', 'left', 'watched', 'cta_click', 'calendar')),
  data jsonb not null default '{}',
  created_at timestamptz not null default now()
);
create index funnel_events_webinar_idx on funnel_events (webinar_id, type);
create index funnel_events_registration_idx on funnel_events (registration_id, created_at) where registration_id is not null;
-- A watched bucket (25/50/75/100 % of the planned duration) is reached once per registration.
create unique index funnel_events_watched_uniq on funnel_events (registration_id, (data->>'pct')) where type = 'watched';
