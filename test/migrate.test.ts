import { afterAll, describe, expect, it } from 'vitest';
import { readdir, readFile } from 'node:fs/promises';
import postgres from 'postgres';
import { migrate } from '../src/db.js';
import { createTenant } from '../src/keys.js';
import { startDb } from './helpers/pglite.js';

// Each case runs in its own schema of the per-checkout test database, so it starts from an empty database.
const url = process.env.WC_DATABASE_URL;
const dir = new URL('../migrations/', import.meta.url).pathname;
const schemas: string[] = [];
const admin = url ? postgres(url, { max: 1, onnotice: () => {} }) : undefined;

async function freshDb(name: string) {
  schemas.push(name);
  await admin!.unsafe(`drop schema if exists ${name} cascade; create schema ${name}`);
  return postgres(url!, { max: 1, onnotice: () => {}, connection: { search_path: name } });
}

/** Applies files by hand and records them, the way an older checkout left its database. */
async function applyAs(sql: postgres.Sql, files: { name: string; body: string }[]) {
  await sql`create table schema_migrations (name text primary key, applied_at timestamptz not null default now())`;
  for (const f of files) {
    await sql.unsafe(f.body).simple();
    await sql`insert into schema_migrations (name) values (${f.name})`;
  }
}

const read = async (name: string) => ({ name, body: await readFile(dir + name, 'utf8') });
const columns = async (sql: postgres.Sql) =>
  (await sql<{ column_name: string }[]>`select column_name from information_schema.columns
    where table_schema = current_schema() and table_name = 'webinars' and column_name in ('paused_at', 'host_track_at') order by 1`).map((r) => r.column_name);

afterAll(async () => {
  for (const s of schemas) await admin?.unsafe(`drop schema if exists ${s} cascade`);
  await admin?.end();
});

describe.skipIf(!url)('migrate', () => {
  it('a fresh database applies every migration in order, once', async () => {
    const sql = await freshDb('mig_fresh');
    try {
      const all = (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort();
      expect(await migrate(sql)).toEqual(all);
      expect(await columns(sql)).toEqual(['host_track_at', 'paused_at']);
      expect(await migrate(sql)).toEqual([]);
    } finally { await sql.end(); }
  });

  it('a database at main (001-007) gets every later migration in order, once', async () => {
    const sql = await freshDb('mig_main');
    try {
      const all = (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort();
      await applyAs(sql, await Promise.all(all.filter((f) => f < '008').map(read)));
      expect(await columns(sql)).toEqual([]);
      expect(await migrate(sql)).toEqual(all.filter((f) => f >= '008'));
      expect(await columns(sql)).toEqual(['host_track_at', 'paused_at']);
      expect(await migrate(sql)).toEqual([]);
    } finally { await sql.end(); }
  });

  it('a database that ran PR #10 before the rebase (as 007_resume.sql) still migrates', async () => {
    const sql = await freshDb('mig_pr10');
    try {
      const all = (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort();
      const old = { name: '007_resume.sql', body: (await read('009_resume.sql')).body.replaceAll('if not exists ', '') };
      await applyAs(sql, [...(await Promise.all(all.filter((f) => f < '007').map(read))), old]);
      expect(await migrate(sql)).toEqual(['007_funnel.sql', ...all.filter((f) => f >= '008')]);
      expect(await columns(sql)).toEqual(['host_track_at', 'paused_at']);
    } finally { await sql.end(); }
  });
});

describe('018_plan_scale', () => {
  it('lets tenants be on scale, still rejects unknown plans, and keeps one tenants_plan_check', async () => {
    const db = await startDb();
    try {
      const { tenantId } = await createTenant(db.sql, 'Scale BV', 'test');
      await db.sql`update tenants set plan = 'scale' where id = ${tenantId}`;
      expect((await db.sql`select plan from tenants where id = ${tenantId}`)[0]).toEqual({ plan: 'scale' });
      await expect(db.sql`update tenants set plan = 'enterprise' where id = ${tenantId}`).rejects.toMatchObject({ code: '23514' });
      const checks = await db.sql`select conname from pg_constraint where conname = 'tenants_plan_check' and conrelid = 'tenants'::regclass`;
      expect(checks).toHaveLength(1);
    } finally {
      await db.stop();
    }
  });
});
