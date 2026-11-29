-- After-webinar follow-ups (PLAN.md section 1, owner WP3): one draft per registration, approval, sending via mail_outbox.
create table followup_drafts (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants(id) on delete cascade,
  webinar_id uuid not null references webinars(id) on delete cascade,
  registration_id uuid not null unique references registrations(id) on delete cascade,
  subject text not null check (char_length(subject) between 1 and 150),
  body text not null check (char_length(body) between 1 and 5000), -- plain text
  status text not null default 'draft' check (status in ('draft', 'approved', 'queued', 'sent', 'skipped')),
  skip_reason text,
  drafted_by text not null,  -- api key id or 'session'
  approved_by text,
  approved_at timestamptz,
  outbox_id uuid references mail_outbox(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index followup_drafts_webinar_idx on followup_drafts (webinar_id, status);
create index followup_drafts_tenant_idx on followup_drafts (tenant_id);

alter table mail_outbox
  drop constraint mail_outbox_kind_check,
  add constraint mail_outbox_kind_check check (kind in ('confirmation', 'reminder_24h', 'reminder_1h', 'live', 'login', 'welcome', 'followup', 'test')),
  add column meta jsonb not null default '{}'; -- test mail: {webinar_id, kind}

-- The outbox decides what happened to a queued follow-up: sent marks its draft sent and appends followup.sent to the
-- live event stream; skipped (unsubscribed, suppressed, mails off, stale) or failed (out of attempts) marks it skipped
-- with the outbox reason, so the draft can be edited, approved and sent again.
create function followup_outbox_status() returns trigger language plpgsql as $$
declare d followup_drafts%rowtype;
begin
  if new.status = 'sent' then
    update followup_drafts set status = 'sent', skip_reason = null, updated_at = now() where outbox_id = new.id returning * into d;
    if found then
      insert into live_events (tenant_id, webinar_id, registration_id, type, actor, data)
      values (d.tenant_id, d.webinar_id, d.registration_id, 'followup.sent', 'system', jsonb_build_object('draft_id', d.id));
    end if;
  else
    update followup_drafts set status = 'skipped', skip_reason = coalesce(left(new.last_error, 200), new.status), updated_at = now()
    where outbox_id = new.id and status = 'queued';
  end if;
  return null;
end $$;
create trigger mail_outbox_followup_status after update of status on mail_outbox
  for each row when (new.kind = 'followup' and new.status in ('sent', 'skipped', 'failed') and old.status is distinct from new.status)
  execute function followup_outbox_status();
