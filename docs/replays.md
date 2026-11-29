# Recordings and replays

Live webinars are recorded by LiveKit egress, old webinars can be uploaded, and every recording gets a hosted
replay page and replay mails. Everything below is optional: without `WC_S3_*` the API runs as before and the
recording endpoints answer 503 `storage_not_configured`.

## Flow

1. **Recording.** With `record: true` (default) the API starts a room composite egress as soon as a host
   publishes a track (`track_published` webhook), at most one per webinar. Speaker layout, 1920x1080 at 30 fps,
   H.264 High at about 3 Mbit/s, AAC 128 kbit/s 48 kHz, keyframe every 2 s, MP4. Egress uploads the file straight
   to the bucket. `POST /v1/webinars/{id}/end` stops it first; `egress_ended` moves the recording to `processing`.
   Manual control: `POST /v1/webinars/{id}/recording/start|stop`.
2. **Upload.** `POST /v1/webinars/{id}/recordings/upload` returns a presigned PUT (1 hour, Content-Type and
   Content-Length signed, max 4 GB, mp4/mov/webm). PUT the file, then `POST .../recordings/{rid}/complete`.
   For an old webinar create the webinar with `on_demand: true` first (no live session, status `ended`,
   replay on and gated by default).
3. **Transcode.** The API process runs one ffmpeg job at a time (`nice -n 10`) for every recording, whatever
   codec came in:
   - MP4 master: H.264 High, CRF 23, preset `medium` (`WC_TRANSCODE_PRESET`), maxrate 3M / bufsize 6M, max 1080p
     (never upscaled), max 30 fps, yuv420p, AAC 128k, `+faststart`.
   - HLS ladder (fMP4 segments of 6 s, keyframes every 2 s, aligned): 1080p capped 2.5 Mbit/s, 720p 1.4, 480p 0.7,
     CRF 23 under the cap, so static slides come out far below it. Preset `veryfast` (`WC_TRANSCODE_LADDER_PRESET`). `slow`/`medium` were measured: 10 to 35 % more CPU, same size and VMAF (below).
     Rungs above the source height are dropped.
   - Poster JPG (frame at 10 s, max 720p).
   One decode feeds all four encodes. After success the original is deleted (`WC_KEEP_ORIGINALS=true` keeps it).
   A failed job is retried twice (5 and 10 min later), then marked `failed`.
4. **Replay mails** queue when the recording is ready, if `page.replay.enabled` and `emails_enabled`:
   attended (a `joined` event) get `replay_attended`, the others `replay_noshow`; on an on-demand webinar
   everyone gets `replay_access`, and whoever registers after the live session gets `replay_access` right away.
   One replay mail per registration ever; `POST /v1/webinars/{id}/replay/send {segment, test_to?}` only reaches
   registrants without one. Unsubscribed and `notify: false` registrants are skipped (`replay_access` is the link
   they asked for, so it still goes after an unsubscribe). No mails after `page.replay.deadline_at`.
5. **Replay page** `/w/{slug}/replay?r={join_token}`. `page.replay.gated` (default true): without a token the
   visitor is sent to the registration page, which then reads "Watch the replay" and lands new registrants on the
   replay (lead capture). Not gated: anyone with the link watches (anonymous plays are counted separately).
   After `deadline_at` the page says "no longer available" (410). The CTA under the player is `page.replay.cta`
   (a key of `page.ctas`, default the first) through the tracked `/c/` redirect.

## Player

`public/assets/replay.js`, no framework. hls.js 1.6.15 from cdnjs with SRI (the CSP allows exactly that file)
on Chrome, Firefox, Edge and Android; native HLS on Safari and iOS; the MP4 master as fallback. Native controls
(keyboard and touch), `playsinline`, a quality menu (Auto plus every rendition, hls.js only), speed 1x / 1.25x /
1.5x / 2x, resume position (localStorage per recording), keys space/k, arrows, j/l (10 s), f, m.
Funnel beacons: first play -> `replay_view`; 25/50/75/100 % of the recording actually played (played ranges, not
the position) -> `replay_watched`, once per registration and bucket. Beacons are rate limited per address.

## Security

- The bucket is private. Browsers never see a key or a listing, only presigned GET URLs.
- Playlists are served by the API (`/replay/{rid}/hls/...m3u8?r=`): every URI in them points back at the API,
  which checks the replay access and 302s to a presigned URL valid 10 minutes, per segment. A revoked or expired
  replay stops within a minute (access cache).
