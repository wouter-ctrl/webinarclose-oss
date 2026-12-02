-- Host app round 2: account settings (General, Email) and per-mail on/off and timing.
-- Empty jsonb = today's behaviour: all three reminders on at 24 h, 1 h and at the start (src/mail-schedule.ts).
-- The sending address never changes (deliverability); mail_from_name is only the display name in From.
-- The checks repeat the code validation (src/mail-schedule.ts): a header value never holds a line break.
alter table tenants
  add column mail_from_name text check (mail_from_name is null or (char_length(mail_from_name) between 1 and 60 and mail_from_name !~ '[[:cntrl:]]')),
  add column mail_reply_to text check (mail_reply_to is null or (char_length(mail_reply_to) between 3 and 254 and mail_reply_to !~ '[[:cntrl:][:space:]]')),
  add column mail_footer text check (mail_footer is null or char_length(mail_footer) between 1 and 500),
  add column mail_schedule jsonb not null default '{}', -- copied into each new webinar
  add column page_defaults jsonb not null default '{}'; -- logo_url, brand_color, language, timezone for new webinars
alter table webinars add column mail_schedule jsonb not null default '{}';
