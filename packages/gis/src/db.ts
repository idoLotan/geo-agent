import pg from 'pg';

export type Pool = pg.Pool;
export type Queryable = Pick<pg.Pool, 'query'> | pg.PoolClient;

// numeric -> JS number (demo-scale values are safe as doubles)
pg.types.setTypeParser(1700, (v) => (v === null ? null : Number(v)));
// bigint (count(*)) -> JS number
pg.types.setTypeParser(20, (v) => (v === null ? null : Number(v)));

export function createPool(connectionString = process.env.DATABASE_URL): Pool {
  if (!connectionString) throw new Error('DATABASE_URL is not set');
  return new pg.Pool({ connectionString, max: 10, statement_timeout: 30_000 } as pg.PoolConfig);
}

export async function withTransaction<T>(pool: Pool, fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}
