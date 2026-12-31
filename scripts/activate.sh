#!/usr/bin/env bash
# Runs ON THE SERVER: WC_BASE=/opt/webinarclose bash $WC_BASE/releases/<sha>/scripts/activate.sh <sha> [--force]
# Reads $WC_BASE/.env (WC_API_HOST, WC_LK_HOST, WC_TURN_HOST, optional WC_PUBLIC_NIC, LiveKit keys, ...).
# Builds the API image, runs migrations, starts the stack, health-checks over HTTPS,
# and switches back to the previous release when the check fails.
# Refuses to run while a webinar is live: restarting LiveKit drops every viewer (the webinar pauses until the host is
# back) and swapping the API drops webhooks and joins. --force deploys anyway.
set -euo pipefail
R=$1
FORCE=${2:-}
BASE=${WC_BASE:-/opt/webinarclose}
export WC_BASE=$BASE # compose.prod.yml mounts files from here
[ -d "$BASE/releases/$R" ] || { echo "no release $R"; exit 1; }
PREV=$(basename "$(readlink "$BASE/current" 2>/dev/null)" 2>/dev/null || true)
set -a; . "$BASE/.env"; set +a
: "${WC_API_HOST:?set WC_API_HOST in $BASE/.env}" "${WC_LK_HOST:?set WC_LK_HOST in $BASE/.env}" "${WC_TURN_HOST:?set WC_TURN_HOST in $BASE/.env}"

compose() { WC_RELEASE=$1 docker compose -p webinarclose --env-file "$BASE/.env" -f "$BASE/releases/$1/deploy/compose.prod.yml" "${@:2}"; }
# Live webinars right now; empty when Postgres is not up yet (first deploy), which counts as none.
live_count() { docker exec webinarclose-postgres-1 psql -U webinarclose -d webinarclose -tAc "select count(*) from webinars where status = 'live'" 2>/dev/null || true; }
refuse_if_live() {
  local n; n=$(live_count)
  if [ "${n:-0}" != "0" ] && [ "$FORCE" != "--force" ]; then
    echo "refusing: $n webinar(s) live right now ($1 would end them). Deploy after they end, or pass --force."
    exit 3
  fi
}
up() {
  local old oldc olde; old=$(cat "$BASE/livekit.yaml" 2>/dev/null || true); oldc=$(cat "$BASE/Caddyfile" 2>/dev/null || true); olde=$(cat "$BASE/egress.yaml" 2>/dev/null || true)
  cp "$BASE/releases/$1/deploy/Caddyfile" "$BASE/Caddyfile"
  sed -e "s/__LIVEKIT_API_KEY__/$LIVEKIT_API_KEY/" -e "s/__WC_PUBLIC_NIC__/${WC_PUBLIC_NIC:-eth0}/" -e "s/__WC_TURN_HOST__/$WC_TURN_HOST/" \
    "$BASE/releases/$1/deploy/livekit.prod.yaml" > "$BASE/livekit.yaml"
  (umask 077; sed -e "s/__LIVEKIT_API_KEY__/$LIVEKIT_API_KEY/" -e "s/__LIVEKIT_API_SECRET__/$LIVEKIT_API_SECRET/" "$BASE/releases/$1/deploy/egress.prod.yaml" > "$BASE/egress.yaml")
  chmod 640 "$BASE/egress.yaml" # egress runs as uid 1001, gid 0: group-readable, never world-readable
  compose "$1" up -d --remove-orphans
  # A changed livekit.yaml does not recreate the container; restart it then (this drops live rooms, so check again:
  # a webinar may have gone live during the build).
  if [ "$old" != "$(cat "$BASE/livekit.yaml")" ]; then refuse_if_live "restarting LiveKit"; docker restart webinarclose-livekit-1 >/dev/null; fi
  # Same for egress.yaml (a restart ends running recordings, which only happen while a webinar is live).
  if [ "$olde" != "$(cat "$BASE/egress.yaml")" ]; then refuse_if_live "restarting egress"; docker restart webinarclose-egress-1 >/dev/null; fi
  [ "$oldc" = "$(cat "$BASE/Caddyfile")" ] || docker exec webinarclose-caddy-1 caddy reload --config /etc/caddy/Caddyfile >/dev/null
}
healthy() {
  for _ in $(seq 30); do
    curl -fsS -o /dev/null "https://$WC_API_HOST/health" && curl -fsS -o /dev/null "https://$WC_LK_HOST/" && return 0
    sleep 2
  done
  return 1
}

# A healthy API can still refuse every buyer: from 9 to 21 December 2026 a Stripe setting did, unnoticed.
sellable() { compose "$1" exec -T api node_modules/.bin/tsx scripts/checkout-smoke.ts; }

refuse_if_live "this deploy"
compose "$R" build api caddy
bash "$BASE/releases/$R/scripts/host-tune.sh"
compose "$R" up -d --wait postgres
# Migrations are forward-only: a rollback runs old code on the new schema, so keep migrations additive.
compose "$R" run --rm --no-deps api node_modules/.bin/tsx scripts/migrate.ts
up "$R"
if healthy && sellable "$R"; then
  ln -sfn "$BASE/releases/$R" "$BASE/current"
  echo "live: $R (previous: ${PREV:-none})"
else
  echo "health or checkout check failed for $R (a checkout failure can also come from a setting in $BASE/.env, which a rollback does not undo)"
  if [ -n "$PREV" ]; then up "$PREV" && healthy && echo "rolled back to $PREV"; fi
  exit 1
fi
