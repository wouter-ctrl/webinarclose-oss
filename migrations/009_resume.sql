-- Resumable webinars. A room_finished that was not an explicit end no longer ends the webinar.
-- paused_at: the host is away since then (room closed or no host in the room); null = host there or never started.
-- The webinar ends for good on POST /end or after 30 minutes paused (src/live.ts).
-- host_track_at: last time the live monitor saw the host publish video (feeds /health/deep).
-- "if not exists": a checkout that ran this file as 007_resume.sql (PR #10 before the rebase) has the columns already.
alter table webinars add column if not exists paused_at timestamptz, add column if not exists host_track_at timestamptz;