- The MP4 fallback URL lives for the video duration plus an hour; the player asks the API for a new one on error.
- Upload URLs sign Content-Type and Content-Length: the bucket refuses any other file. `complete` checks the object
  again and deletes a mismatch.
- Personal replay pages: `no-store`, `Referrer-Policy: no-referrer`.

## Storage setup

Any S3-compatible bucket with path-style URLs. Signing is a small SigV4 implementation in `src/storage.ts`
(presigned URLs only, no AWS SDK).

**Cloudflare R2 (recommended for replays: no egress fees).**
1. R2 > Create bucket `webinarclose-recordings` (location hint EU). Do not enable public access or r2.dev.
2. R2 > Manage API tokens > Create token, permission Object Read & Write, this bucket only.
3. Bucket > Settings > CORS policy:
   ```json
   [{ "AllowedOrigins": ["https://api.example.com"], "AllowedMethods": ["GET", "HEAD", "PUT"], "AllowedHeaders": ["*"], "MaxAgeSeconds": 3600 }]
   ```
   (GET for hls.js segment fetches, PUT for browser uploads from the dashboard origin; add that origin too.)
4. `.env`: `WC_S3_ENDPOINT=https://<account_id>.r2.cloudflarestorage.com`, `WC_S3_REGION=auto`,
   `WC_S3_BUCKET`, `WC_S3_KEY`, `WC_S3_SECRET`.

**Hetzner Object Storage (same data centre as the media host).**
1. Console > Object Storage > Create bucket in fsn1/nbg1/hel1, visibility private.
2. Security > S3 credentials > Generate.
3. CORS: `aws s3api put-bucket-cors --endpoint-url https://fsn1.your-objectstorage.com --bucket <b> --cors-configuration file://cors.json`
   with the same rules as above.
4. `.env`: `WC_S3_ENDPOINT=https://fsn1.your-objectstorage.com`, `WC_S3_REGION=fsn1`, bucket, key, secret.

Optional `WC_S3_PUBLIC_BASE`: a custom domain on the bucket for browser URLs (signing still uses the endpoint).

Local dev: the `s3` service in `docker-compose.yml` (RustFS 1.0.5, a MinIO-compatible server: MinIO stopped
publishing images). It runs with CORS `*` and the `.env.example` credentials.
Tests need no bucket: `test/replays.test.ts` runs on PGlite and an in-memory S3 (`test/helpers/fake-s3.ts`) that
checks the SigV4 presigned URLs the way a real bucket does.

## Retention

Recordings are kept per plan. The table lives in one place, `RECORDING_RETENTION_DAYS` in `src/plans.ts`.

| Plan | Kept |
|---|---|
| starter | 30 days |
| pro | 1 year (365 days) |
| business | while the subscription is active |
| scale | while the subscription is active |

- The expiry (`recordings.expires_at`) is computed when the recording is made, from the plan at that moment.
  A tenant without a plan (manual) counts as business: no expiry.
- On a plan change it is recomputed. A downgrade never moves an expiry earlier than now + 7 days (the warning mail
  must still fit) and never later than it already was.
- Cancel or refund: every recording gets the account grace of 30 days (`TENANT_GRACE_DAYS` in `src/retention.ts`),
  then the purge deletes it.
- Expired means gone at once: the download answers 410 `recording_expired`, and the replay page shows "This replay
  is no longer available", even before the purge has deleted the files.

## Purge

A daily job in the API process (`startRecordingRetention`, wired only when `WC_S3_*` is set) deletes expired recordings.

- `WC_RECORDING_PURGE=on` (default) deletes, `dry-run` logs and audits what would go and deletes nothing, `off`
  deletes nothing. Any other value runs as dry-run. `off` still sends the warning mails.
- Claim first: the row moves to status `purging` (the media routes and the plan gate stop serving it), then the
  files under the webinar prefix are deleted, then the row. A bucket failure keeps the claimed row, so the next
  daily pass retries.
- Recordings with an active transcode lease are skipped and picked up on a later pass.
- Each purge writes an audit event of type `recording_purged` (with `dry_run` true in dry-run). Each pass ends with
  one summary log line, for example `recordings: purged 3 (dry-run: 0), warned 2`.

## Warning mail

Seven days before a recording expires the host gets one `recording_expiry` account mail, to the billing email, in
the webinar's language, with a button to download the MP4. It is sent once per expiry date: a changed expiry (plan
change, cancel) clears the flag and the warning goes out again for the new date. Tenants without a billing email
or marked for deletion get none. Copy: `DRAFT-COPY.md`.

## MP4 download

