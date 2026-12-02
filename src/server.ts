import { serve } from '@hono/node-server';
import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { connect } from './db.js';
import { resendSender, startOutbox } from './mail.js';
import { sweepStale } from './agent.js';
import { startLiveMonitor } from './live.js';
import { RoomServiceClient } from 'livekit-server-sdk';
import { startWebhooks } from './webhooks.js';
import { recordingPurgeMode, startRecordingRetention, startRetention } from './retention.js';
import { onRecordingReady } from './replays.js';
import { storageClient } from './storage.js';
import { startTranscoder } from './transcode.js';

const hostname = process.env.HOST ?? '127.0.0.1';
const port = Number(process.env.PORT ?? 3150);
const cfg = loadConfig();
const sql = connect();
serve({ fetch: createApp(sql, cfg).fetch, hostname, port }, () =>
  console.log(`webinarclose API on http://${hostname}:${port}`),
);
if (cfg.mail && cfg.publicUrl) startOutbox(sql, { send: resendSender(cfg.mail), from: cfg.mail.from, publicUrl: cfg.publicUrl });
else console.warn('mail off: set RESEND_API_KEY and WC_PUBLIC_URL to send confirmations and reminders (they queue in mail_outbox meanwhile)');
startLiveMonitor(sql, new RoomServiceClient(cfg.livekitUrl, cfg.livekitApiKey, cfg.livekitApiSecret));
void sweepStale(sql, new Date()).catch(() => {}); // agent runs a restart left 'running' (src/agent.ts); age-guarded, so safe with several processes
startWebhooks(sql); // webhook deliveries (src/webhooks.ts): signed, retried with backoff, resolved once, private addresses refused, connected to the checked address
const storage = cfg.storage ? storageClient(cfg.storage) : undefined;
startRetention(sql, { storage }); // events 90 d, payload identities 7 d, deleted tenants 30 d (and their recording files); always on
if (storage) {
  startTranscoder(sql, {
    storage, keepOriginals: process.env.WC_KEEP_ORIGINALS === 'true', workDir: process.env.WC_TRANSCODE_DIR || undefined,
    preset: process.env.WC_TRANSCODE_PRESET || undefined, ladderPreset: process.env.WC_TRANSCODE_LADDER_PRESET || undefined,
    threads: Number(process.env.WC_TRANSCODE_THREADS) || undefined, onReady: (id) => onRecordingReady(sql, id).then(() => {}),
  });
  // Daily: deletes expired recordings (plan retention, cancel grace) and queues the 7-day warning mails. WC_RECORDING_PURGE=on|dry-run|off.
  const mode = recordingPurgeMode(process.env.WC_RECORDING_PURGE);
  startRecordingRetention(sql, { storage, mode });
  if (mode !== 'on') console.warn(`recording purge: ${mode} (WC_RECORDING_PURGE)`);
} else console.warn('recordings off: set WC_S3_* to record webinars and host replays');
