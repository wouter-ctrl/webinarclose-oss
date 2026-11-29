-- Outbound webhooks (PLAN.md section 1 and 6, owner WP4). Max 10 per tenant (enforced in code).
create table webhooks (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants(id) on delete cascade,
  url text not null check (url like 'https://%' and char_length(url) <= 500),
  events text[] not null check (cardinality(events) >= 1),
  secret text not null, -- whsec_..., shown once; shortcut: stored plain because it is needed to sign
  description text check (char_length(description) <= 200),
  active boolean not null default true,
  consecutive_failures integer not null default 0,
  disabled_at timestamptz,
  created_at timestamptz not null default now()
);
create index webhooks_tenant_idx on webhooks (tenant_id);

-- The payload is built from the live event at send time, never copied here, so an erasure (cascade) removes it.
create table webhook_deliveries (
  id bigint generated always as identity primary key,
  tenant_id uuid not null references tenants(id) on delete cascade,
  webhook_id uuid not null references webhooks(id) on delete cascade,
  event_id bigint not null references live_events(id) on delete cascade,
  status text not null default 'pending' check (status in ('pending', 'delivered', 'failed')),
  attempts integer not null default 0,
  next_attempt_at timestamptz not null default now(),
  last_status integer,
  last_error text check (char_length(last_error) <= 300),
  delivered_at timestamptz,
  created_at timestamptz not null default now(),
  unique (webhook_id, event_id)
);
create index webhook_deliveries_due_idx on webhook_deliveries (next_attempt_at) where status = 'pending';
create index webhook_deliveries_event_idx on webhook_deliveries (event_id);
create index webhook_deliveries_tenant_idx on webhook_deliveries (tenant_id, id);

-- Fan-out in the same transaction as the event: a rollback (or a dry run) never delivers. A tenant marked for deletion
-- gets no new deliveries (the worker also skips its pending ones).
create function webhook_fanout() returns trigger language plpgsql as $$
begin
  insert into webhook_deliveries (tenant_id, webhook_id, event_id)
  select new.tenant_id, h.id, new.id from webhooks h
  where h.tenant_id = new.tenant_id and h.active and h.disabled_at is null and new.type = any (h.events)
    and not exists (select 1 from tenants t where t.id = new.tenant_id and t.deletion_requested_at is not null)
  on conflict do nothing;
  return null;
end $$;
create trigger live_events_webhook_fanout after insert on live_events
  for each row execute function webhook_fanout();
