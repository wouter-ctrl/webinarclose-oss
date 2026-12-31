-- Abandoned checkout recovery (WC_CHECKOUT_RECOVERY=on): one mail with Stripe's recovery link to a buyer who left
-- Checkout and ticked the promotions consent box. Like support_forward it belongs to no tenant (there is none yet).
-- The recovery URL rides in mail_outbox.secret, which is nulled once the row is sent or given up.
alter table mail_outbox
  drop constraint mail_outbox_tenant_check,
  add constraint mail_outbox_tenant_check check (tenant_id is not null or kind in ('support_forward', 'checkout_recovery')),
  drop constraint mail_outbox_kind_check,
  add constraint mail_outbox_kind_check
    check (kind in ('confirmation', 'reminder_24h', 'reminder_1h', 'live', 'login', 'welcome', 'followup', 'test', 'replay_attended', 'replay_noshow', 'replay_access', 'recording_expiry', 'support_forward', 'checkout_recovery'));
-- At most one recovery mail per address per 30 days (the guard reads this).
create index mail_outbox_checkout_recovery_idx on mail_outbox (to_email, created_at) where kind = 'checkout_recovery';
