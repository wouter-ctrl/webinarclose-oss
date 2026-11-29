#!/usr/bin/env bash
# Proves a backup restores: loads it into a scratch database in the Postgres container, counts rows, drops it.
# The live database is never touched. Usage (on the server, or locally with WC_PG_CONTAINER/WC_ENV_FILE set):
#   scripts/restore-test.sh                 newest off-site backup (needs WC_BACKUP_S3_*)
#   scripts/restore-test.sh <file.sql.gz>   a local dump
# Exits non-zero when the restore fails or the core tables come back empty.
set -euo pipefail
ENV_FILE=${WC_ENV_FILE:-/opt/webinarclose/.env}
[ -f "$ENV_FILE" ] && { set -a; . "$ENV_FILE"; set +a; }
. "$(dirname "$0")/s3.sh"
PG=${WC_PG_CONTAINER:-webinarclose-postgres-1}
SCRATCH=webinarclose_restore_test
TMP=$(mktemp -d); trap 'rm -rf "$TMP"; docker exec "$PG" psql -U webinarclose -d postgres -qc "drop database if exists $SCRATCH" >/dev/null 2>&1 || true' EXIT
if [ $# -ge 1 ]; then SRC=$1
else
  s3_enabled || { echo "no file given and WC_BACKUP_S3_* not set"; exit 2; }
  s3_get latest "$TMP/latest"
  KEY=$(head -1 "$TMP/latest")
  # Exact pg-backup.sh name only: no "/" or "..", so the download stays inside $TMP.
  [[ $KEY =~ ^webinarclose-[0-9]{8}-[0-9]{6}\.sql\.gz$ ]] || { echo "bad latest pointer"; exit 2; }
  SRC=$TMP/$KEY
  s3_get "$KEY" "$SRC"
  echo "restore-test: downloaded $KEY ($(stat -c %s "$SRC") bytes)"
fi
gzip -t "$SRC"
psql_() { docker exec -i "$PG" psql -U webinarclose -v ON_ERROR_STOP=1 -qAt "$@"; }
psql_ -d postgres -c "drop database if exists $SCRATCH" -c "create database $SCRATCH"
gunzip -c "$SRC" | psql_ -d "$SCRATCH" >/dev/null
COUNTS=$(psql_ -d "$SCRATCH" -c "select string_agg(t || '=' || n, ' ' order by t) from (
  select 'tenants' t, count(*) n from tenants union all select 'webinars', count(*) from webinars
  union all select 'registrations', count(*) from registrations union all select 'attendance', count(*) from attendance
  union all select 'mail_outbox', count(*) from mail_outbox union all select 'schema_migrations', count(*) from schema_migrations) x")
echo "restore-test: OK $COUNTS"
case " $COUNTS " in *" schema_migrations=0 "*|*" tenants=0 "*) echo "restore-test: core tables empty"; exit 1 ;; esac
