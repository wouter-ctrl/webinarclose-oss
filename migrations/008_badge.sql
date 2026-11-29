-- Slice 6: "Hosted with Webinarclose" badge. Starter (and tenants without a paid plan) always show it;
-- pro and business may hide it. The plan rule lives in code (badgeOn), this column is only the tenant's choice.
alter table tenants add column hide_badge boolean not null default false;
