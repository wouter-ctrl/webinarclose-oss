#!/usr/bin/env bash
# Local end-to-end runs. Usage: scripts/e2e-local.sh [core|replays|all] (default all).
# core: real API process + worker, local Postgres (WC_DATABASE_URL), the dev LiveKit, a mail stub on 127.0.0.1:3199
#   and headless Chrome. Needs `docker compose up -d` (webinarclose-dev), port 3150 free. About 6 minutes.
# replays: its own compose project wc-replays-e2e (redis, RustFS bucket, LiveKit on 7890, egress) next to the dev
#   stack, API on 3151. Live webinar -> egress MP4 -> transcode -> segmented replay mails -> replay on a phone ->
#   old MP4 upload to an on-demand webinar -> gated registration -> funnel. Removes its containers at the end.
#   DOCKER="sudo -n docker" when your user is not in the docker group.
# Both need Google Chrome (CHROME=...) and playwright-core (PLAYWRIGHT_CORE=/path/to/playwright-core/index.mjs).
# Output: e2e-artifacts/ and e2e-artifacts/replays/.
set -euo pipefail
cd "$(dirname "$0")/.."
MODE=${1:-all}
# A DATABASE_URL in your shell may point at another database: never pass it on.
run() { env -u DATABASE_URL bash -c "node_modules/.bin/tsx --env-file=.env scripts/migrate.ts && node_modules/.bin/tsx --env-file=.env scripts/$1"; }
case "$MODE" in
  core) run e2e-local.ts ;;
  replays) run e2e-replays.ts ;;
  all) run e2e-local.ts && run e2e-replays.ts ;;
  *) echo "usage: $0 [core|replays|all]"; exit 2 ;;
esac
