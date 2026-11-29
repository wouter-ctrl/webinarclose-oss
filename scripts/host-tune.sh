#!/usr/bin/env bash
# Runs ON THE SERVER as root, from scripts/activate.sh on every deploy (idempotent).
# Larger UDP socket buffers: the kernel default (212 kB) drops packets when LiveKit forwards video to many viewers.
# Values from LiveKit's deployment guide (net.core.rmem_max/wmem_max 5 MB).
set -euo pipefail
F=${WC_SYSCTL_FILE:-/etc/sysctl.d/60-webinarclose-udp.conf}
SYSCTL=${WC_SYSCTL:-sysctl} # tests pass WC_SYSCTL=echo: these keys are global, never set them on a dev box
WANT='# webinarclose: UDP buffers for LiveKit (scripts/host-tune.sh)
net.core.rmem_max = 5000000
net.core.wmem_max = 5000000'
if [ "$(cat "$F" 2>/dev/null)" != "$WANT" ]; then
  printf '%s\n' "$WANT" > "$F"
  $SYSCTL -q -p "$F"
  echo "host-tune: applied $F"
fi
