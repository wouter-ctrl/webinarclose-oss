-- Safety and billing lifecycle.
-- billing_status gets the Stripe subscription states we act on. past_due_since starts the 7 day grace;
-- stripe_event_at is the created time of the last subscription event applied, so an older event that
-- arrives late never overwrites a newer state.
alter table tenants drop constraint if exists tenants_billing_status_check;
alter table tenants add constraint tenants_billing_status_check
  check (billing_status in ('manual', 'active', 'trialing', 'past_due', 'unpaid', 'refunded', 'canceled'));
alter table tenants
  add column past_due_since timestamptz,
  add column stripe_event_at timestamptz;

-- Addresses we never mail again. tenant_id null = global (hard bounce: the mailbox does not exist);
-- a tenant row = this tenant's mails only (spam complaint about that tenant's webinar).
create table mail_suppressions (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid references tenants(id) on delete cascade,
  email text not null, -- lowercase
  reason text not null check (reason in ('bounce', 'complaint')),
  provider_id text,    -- Resend email id the event was about
  created_at timestamptz not null default now()
);
create unique index mail_suppressions_global_uniq on mail_suppressions (email) where tenant_id is null;
create unique index mail_suppressions_tenant_uniq on mail_suppressions (tenant_id, email) where tenant_id is not null;

-- Daily caps: mails sent per tenant per day, API registrations per tenant per day.
create index mail_outbox_tenant_sent_idx on mail_outbox (tenant_id, sent_at) where status = 'sent';
create index mail_outbox_provider_idx on mail_outbox (provider_id) where provider_id is not null;
create index registrations_api_day_idx on registrations (tenant_id, created_at) where source = 'api';
