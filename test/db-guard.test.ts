import { describe, expect, it } from 'vitest';
import { connect, refuseShellDb } from '../src/db.js';

// No database needed: postgres() connects lazily, the guard throws before it.
const PROD = 'postgresql://postgres:pw@db.abcdefghijklmnopqrst.supabase.co:5432/postgres';

describe('refuseShellDb', () => {
  it('refuses the DATABASE_URL host itself', () => {
    expect(() => refuseShellDb('postgres://x:y@db.abcdefghijklmnopqrst.supabase.co:5432/postgres', PROD)).toThrow(/DATABASE_URL/);
  });
  it('refuses the same project through the pooler', () => {
    expect(() => refuseShellDb('postgres://postgres.abcdefghijklmnopqrst:y@aws-0-eu-central-1.pooler.supabase.com:6543/postgres', PROD)).toThrow(/DATABASE_URL/);
  });
  it('lets the local dev database through', () => {
    expect(() => refuseShellDb('postgres://webinarclose:pw@127.0.0.1:5450/webinarclose', PROD)).not.toThrow();
  });
  it('lets another Supabase project through', () => {
    expect(() => refuseShellDb('postgres://postgres:pw@db.zzzzzzzzzzzzzzzzzzzz.supabase.co:5432/postgres', PROD)).not.toThrow();
  });
  it('does nothing when no DATABASE_URL is set (a server without it)', () => {
    expect(() => refuseShellDb('postgres://x:y@db.abcdefghijklmnopqrst.supabase.co/postgres', undefined)).not.toThrow();
  });
  it('connect() applies it, so migrate() can never reach that database', () => {
    const saved = process.env.DATABASE_URL;
    process.env.DATABASE_URL = PROD;
    try {
      expect(() => connect('postgres://x:y@db.abcdefghijklmnopqrst.supabase.co:5432/postgres')).toThrow(/DATABASE_URL/);
    } finally {
      process.env.DATABASE_URL = saved;
    }
  });
});

describe('test database', () => {
  it('is per checkout, never the shared dev database', () => {
    expect(new URL(process.env.WC_DATABASE_URL!).pathname).toMatch(/^\/webinarclose_test_[a-z0-9_]+$/);
  });
});
