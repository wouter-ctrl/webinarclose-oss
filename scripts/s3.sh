# Sourced by pg-backup.sh and restore-test.sh. Minimal S3 client (PUT/GET, path-style) on curl --aws-sigv4,
# for R2 or Hetzner Object Storage. Needs WC_BACKUP_S3_ENDPOINT (https://<account>.r2.cloudflarestorage.com or
# https://fsn1.your-objectstorage.com), WC_BACKUP_S3_BUCKET, WC_BACKUP_S3_ACCESS_KEY_ID, WC_BACKUP_S3_SECRET_ACCESS_KEY;
# optional WC_BACKUP_S3_REGION (auto) and WC_BACKUP_S3_PREFIX (webinarclose/).
s3_enabled() { [ -n "${WC_BACKUP_S3_ENDPOINT:-}" ] && [ -n "${WC_BACKUP_S3_BUCKET:-}" ] && [ -n "${WC_BACKUP_S3_ACCESS_KEY_ID:-}" ] && [ -n "${WC_BACKUP_S3_SECRET_ACCESS_KEY:-}" ]; }
s3_url() { printf '%s/%s/%s%s' "${WC_BACKUP_S3_ENDPOINT%/}" "$WC_BACKUP_S3_BUCKET" "${WC_BACKUP_S3_PREFIX-webinarclose/}" "$1"; }
s3_curl() { # s3_curl <key> [curl args...]; the key pair goes to curl through a config on stdin, never on the command line
  local key=$1; shift
  printf 'user = "%s:%s"\n' "$WC_BACKUP_S3_ACCESS_KEY_ID" "$WC_BACKUP_S3_SECRET_ACCESS_KEY" | curl -K - -fsS --retry 3 \
    --aws-sigv4 "aws:amz:${WC_BACKUP_S3_REGION:-auto}:s3" "$@" "$(s3_url "$key")"
}
s3_put() { # s3_put <file> <key>
  s3_curl "$2" -X PUT -H "x-amz-content-sha256: $(sha256sum "$1" | cut -d' ' -f1)" --upload-file "$1" -o /dev/null
}
s3_get() { # s3_get <key> <file>
  s3_curl "$1" -H 'x-amz-content-sha256: UNSIGNED-PAYLOAD' -o "$2"
}
