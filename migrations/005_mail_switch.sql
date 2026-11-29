-- Mail switch for builders who send their own mails.
-- webinars.emails_enabled = false: no confirmation or reminders for anyone on that webinar.
-- registrations.notify = false: this registrant gets no Webinarclose mails (API registration with notify:false).
alter table webinars add column emails_enabled boolean not null default true;
alter table registrations add column notify boolean not null default true;
