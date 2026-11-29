-- Slice 4: transactional mail (confirmation, reminders) through a DB outbox.
-- One row per (registration, kind): the unique key is the guard against double sends.
alter table registrations
  add column unsub_token uuid not null unique default gen_random_uuid(), -- capability for the unsubscribe link
  add column unsubscribed_at timestamptz;                                 -- reminders stop; confirmations still go

create table mail_outbox (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants(id) on delete cascade,
  registration_id uuid not null references registrations(id) on delete cascade,
  kind text not null check (kind in ('confirmation', 'reminder_24h', 'reminder_1h', 'live')),
  status text not null default 'pending' check (status in ('pending', 'sent', 'skipped', 'failed')),
  send_at timestamptz not null,
  next_attempt_at timestamptz not null, -- also the claim lease: a claimed row moves into the future
  attempts integer not null default 0,
  last_error text,
  provider_id text,
  sent_at timestamptz,
  created_at timestamptz not null default now(),
  unique (registration_id, kind)
);
create index mail_outbox_due_idx on mail_outbox (next_attempt_at) where status = 'pending';
