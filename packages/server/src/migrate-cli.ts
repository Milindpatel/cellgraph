import { loadConfig } from './config.js';
import { createPool } from './db.js';
import { migrate } from './migrate.js';

const pool = createPool(loadConfig().DATABASE_URL);
try {
  const applied = await migrate(pool);
  console.log(applied.length ? `applied: ${applied.join(', ')}` : 'database is up to date');
} finally {
  await pool.end();
}
