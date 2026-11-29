-- Pricing v2: the scale plan (EUR 79 per month, 750 live viewers).
alter table tenants drop constraint if exists tenants_plan_check;
alter table tenants add constraint tenants_plan_check check (plan in ('starter', 'pro', 'business', 'scale'));
