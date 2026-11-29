-- Replays: recordings of live webinars (LiveKit egress), uploaded old webinars, replay pages and replay mails.
-- Was 008_replays.sql on feat/replays (PR #11); renumbered to 019 on the launch base (008-012 taken there,
-- 013-017 by feat/agentic, 018 by feat/pricing-v2). Runs after 010 (account mail kinds) and 012 (GDPR indexes).
-- kind 'on_demand': no live session, created only to host an uploaded recording (status starts as 'ended').
-- record: start a LiveKit egress recording when the host goes live (default on).
alter table webinars
  add column kind text not null default 'live' check (kind in ('live', 'on_demand')),
  add column record boolean not null default true;

-- One row per recording. The original (egress MP4 or upload) is transcoded once into an MP4 master,
-- an HLS ladder and a poster; the original is deleted after that unless WC_KEEP_ORIGINALS=true.
-- Keys are object keys in the one private bucket; nothing here is a URL.
create table recordings (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants(id) on delete cascade,
  webinar_id uuid not null references webinars(id) on delete cascade,
  source text not null check (source in ('egress', 'upload')),
  -- purging: claimed by the retention purge (files being deleted); never served, never given a new expiry.
  status text not null check (status in ('starting', 'recording', 'uploading', 'processing', 'ready', 'failed', 'purging')),
  egress_id text unique,
  original_key text,
  original_deleted_at timestamptz,
  content_type text,
  size_bytes bigint,          -- of the original
  duration_s numeric(10, 3),
  width integer,
  height integer,
  master_key text,            -- MP4, faststart
  master_bytes bigint,
  hls_prefix text,            -- {prefix}master.m3u8 + {prefix}{rendition}/...
  poster_key text,
  renditions jsonb not null default '[]', -- [{name, height, bandwidth, bytes}]
  error text,
  attempts integer not null default 0,
  next_attempt_at timestamptz, -- transcode queue lease, like mail_outbox
  created_at timestamptz not null default now(),
  ready_at timestamptz,
  -- Retention: computed in code from the plan at recording time (src/plans.ts RECORDING_RETENTION_DAYS),
  -- recomputed on plan change and cancel. NULL = kept while the subscription is active (business, scale, manual).
  expires_at timestamptz,
  expiry_warned_at timestamptz -- the 7-day warning mail was queued
);
create index recordings_webinar_idx on recordings (webinar_id, created_at);
create index recordings_tenant_id_idx on recordings (tenant_id, id); -- keyset pages of the tenant export, tenant-scoped lookups
create index recordings_queue_idx on recordings (next_attempt_at) where status = 'processing';
create index recordings_expiry_idx on recordings (expires_at) where expires_at is not null;
-- At most one egress running per webinar: a second track_published webhook cannot start a second recording.
create unique index recordings_one_live_uniq on recordings (webinar_id) where status in ('starting', 'recording');

-- Set when the retention purge deleted the webinar's recording: the replay page says "no longer available"
-- instead of "processing".
alter table webinars add column replay_expired_at timestamptz;

-- Keeps 015's followup and test kinds.
-- Replay mails: thanks + recording (attended), sorry + recording (no-show), access link (registered after the live session).
alter table mail_outbox drop constraint mail_outbox_kind_check;
alter table mail_outbox add constraint mail_outbox_kind_check
  check (kind in ('confirmation', 'reminder_24h', 'reminder_1h', 'live', 'login', 'welcome', 'followup', 'test', 'replay_attended', 'replay_noshow', 'replay_access', 'recording_expiry'));
-- recording_expiry: account mail 7 days before a recording expires, at most once per recording.
alter table mail_outbox add column recording_id uuid references recordings(id) on delete cascade;
create unique index mail_outbox_recording_kind_uniq on mail_outbox (recording_id, kind) where recording_id is not null;

-- Replay funnel steps. replay_watched (25/50/75/100 % of the recording actually played) once per registration and bucket.
alter table funnel_events drop constraint funnel_events_type_check;
alter table funnel_events add constraint funnel_events_type_check
  check (type in ('page_view', 'registered', 'joined', 'left', 'watched', 'cta_click', 'calendar', 'replay_view', 'replay_watched'));
create unique index funnel_events_replay_watched_uniq on funnel_events (registration_id, (data->>'pct')) where type = 'replay_watched';
