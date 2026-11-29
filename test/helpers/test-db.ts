// vitest globalSetup: every checkout gets its own database on the local dev Postgres, so test suites of
// other branches (they truncate tables) never run against the same rows at the same time.
import { execFileSync } from 'node:child_process';
import postgres from 'postgres';

export const testDbName = (branch: string) => `webinarclose_test_${branch.toLowerCase().replace(/[^a-z0-9]+/g, '_').slice(0, 40)}`;

export default async function setup() {
  const base = process.env.WC_DATABASE_URL;
  if (!base) return;
  const u = new URL(base);
  if (!['127.0.0.1', 'localhost'].includes(u.hostname)) throw new Error(`refusing to test against ${u.hostname}`);
  let branch = process.env.WC_TEST_DB_SUFFIX;
  try { branch ??= execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { encoding: 'utf8' }).trim(); } catch { branch = 'local'; }
  // Detached checkouts all report "HEAD": name those after the commit so they do not share one database.
  if (branch === 'HEAD') { try { branch = `head_${execFileSync('git', ['rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim()}`; } catch { /* keep HEAD */ } }
  const name = testDbName(branch!);
  const admin = postgres(base, { max: 1, onnotice: () => {} });
  try {
    const [row] = await admin`select 1 from pg_database where datname = ${name}`;
    if (!row) await admin.unsafe(`create database "${name}"`);
  } finally { await admin.end(); }
  u.pathname = `/${name}`;
  process.env.WC_DATABASE_URL = u.href; // test workers are forked after this and inherit it
}
