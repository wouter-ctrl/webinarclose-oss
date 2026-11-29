import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from 'node:crypto';
import type { Sql } from './db.js';

export const hashKey = (key: string) => createHash('sha256').update(key).digest('hex');

export const mintKey = (mode: 'live' | 'test') => `wc_${mode}_${randomBytes(24).toString('base64url')}`;

/** Stores only the hash and a 4-char hint of a key. */
export async function insertKey(sql: Sql, tenantId: string, key: string, mode: 'live' | 'test') {
  await sql`insert into api_keys (tenant_id, mode, key_hash, key_hint)
            values (${tenantId}, ${mode}, ${hashKey(key)}, ${key.slice(-4)})`;
}

/** Creates a tenant plus one API key. The plaintext key is returned once and never stored. */
export async function createTenant(sql: Sql, name: string, mode: 'live' | 'test' = 'test') {
  const key = mintKey(mode);
  const [tenant] = await sql<{ id: string }[]>`insert into tenants (name) values (${name}) returning id`;
  await insertKey(sql, tenant!.id, key, mode);
  return { tenantId: tenant!.id, apiKey: key };
}

// Sealing the first key of a Stripe-provisioned tenant until the buyer claims it.
// Lookup hash and AES key both derive from the checkout session id, which the database never holds,
// so a database dump alone does not reveal any key.
export const checkoutHash = (sessionId: string) => createHash('sha256').update(`wc-lookup:${sessionId}`).digest('hex');
const sealKey = (sessionId: string) => createHmac('sha256', sessionId).update('wc-claim-v1').digest();

export function seal(plaintext: string, sessionId: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', sealKey(sessionId), iv);
  const ct = Buffer.concat([c.update(plaintext, 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64');
}

export function unseal(sealed: string, sessionId: string): string {
  const buf = Buffer.from(sealed, 'base64');
  const d = createDecipheriv('aes-256-gcm', sealKey(sessionId), buf.subarray(0, 12));
  d.setAuthTag(buf.subarray(12, 28));
  return Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString('utf8');
}
