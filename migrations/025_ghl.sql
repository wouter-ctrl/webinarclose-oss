-- GoHighLevel (GHL) slice 1: attendee.summary, one delivery per registration when a webinar ends, and the flat 'ghl'
-- body format for a GHL Inbound Webhook. The summary is built at send time (never stored here), so an erasure removes
-- it: the delivery row cascades with the registration.
alter table webhooks add column format text not null default 'standard' check (format in ('standard', 'ghl'));

alter table webhook_deliveries add column registration_id uuid references registrations(id) on delete cascade;
alter table webhook_deliveries drop constraint webhook_deliveries_webhook_id_event_id_key;
alter table webhook_deliveries add constraint webhook_deliveries_hook_event_reg_key
  unique nulls not distinct (webhook_id, event_id, registration_id);
create index webhook_deliveries_registration_idx on webhook_deliveries (registration_id) where registration_id is not null;

-- As in 016, plus: webinar.ended also fans out one attendee.summary delivery per registration of that webinar.
create or replace function webhook_fanout() returns trigger language plpgsql as $$
begin
  if exists (select 1 from tenants t where t.id = new.tenant_id and t.deletion_requested_at is not null) then
    return null;
  end if;
  insert into webhook_deliveries (tenant_id, webhook_id, event_id)
  select new.tenant_id, h.id, new.id from webhooks h
  where h.tenant_id = new.tenant_id and h.active and h.disabled_at is null and new.type = any (h.events)
  on conflict do nothing;
  if new.type = 'webinar.ended' then
    insert into webhook_deliveries (tenant_id, webhook_id, event_id, registration_id)
    select new.tenant_id, h.id, new.id, r.id
    from webhooks h join registrations r on r.webinar_id = new.webinar_id and r.tenant_id = new.tenant_id
    where h.tenant_id = new.tenant_id and h.active and h.disabled_at is null and 'attendee.summary' = any (h.events)
    order by r.created_at, r.id
    on conflict do nothing;
  end if;
  return null;
end $$;
