#!/usr/bin/env bash
# Runs ON THE SERVER from cron (03:15 daily): compressed pg_dump, keeps 7 days in /opt/webinarclose/backups,
# and when WC_BACKUP_S3_* are set in .env also uploads it off-site (scripts/s3.sh) plus a "latest" pointer.
# Old copies off-site: set a lifecycle rule on the bucket (e.g. delete after 30 days); this script never deletes there.
set -euo pipefail
ENV_FILE=${WC_ENV_FILE:-/opt/webinarclose/.env}
[ -f "$ENV_FILE" ] && { set -a; . "$ENV_FILE"; set +a; }
. "$(dirname "$0")/s3.sh"
D=${WC_BACKUP_DIR:-/opt/webinarclose/backups}
PG=${WC_PG_CONTAINER:-webinarclose-postgres-1}
mkdir -p "$D"
NAME="webinarclose-$(date -u +%Y%m%d-%H%M%S).sql.gz"
F="$D/$NAME"
docker exec "$PG" pg_dump -U webinarclose --no-owner webinarclose | gzip > "$F.part"
mv "$F.part" "$F"
chmod 600 "$F"
find "$D" -name 'webinarclose-*.sql.gz' -mtime +6 -delete
if s3_enabled; then
  s3_put "$F" "$NAME"
  printf '%s\n' "$NAME" > "$D/.latest"
  s3_put "$D/.latest" latest
  echo "backup: $NAME ($(stat -c %s "$F") bytes) local + off-site"
else
  echo "backup: $NAME ($(stat -c %s "$F") bytes) local only (WC_BACKUP_S3_* not set)"
fi
