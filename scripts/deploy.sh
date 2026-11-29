#!/usr/bin/env bash
# Usage (from a checkout on your machine): WC_SERVER=root@your-server scripts/deploy.sh [git-ref] [--force]
#   default ref HEAD; --force deploys while a webinar is live (ends it).
# Ships the committed tree of <ref> to the server and activates it. Uncommitted changes are not shipped.
# Env: WC_SERVER (required, ssh target), WC_SSH_KEY (optional identity file), WC_BASE (install dir on the server,
# default /opt/webinarclose; it holds .env, see README "Production on one server").
set -euo pipefail
REF=${1:-HEAD}
SERVER=${WC_SERVER:?set WC_SERVER to the ssh target, e.g. root@203.0.113.10}
BASE=${WC_BASE:-/opt/webinarclose}
SSH=(ssh -o BatchMode=yes ${WC_SSH_KEY:+-i "$WC_SSH_KEY"} "$SERVER")
SHA=$(git rev-parse --short=12 "$REF^{commit}")
git archive --format=tar "$SHA" | "${SSH[@]}" "mkdir -p $BASE/releases/$SHA && tar -x -C $BASE/releases/$SHA"
"${SSH[@]}" "WC_BASE=$BASE bash $BASE/releases/$SHA/scripts/activate.sh $SHA ${2:-}"
