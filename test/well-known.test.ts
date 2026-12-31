import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { OAuthMetadataSchema, OAuthProtectedResourceMetadataSchema } from '@modelcontextprotocol/sdk/shared/auth.js';
import { LATEST_PROTOCOL_VERSION } from '@modelcontextprotocol/sdk/types.js';
import { createApp, type Config } from '../src/app.js';
import { TOOLS } from '../src/mcp/tools/index.js';
import { startDb } from './helpers/pglite.js';

// Discovery (src/well-known.ts): RFC 9728 protected resource metadata, RFC 8414 authorization server metadata, the draft
// MCP server card from TOOLS, and the 401 on /mcp that points at the metadata.

const PUB = 'https://wc.example';
const cfg: Config = { livekitUrl: 'ws://127.0.0.1:1', livekitApiKey: 'devkey', livekitApiSecret: 'x'.repeat(32), publicUrl: PUB, remoteMcp: true };
let db: Awaited<ReturnType<typeof startDb>>;
let app: ReturnType<typeof createApp>;

beforeAll(async () => {
  db = await startDb();
  app = createApp(db.sql, cfg, { rooms: { deleteRoom: async () => {} } });
}, 60_000);
afterAll(async () => db.stop());

const json = async (path: string) => {
  const res = await app.request(path);
  expect(res.status, path).toBe(200);
  return { res, body: (await res.json()) as any };
};

describe('RFC 9728 protected resource metadata', () => {
  it('is served at the root and at the /mcp suffix, naming /mcp as the resource and this server as its authorization server', async () => {
    for (const path of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp']) {
      const { res, body } = await json(path);
      expect(OAuthProtectedResourceMetadataSchema.parse(body)).toBeTruthy();
      expect(body).toMatchObject({ resource: `${PUB}/mcp`, authorization_servers: [PUB], scopes_supported: ['read', 'write', 'admin'], bearer_methods_supported: ['header'] });
      expect(res.headers.get('Access-Control-Allow-Origin')).toBe('*');
    }
  });
});

describe('RFC 8414 authorization server metadata', () => {
  it('advertises S256 only, code + refresh grants, none + client_secret_post, and the scopes', async () => {
    const { body } = await json('/.well-known/oauth-authorization-server');
    expect(OAuthMetadataSchema.parse(body)).toBeTruthy();
    expect(body).toMatchObject({
      issuer: PUB,
      authorization_endpoint: `${PUB}/oauth/authorize`, token_endpoint: `${PUB}/oauth/token`,
      registration_endpoint: `${PUB}/oauth/register`, revocation_endpoint: `${PUB}/oauth/revoke`,
      response_types_supported: ['code'], code_challenge_methods_supported: ['S256'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      token_endpoint_auth_methods_supported: ['none', 'client_secret_post'],
      scopes_supported: ['read', 'write', 'admin'],
    });
  });
});

describe('draft MCP server card', () => {
  it('lists every tool from TOOLS with its input schema, and is labelled draft', async () => {
    const { body } = await json('/.well-known/mcp/server-card.json');
    expect(body.tools.map((t: { name: string }) => t.name)).toEqual(TOOLS.map((t) => t.name));
    expect(body).toMatchObject({
      protocolVersion: LATEST_PROTOCOL_VERSION, serverInfo: { name: 'webinarclose' },
      transport: { type: 'streamable-http', endpoint: `${PUB}/mcp` },
      authentication: { required: true },
      _meta: { 'com.webinarclose/status': 'draft' },
    });
    const create = body.tools.find((t: { name: string }) => t.name === 'create_webinar');
    expect(create.inputSchema.type).toBe('object');
    expect(Object.keys(create.inputSchema.properties)).toEqual(expect.arrayContaining(['title', 'starts_at', 'dry_run', 'idempotency_key']));
    expect(create._meta).toMatchObject({ group: 'Webinars', scope: 'write', rest: 'POST /v1/webinars' });
    const list = body.tools.find((t: { name: string }) => t.name === 'list_webinars');
    expect(list.annotations).toMatchObject({ readOnlyHint: true });
    expect(create.annotations).toEqual({ title: 'Create webinar', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
  });
});

describe('/mcp 401', () => {
  it('points clients at the protected resource metadata (WWW-Authenticate resource_metadata)', async () => {
    for (const h of [{}, { Authorization: 'Bearer wc_test_nope' }] as Record<string, string>[]) {
      const res = await app.request('/mcp', {
        method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...h },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      });
      expect(res.status).toBe(401);
      expect(res.headers.get('WWW-Authenticate')).toBe(`Bearer resource_metadata="${PUB}/.well-known/oauth-protected-resource"`);
    }
  });
});
