// Usage: npm run create-tenant -- "<name>" [live|test]
import { connect } from '../src/db.js';
import { createTenant } from '../src/keys.js';

const [name, mode = 'test'] = process.argv.slice(2);
if (!name || (mode !== 'live' && mode !== 'test')) {
  console.error('usage: npm run create-tenant -- "<name>" [live|test]');
  process.exit(1);
}
const sql = connect();
const { tenantId, apiKey } = await createTenant(sql, name, mode);
console.log(`tenant_id: ${tenantId}`);
console.log(`api_key:   ${apiKey}`);
console.log('The key is shown once. Only its sha256 hash is stored.');
await sql.end();
