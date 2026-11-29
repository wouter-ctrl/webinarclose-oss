#!/usr/bin/env bash
# Local proof of TURN over TLS on 443 with SNI routing (the production layout of deploy/Caddyfile).
# Everything runs in a private network namespace (docker --network none, loopback only): port 443 of this
# machine is not touched and nothing goes out. Needs sudo -n (docker, nsenter), Google Chrome, playwright-core.
# Usage: scripts/turn-tls/run.sh            Output: e2e-artifacts/turn-tls/
set -euo pipefail
cd "$(dirname "$0")/../.."
ROOT=$PWD OUT=$PWD/e2e-artifacts/turn-tls
mkdir -p "$OUT"
LK=wcturn-livekit CADDY=wcturn-caddy IMG=webinarclose-caddy:l4-test
cleanup() { [ -n "${CLIENT_HOLDER:-}" ] && sudo -n kill $CLIENT_HOLDER 2>/dev/null; sudo -n docker logs $LK > "$OUT/livekit.log" 2>&1 || true; sudo -n docker logs $CADDY > "$OUT/caddy.log" 2>&1 || true; sudo -n docker rm -f $LK $CADDY >/dev/null 2>&1 || true; }
trap cleanup EXIT
sudo -n docker rm -f $LK $CADDY >/dev/null 2>&1 || true
sudo -n docker image inspect $IMG >/dev/null 2>&1 || sudo -n docker build -t $IMG deploy/caddy
sudo -n docker run -d --name $CADDY --network none -v "$ROOT/scripts/turn-tls/Caddyfile:/etc/caddy/Caddyfile:ro" $IMG >/dev/null
PID=$(sudo -n docker inspect -f '{{.State.Pid}}' $CADDY)
# Two private namespaces joined by a veth pair: server (LiveKit + Caddy) 10.99.0.1, viewer browser 10.99.0.2,
# like a remote viewer on the internet. (One shared namespace does not work: Chrome then has the SFU address
# itself and never asks TURN for a permission to it.)
sudo -n unshare -n sleep 900 & CLIENT_HOLDER=$!
sleep 0.5
CPID=$(pgrep -P $CLIENT_HOLDER sleep || echo $CLIENT_HOLDER)
sudo -n nsenter --net=/proc/$PID/ns/net -- sh -c "ip link add wc0 type veth peer name wc1 netns $CPID && ip addr add 10.99.0.1/24 dev wc0 && ip link set wc0 up"
sudo -n nsenter --net=/proc/$CPID/ns/net -- sh -c 'ip addr add 10.99.0.2/24 dev wc1 && ip link set wc1 up && ip link set lo up'
sudo -n docker run -d --name $LK --network container:$CADDY -e 'LIVEKIT_KEYS=turnkey: turnsecret_turnsecret_turnsecret_00' \
  -v "$ROOT/scripts/turn-tls/livekit.yaml:/etc/livekit.yaml:ro" livekit/livekit-server:v1.13.11 --config /etc/livekit.yaml >/dev/null
sleep 3
# Chrome verifies the TURN server certificate. Production has a Let's Encrypt one; here Caddy's local CA signs it,
# so tell the test Chrome to accept chains with exactly that CA's intermediate (by SPKI hash; the root is not sent).
SPKI=$(sudo -n docker exec $CADDY cat /data/caddy/pki/authorities/local/intermediate.crt | openssl x509 -pubkey -noout \
  | openssl pkey -pubin -outform der | openssl dgst -sha256 -binary | openssl base64 -A)
# Names for the test, in a private mount namespace (this machine's /etc/hosts is not changed): the TURN name must
# resolve to the non-loopback address, or the kernel drops Chrome's TURN connection (source 10.99.0.1 -> 127.0.0.1).
HOSTS=$OUT/hosts
printf '127.0.0.1 localhost %s\n10.99.0.1 turn.wc.test web.test\n' "$(hostname)" > "$HOSTS"
# In the viewer namespace, as this user (Chrome refuses to run as root without --no-sandbox).
sudo -n nsenter --net=/proc/$CPID/ns/net -- unshare -m sh -c "mount --bind '$HOSTS' /etc/hosts && exec sudo -n -u '$(id -un)' env -u DATABASE_URL \
  HOME='$HOME' PATH='$PATH' OUT='$OUT' CHROME_SPKI='$SPKI' '$ROOT/node_modules/.bin/tsx' '$ROOT/scripts/turn-tls/check.ts'"
