import type { Context, Hono } from 'hono';
import { cors } from 'hono/cors';
import { z } from 'zod';
import { LATEST_PROTOCOL_VERSION } from '@modelcontextprotocol/sdk/types.js';
import type { AgenticCtx } from './agentic.js';
import type { Env } from './http.js';
import { SCOPES } from './scopes.js';
import { inputShape, type ToolDef } from './mcp/tool.js';
import { TOOLS } from './mcp/tools/index.js';

/**
 * Discovery for remote MCP, served only when cfg.remoteMcp and cfg.publicUrl are set:
 * - RFC 9728 protected resource metadata (/mcp is the resource), at the root and at the /mcp suffix path;
 * - RFC 8414 authorization server metadata (this server is its own authorization server, src/oauth.ts);
 * - the MCP server card in the draft SEP shape (spec 2025-11-25 has none yet), built from TOOLS. Draft, may change.
 */
/** Human docs of this install: the OpenAPI spec it serves (every MCP tool is one route in it). */
export const docsUrl = (pub: string) => `${pub}/openapi.yaml`;
const SERVER_VERSION = '0.3.0'; // same as createMcpServer in src/mcp/server.ts

export const protectedResourceMetadata = (pub: string) => ({
  resource: `${pub}/mcp`,
  authorization_servers: [pub],
  scopes_supported: [...SCOPES],
  bearer_methods_supported: ['header'],
  resource_name: 'Webinarclose',
  resource_documentation: docsUrl(pub),
});

export const authorizationServerMetadata = (pub: string) => ({
  issuer: pub,
  authorization_endpoint: `${pub}/oauth/authorize`,
  token_endpoint: `${pub}/oauth/token`,
  registration_endpoint: `${pub}/oauth/register`,
  revocation_endpoint: `${pub}/oauth/revoke`,
  scopes_supported: [...SCOPES],
  response_types_supported: ['code'],
  response_modes_supported: ['query'],
  grant_types_supported: ['authorization_code', 'refresh_token'],
  token_endpoint_auth_methods_supported: ['none', 'client_secret_post'],
  revocation_endpoint_auth_methods_supported: ['none', 'client_secret_post'],
  code_challenge_methods_supported: ['S256'],
  authorization_response_iss_parameter_supported: true,
  service_documentation: docsUrl(pub),
});

const toolCard = (def: ToolDef) => ({
  name: def.name,
  title: def.title,
  description: def.description,
  inputSchema: z.toJSONSchema(z.object(inputShape(def)), { io: 'input', unrepresentable: 'any' }),
  annotations: {
    ...(def.kind === 'read' ? { readOnlyHint: true } : {}),
    ...(def.destructive ? { destructiveHint: true } : {}),
    ...(def.idempotent ? { idempotentHint: true } : {}),
  },
  _meta: { group: def.group, scope: def.scope, rest: def.rest },
});

/** The draft server card (SEP "MCP Server Cards"). Labelled draft: the shape follows the proposal and may change. */
export const serverCard = (pub: string) => ({
  $schema: 'https://static.modelcontextprotocol.io/schemas/mcp-server-card/v1.json',
  version: '1.0',
  protocolVersion: LATEST_PROTOCOL_VERSION,
  serverInfo: { name: 'webinarclose', title: 'Webinarclose', version: SERVER_VERSION },
  description: 'Run webinars from an agent: create and schedule webinars, manage registrants, act during the live session, read results and draft follow-ups.',
  documentationUrl: docsUrl(pub),
  transport: { type: 'streamable-http', endpoint: `${pub}/mcp` },
  capabilities: { tools: { listChanged: false } },
  authentication: { required: true, schemes: ['bearer', 'oauth2'], protected_resource_metadata: `${pub}/.well-known/oauth-protected-resource` },
  tools: TOOLS.map(toolCard),
  _meta: { 'com.webinarclose/status': 'draft', 'com.webinarclose/note': 'Draft server card shape (proposal, not in MCP spec 2025-11-25); it may change.' },
});

export function registerWellKnown(app: Hono<Env>, { cfg }: AgenticCtx): void {
  if (!cfg.remoteMcp || !cfg.publicUrl) return;
  const pub = cfg.publicUrl.replace(/\/+$/, '');
  app.use('/.well-known/*', cors({ origin: '*', allowMethods: ['GET'], maxAge: 86400 }));
  const doc = (body: unknown) => (c: Context) => {
    c.header('Cache-Control', 'public, max-age=300');
    return c.json(body);
  };
  const prm = doc(protectedResourceMetadata(pub));
  app.get('/.well-known/oauth-protected-resource', prm);
  app.get('/.well-known/oauth-protected-resource/mcp', prm);
  app.get('/.well-known/oauth-authorization-server', doc(authorizationServerMetadata(pub)));
  app.get('/.well-known/mcp/server-card.json', doc(serverCard(pub)));
}
