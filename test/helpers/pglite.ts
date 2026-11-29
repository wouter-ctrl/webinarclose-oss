// In-process Postgres (PGlite, WASM) behind a local wire-protocol socket, so these tests need
// no Docker, no network and no credentials. Each call gets a fresh, empty, migrated database.
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import postgres from 'postgres';
import type { AddressInfo } from 'node:net';
import { migrate, type Sql } from '../../src/db.js';

export async function startDb(): Promise<{ sql: Sql; stop: () => Promise<void> }> {
  const db = await PGlite.create();
  const server = new PGLiteSocketServer({ db, host: '127.0.0.1', port: 0 });
  await server.start();
  const { port } = (server as unknown as { server: { address(): AddressInfo } }).server.address();
  // PGlite is single-connection: one pooled connection, transactions still work.
  const sql = postgres({ host: '127.0.0.1', port, user: 'postgres', database: 'postgres', max: 1, onnotice: () => {} });
  await migrate(sql);
  return {
    sql,
    stop: async () => {
      await sql.end();
      await server.stop();
      await db.close();
    },
  };
}
