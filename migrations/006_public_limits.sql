-- Review fixes on slice 4.
-- link_delivery: 'instant' (default) shows a new registrant their personal link right away;
-- 'email_only' answers every public registration with "check your inbox" and the link only goes by mail.
alter table webinars add column link_delivery text not null default 'instant' check (link_delivery in ('instant', 'email_only'));
-- source: where a registration came from, so the daily cap on public registrations does not count API imports.
alter table registrations add column source text not null default 'api' check (source in ('api', 'public'));
create index registrations_public_day_idx on registrations (webinar_id, created_at) where source = 'public';
