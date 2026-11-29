import postgres from 'postgres';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

export type Sql = postgres.Sql;

export function connect(url = process.env.WC_DATABASE_URL): Sql {
  if (!url) throw new Error('WC_DATABASE_URL is not set');
  refuseShellDb(url);
  return postgres(url, { onnotice: () => {} });
}

/**
 * A generic DATABASE_URL in the shell often belongs to another app. Never let tests or
 * migrations touch it: refuse any URL on that server: same host, or the same Supabase project ref
 * (direct host db.<ref>.supabase.co or pooler user postgres.<ref>).
 */
export function refuseShellDb(url: string, prod = process.env.DATABASE_URL): void {
  if (!prod) return;
  const p = new URL(prod), u = new URL(url);
  const ref = /(?:^db\.|^postgres\.)([a-z0-9]{20})/.exec(p.hostname)?.[1] ?? /^postgres\.([a-z0-9]{20})$/.exec(p.username)?.[1];
  if (u.hostname === p.hostname || (ref && (u.hostname.includes(ref) || u.username.includes(ref))))
    throw new Error(`refusing ${u.hostname}: that is the database in DATABASE_URL, use your own WC_DATABASE_URL`);
}

const migrationsDir = new URL('../migrations/', import.meta.url).pathname;

/** Applies migrations/*.sql in name order, each once, inside a transaction. */
export async function migrate(sql: Sql): Promise<string[]> {
  await sql`create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())`;
  const done = new Set((await sql<{ name: string }[]>`select name from schema_migrations`).map((r) => r.name));
  const applied: string[] = [];
  for (const name of (await readdir(migrationsDir)).filter((f) => f.endsWith('.sql')).sort()) {
    if (done.has(name)) continue;
    const body = await readFile(join(migrationsDir, name), 'utf8');
    await sql.begin(async (tx) => {
      await tx.unsafe(body).simple(); // simple protocol: one file holds many statements
      await tx`insert into schema_migrations (name) values (${name})`;
    });
    applied.push(name);
  }
  return applied;
}
