import pg from 'pg';

// Return BIGINT (revisions) as JS numbers; they stay far below 2^53.
pg.types.setTypeParser(20, (v) => Number(v));

export type Pool = pg.Pool;
export type Client = pg.PoolClient;

export function createPool(connectionString: string): Pool {
  return new pg.Pool({ connectionString, max: 10 });
}

export async function withTx<T>(
  pool: Pool,
  fn: (c: Client) => Promise<T>,
  mode: 'READ WRITE' | 'REPEATABLE READ, READ ONLY' = 'READ WRITE',
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query(mode === 'READ WRITE' ? 'BEGIN' : `BEGIN ISOLATION LEVEL ${mode}`);
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    client.release();
  }
}
