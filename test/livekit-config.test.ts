import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// 2026-11-27: the dev LiveKit bound to 127.0.0.1 only and offered zero ICE candidates (loopback is
// dropped by default), so no browser on the host could ever get media. Found by scripts/e2e-local.sh.
describe('livekit.yaml (dev)', () => {
  it('offers loopback candidates when it only binds to 127.0.0.1', () => {
    const y = readFileSync('livekit.yaml', 'utf8');
    expect(y).toMatch(/bind_addresses:\s*\n\s*- 127\.0\.0\.1\s*\n/);
    expect(y).toMatch(/^\s+enable_loopback_candidate: true$/m);
  });

  it('is not used in production (prod config advertises the public interface)', () => {
    expect(readFileSync('deploy/livekit.prod.yaml', 'utf8')).not.toMatch(/enable_loopback_candidate: true/);
  });

describe('production 443 layout', () => {
  it('LiveKit TURN/TLS sits behind Caddy on the same name the Caddyfile routes by SNI', () => {
    const lk = readFileSync('deploy/livekit.prod.yaml', 'utf8'), caddy = readFileSync('deploy/Caddyfile', 'utf8');
    const port = lk.match(/^\s+tls_port: (\d+)$/m)![1]!;
    // Both name the TURN host through WC_TURN_HOST: activate.sh renders it into livekit.yaml, Caddy reads it from env.
    expect(lk).toMatch(/^\s+domain: __WC_TURN_HOST__$/m);
    expect(readFileSync('scripts/activate.sh', 'utf8')).toContain('s/__WC_TURN_HOST__/$WC_TURN_HOST/');
    expect(lk).toMatch(/^\s+external_tls: true$/m);
    expect(caddy).toContain('@turn tls sni {$WC_TURN_HOST}');
    expect(caddy).toContain(`proxy tcp/127.0.0.1:${port}`);
    expect(caddy).toMatch(/^\{\$WC_TURN_HOST\} \{/m); // a site block, so Caddy gets its certificate
    expect(readFileSync('deploy/compose.prod.yml', 'utf8')).toContain('WC_TURN_HOST: ${WC_TURN_HOST:?}');
    // The local proof uses the same shape.
    expect(readFileSync('scripts/turn-tls/Caddyfile', 'utf8')).toMatch(/listener_wrappers \{\s+layer4 \{/);
  });
  it('compose builds the l4 Caddy and rotates every container log', () => {
    const c = readFileSync('deploy/compose.prod.yml', 'utf8');
    expect(c).toMatch(/caddy:\n(?:.*\n)*?\s+build: caddy\n/);
    expect(c.match(/logging: \*logging/g)).toHaveLength(4);
    expect(c).toMatch(/max-size: 50m/);
  });
});
});
