# Caddy with the layer4 app (github.com/mholt/caddy-l4), so TURN over TLS can share port 443 with HTTPS:
# connections whose TLS SNI is the TURN host (WC_TURN_HOST) go to LiveKit TURN, everything else to the normal sites.
# Versions are pinned; bump all three together and rebuild (activate.sh builds it on deploy).
FROM caddy:2.11.9-builder-alpine AS build
RUN xcaddy build v2.11.9 --with github.com/mholt/caddy-l4@v0.1.3

FROM caddy:2.11.9-alpine
COPY --from=build /usr/bin/caddy /usr/bin/caddy
