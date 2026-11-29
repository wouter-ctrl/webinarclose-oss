// MCP test helpers: an app on PGlite with a recording LiveKit mock, and MCP clients connected to createMcpServer over
// an in-memory transport whose HTTP calls go straight into app.fetch (no sockets, no network).
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { ParticipantInfo } from 'livekit-server-sdk';
import { createApp, type Config, type Deps } from '../../src/app.js';
import { createTenant } from '../../src/keys.js';
import { apiClient } from '../../src/mcp/client.js';
import { createMcpServer } from '../../src/mcp/server.js';
import type { Scope } from '../../src/scopes.js';
import { startDb } from './pglite.js';

export const TEST_CFG: Config = { livekitUrl: 'ws://127.0.0.1:1', livekitApiKey: 'devkey', livekitApiSecret: 'x'.repeat(32) };

export interface SentData { room: string; data: unknown; raw: Uint8Array; kind: unknown; options: unknown }

/**
 * LiveKit RoomService mock that records sendData / listParticipants / deleteRoom. sendData payloads are decoded
 * (JSON when possible) into `data`. Set participants per room; set failSendData to make sendData throw (LiveKit down).
 */
export function mockRooms() {
  const calls = { sendData: [] as SentData[], listParticipants: [] as string[], deleteRoom: [] as string[] };
  const participants = new Map<string, Partial<ParticipantInfo>[]>();
  const state = { failSendData: false };
  const rooms = {
    deleteRoom: async (room: string) => { calls.deleteRoom.push(room); },
    listParticipants: async (room: string) => { calls.listParticipants.push(room); return (participants.get(room) ?? []) as ParticipantInfo[]; },
    listRooms: async () => [],
    sendData: async (room: string, raw: Uint8Array, kind: unknown, options?: unknown) => {
      if (state.failSendData) throw new Error('livekit unavailable (mock)');
      const text = new TextDecoder().decode(raw);
      let data: unknown = text;
      try { data = JSON.parse(text); } catch { /* not JSON: keep the text */ }
      calls.sendData.push({ room, data, raw, kind, options });
    },
  } satisfies NonNullable<Deps['rooms']>;
  const reset = () => {
    calls.sendData.length = 0; calls.listParticipants.length = 0; calls.deleteRoom.length = 0;
    participants.clear(); state.failSendData = false;
  };
  return { rooms, calls, participants, state, reset };
}
export type RoomsRecorder = ReturnType<typeof mockRooms>;

export type ToolOut = { result: 'ok' | 'error'; error_code?: string; message?: string; data?: any; dry_run?: boolean; status?: number; changes?: { field: string; from: unknown; to: unknown }[] };

/** Calls a tool and returns its structured output. */
export const callTool = async (client: Client, name: string, args: Record<string, unknown> = {}) =>
  (await client.callTool({ name, arguments: args })).structuredContent as ToolOut;

/**
 * Starts PGlite + the app (mock rooms unless deps.rooms is given). connect(apiKey, {scope}) gives an MCP client;
 * outbound collects every URL the MCP client called. Call stop() in afterAll.
 */
export async function startMcpApp(opts: { cfg?: Partial<Config>; deps?: Deps } = {}) {
  const db = await startDb();
  const recorder = mockRooms();
  const app = createApp(db.sql, { ...TEST_CFG, ...opts.cfg }, { rooms: recorder.rooms, ...opts.deps });
  const outbound: string[] = [];
  const appFetch: typeof fetch = async (input, init) => {
    outbound.push(String(input));
    return app.fetch(new Request(input, init));
  };
  const connect = async (apiKey: string, o: { scope?: Scope } = {}) => {
    const server = createMcpServer(apiClient({ baseUrl: 'http://127.0.0.1:3150', apiKey, fetch: appFetch }), o);
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    const client = new Client({ name: 'test', version: '0' });
    await client.connect(ct);
    return client;
  };
  /** Truncates all tenants (cascades to every tenant table) and resets the recorders. */
  const reset = async () => {
    await db.sql`truncate tenants cascade`;
    recorder.reset();
    outbound.length = 0;
  };
  /** A new tenant with one key of the given mode and scope. */
  const tenant = async (name: string, mode: 'live' | 'test' = 'test', scope: Scope = 'admin') => {
    const t = await createTenant(db.sql, name, mode);
    if (scope !== 'admin') await db.sql`update api_keys set scope = ${scope} where tenant_id = ${t.tenantId}`;
    return t;
  };
  return { db, sql: db.sql, app, rooms: recorder, outbound, connect, tool: callTool, reset, tenant, stop: db.stop };
}