- REST: `GET /v1/webinars/{id}/recordings/{rid}/download` answers JSON with a signed URL valid 300 seconds, signed
  with `Content-Disposition: attachment` and the filename `{slug}-{YYYY-MM-DD}.mp4`, plus `expires_at`, `filename`,
  `content_type` and `size_bytes`. 404 unknown, 409 `not_ready`, 410 `recording_expired`, 503 `storage_not_configured`.
  Every plan; as a GET it also works for a canceled tenant during the grace.
- MCP: tools `list_recordings` and `get_recording_download` (`webinar_id`, optional `recording_id`; without it the
  newest ready, unexpired recording), scope read. The recording writes (start, stop, upload, delete, replay mails) are
  REST only (`REST_ONLY` in `src/mcp/tools/index.ts`); like every /v1 write they take `?dry_run=true`.
- Host app: a "Download MP4" button in the Recording block of the webinar and results pages.

## Env vars to go live

Recordings stay off (recording and upload answer 503) until `WC_S3_ENDPOINT` is set. All names are read in
`src/storage.ts`, `src/config.ts` and `src/server.ts`.

| Variable | Needed | Meaning |
|---|---|---|
| `WC_S3_ENDPOINT` | yes | S3 endpoint, path-style. Empty turns recordings off. |
| `WC_S3_BUCKET` | yes | Bucket name (startup fails if missing once the endpoint is set). |
| `WC_S3_KEY` | yes | Access key. |
| `WC_S3_SECRET` | yes | Secret key. |
| `WC_S3_REGION` | no | Signing region, default `auto` (R2); `fsn1` etc. for Hetzner. |
| `WC_S3_PUBLIC_BASE` | no | Other origin for browser URLs, see warning below. |
| `WC_S3_EGRESS_KEY`, `WC_S3_EGRESS_SECRET` | no | Separate credentials for LiveKit egress uploads; set both or neither. |
| `WC_RECORDING_PURGE` | no | `on` (default), `dry-run` or `off`. Start with `dry-run` for the first days. |
| `RESEND_API_KEY` | for mail | Without it mails queue and the warning cannot be delivered. |
| `WC_PUBLIC_URL` | for mail | Public host used for links in mails and pages. |

**Warning for `WC_S3_PUBLIC_BASE`:** signing still uses `WC_S3_ENDPOINT`, so the base must be a reverse proxy that
forwards requests with the Host of `WC_S3_ENDPOINT` and lets the bucket check every signature. Never point it at
a public bucket domain or a proxy that skips signature checking: that would make every recording world readable.

## Tenants, billing and GDPR

- Migration `019_replays.sql`: `recordings` cascades from `tenants` and `webinars`.
- Every `/v1` recording route sits behind the same middleware as the rest of `/v1`: tenant from the key or host app
  session, `tenant_deleted` 410, billing gate 402 on writes. Deleting a recording and stopping one pass the gate.
  No recording starts from the webhook for a tenant past the billing gate or marked for deletion.
- Public replay page and media follow the public page rules: 410 without billing, 404 once the account is marked for deletion.
- Replay mails go through the outbox like every registrant mail: suppressions, billing hold, daily mail cap.
  `test_to` refuses a suppressed address.
- GDPR: the tenant export has a `recordings` section (rows only). `DELETE /v1/webinars/{id}` deletes the recording
  files under `t/{tenant}/w/{webinar}/` before the rows (502 `storage_error`, nothing deleted, when the bucket fails).
  The retention worker erases an account 30 days after `DELETE /v1/tenant`: first everything under `t/{tenant}/` in
  the bucket, then the tenant row (rows cascade). A bucket failure keeps the tenant for the next hourly pass.

## Egress and server sizing

Egress needs Redis (LiveKit dispatches jobs through it): `redis` in both compose files, `redis:` in both LiveKit
configs. Egress runs with host networking and `SYS_ADMIN` (Chrome sandbox). In production its config is
`deploy/egress.prod.yaml`, rendered by `scripts/activate.sh` into `/opt/webinarclose/egress.yaml` (600).

One 1080p30 room composite (speaker layout, one 720p host camera) measured **2.5 to 6 CPU cores (typically 3 to 4) and 1.0 to 1.4 GB RAM**
in the egress container (docker stats every 5 s while recording, three runs on a busy host). A 2 vCPU server cannot record next to
LiveKit; put egress and the transcode on a 4+ dedicated vCPU machine, or a second server that joins the same Redis.
Egress refuses a new job when its `cpu_cost` budget is used up (`room_composite_cpu_cost: 3`), so a full
server fails a recording (status `failed`, error logged) instead of degrading the live room.
