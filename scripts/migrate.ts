import { connect, migrate } from '../src/db.js';

const sql = connect();
const applied = await migrate(sql);
console.log(applied.length ? `applied: ${applied.join(', ')}` : 'up to date');
await sql.end();
