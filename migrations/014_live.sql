-- Live interaction (PLAN.md section 1, owner WP2): one event stream (live_events), live state, polls.
alter table tenants add column assistant_name text check (char_length(assistant_name) between 1 and 40); -- null = "Assistant"
-- {offer: {cta_key, headline, shown_at} | null, pinned: {event_id, text, name, role} | null, poll_id: uuid | null}
alter table webinars add column live_state jsonb not null default '{}';

create table live_events (
  id bigint generated always as identity primary key,
  tenant_id uuid not null references tenants(id) on delete cascade,
  webinar_id uuid not null references webinars(id) on delete cascade,
  registration_id uuid references registrations(id) on delete cascade, -- erasure removes the person's events
  type text not null check (type in ('registration.created', 'webinar.live', 'webinar.ended', 'viewer.joined', 'viewer.left',
    'cta.clicked', 'chat.message', 'chat.hidden', 'message.pinned', 'offer.shown', 'offer.hidden', 'poll.started',
    'poll.answered', 'poll.ended', 'host.notice', 'followup.sent')),
  actor text not null check (actor in ('viewer', 'host', 'assistant', 'api', 'system')),
  data jsonb not null default '{}', -- chat: {text, name, role, hidden}
  created_at timestamptz not null default now()
);
create index live_events_webinar_idx on live_events (webinar_id, id);
create index live_events_tenant_idx on live_events (tenant_id, id);
create index live_events_registration_idx on live_events (registration_id) where registration_id is not null;

create table polls (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants(id) on delete cascade,
  webinar_id uuid not null references webinars(id) on delete cascade,
  question text not null check (char_length(question) between 1 and 200),
  options text[] not null check (cardinality(options) between 2 and 6),
  multi boolean not null default false,
  status text not null default 'open' check (status in ('open', 'closed')),
  actor text not null check (actor in ('host', 'assistant', 'api')),
  created_at timestamptz not null default now(),
  closed_at timestamptz
);
create unique index polls_one_open_idx on polls (webinar_id) where status = 'open';

create table poll_answers (
  poll_id uuid not null references polls(id) on delete cascade,
  tenant_id uuid not null references tenants(id) on delete cascade,
  registration_id uuid not null references registrations(id) on delete cascade,
  choices smallint[] not null,
  created_at timestamptz not null default now(),
  primary key (poll_id, registration_id)
);
create index poll_answers_registration_idx on poll_answers (registration_id);

-- New registrations become registration.created events, so the code that inserts them needs no emit call.
create function live_event_registration() returns trigger language plpgsql as $$
begin
  insert into live_events (tenant_id, webinar_id, registration_id, type, actor, data)
  values (new.tenant_id, new.webinar_id, new.id, 'registration.created', 'system',
          jsonb_build_object('registration_id', new.id, 'email', new.email, 'name', new.name, 'source', new.source, 'utm', new.utm));
  return null;
end $$;
create trigger registrations_live_event after insert on registrations
  for each row execute function live_event_registration();

-- Funnel joined / left / cta_click become viewer.joined / viewer.left / cta.clicked.
create function live_event_funnel() returns trigger language plpgsql as $$
begin
  insert into live_events (tenant_id, webinar_id, registration_id, type, actor, data)
  values (new.tenant_id, new.webinar_id, new.registration_id,
          case new.type when 'joined' then 'viewer.joined' when 'left' then 'viewer.left' else 'cta.clicked' end,
          'viewer',
          jsonb_strip_nulls(jsonb_build_object('cta', new.data->'cta', 'seconds', new.data->'seconds')));
  return null;
end $$;
create trigger funnel_events_live_event after insert on funnel_events
  for each row when (new.type in ('joined', 'left', 'cta_click')) execute function live_event_funnel();

-- A webinar going live or ending becomes webinar.live / webinar.ended.
create function live_event_webinar() returns trigger language plpgsql as $$
begin
  insert into live_events (tenant_id, webinar_id, type, actor, data)
  values (new.tenant_id, new.id, case new.status when 'live' then 'webinar.live' else 'webinar.ended' end, 'system', '{}');
  return null;
end $$;
create trigger webinars_live_event after update of status on webinars
  for each row when (new.status is distinct from old.status and new.status in ('live', 'ended')) execute function live_event_webinar();

-- A webinar that ends closes its open poll (no answers after the end) and clears the offer, the pinned message and the
-- poll from live_state, so a reconnect or replay never shows them again (code review M6).
create function webinar_end_live_state() returns trigger language plpgsql as $$
begin
  update polls set status = 'closed', closed_at = now() where webinar_id = new.id and status = 'open';
  new.live_state := new.live_state || '{"offer": null, "pinned": null, "poll_id": null}'::jsonb;
  return new;
end $$;
create trigger webinars_end_live_state before update of status on webinars
  for each row when (new.status = 'ended' and old.status is distinct from 'ended') execute function webinar_end_live_state();
