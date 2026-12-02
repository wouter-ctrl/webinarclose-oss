-- Support inbox: mail to any address on your receiving domain arrives at Resend Receiving, which calls POST /resend/webhook
-- (email.received). The handler fetches the full mail from the Receiving API and stores it here, once per Resend email id.
-- Operator data, not tenant data: no tenant_id. html is stored raw and never rendered (forwards carry the text only).
create table support_messages (
  id uuid primary key default gen_random_uuid(),
  resend_email_id text not null unique, -- idempotency: a repeated webhook stores nothing new
  received_at timestamptz not null,
  from_email text not null,             -- lower-cased bare address, for the loop guard, the rate cap and erasure
  from_header text,                     -- "Ann <ann@x.example>" as sent
  to_emails text[] not null default '{}',
  subject text not null default '',
  text text,
  html text,
  status text not null default 'new' check (status in ('new')),
  created_at timestamptz not null default now()
);
create index support_messages_from_idx on support_messages (from_email);

-- The forward to WC_SUPPORT_FORWARD_TO goes through mail_outbox like every other mail. It belongs to no tenant;
-- the content is read from support_messages at send time, and erasing the message drops its pending forward.
alter table mail_outbox
  alter column tenant_id drop not null,
  add column support_message_id uuid references support_messages(id) on delete cascade,
  add constraint mail_outbox_tenant_check check (tenant_id is not null or kind = 'support_forward'),
  drop constraint mail_outbox_kind_check,
  add constraint mail_outbox_kind_check
    check (kind in ('confirmation', 'reminder_24h', 'reminder_1h', 'live', 'login', 'welcome', 'followup', 'test', 'replay_attended', 'replay_noshow', 'replay_access', 'recording_expiry', 'support_forward'));
create unique index mail_outbox_support_uniq on mail_outbox (support_message_id) where support_message_id is not null;
