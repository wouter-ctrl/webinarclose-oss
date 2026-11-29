-- GDPR: tenant deletion requests (erased by the retention worker 30 days later) and indexes for deletes and the purge.
alter table tenants add column deletion_requested_at timestamptz;  -- set by DELETE /v1/tenant; null = active
create index tenants_deletion_idx on tenants (deletion_requested_at) where deletion_requested_at is not null;
create index events_created_idx on events (created_at);            -- 90-day delete, 7-day scrub
create index events_webinar_idx on events (webinar_id);            -- cascade on webinar delete
create index attendance_registration_idx on attendance (registration_id); -- cascade on registration delete
create index registrations_tenant_email_idx on registrations (tenant_id, email); -- contact erase
-- Keyset pages of the tenant export (where tenant_id = $t and id > $last order by id) and tenant-scoped lookups.
create index events_tenant_id_idx on events (tenant_id, id);
create index funnel_events_tenant_id_idx on funnel_events (tenant_id, id);
create index mail_outbox_tenant_id_idx on mail_outbox (tenant_id, id);
create index attendance_tenant_id_idx on attendance (tenant_id, id);
create index registrations_tenant_id_idx on registrations (tenant_id, id);
create index webinars_tenant_id_idx on webinars (tenant_id, id);
-- Registration erase/export and the webhook scrub match events by viewer identity (viewer:{registration_id}).
create index events_participant_identity_idx on events ((payload->'participant'->>'identity'));
