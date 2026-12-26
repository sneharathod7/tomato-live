import { readFile } from 'node:fs/promises';
import pg from 'pg';

pg.types.setTypeParser(pg.types.builtins.INT8, Number);

export type Db = pg.Pool;

/** A transaction plus work to run only once it has committed (such as publishing events). */
export interface Tx {
  query: pg.PoolClient['query'];
  afterCommit(work: () => unknown): void;
}

export function createDb(url: string, poolSize: number, onError: (err: Error) => void): Db {
  const pool = new pg.Pool({
    connectionString: url,
    max: poolSize,
    // Close idle connections so a scale-to-zero database can actually sleep.
    idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: 15_000,
  });
  // A database that suspends drops idle connections. That is expected, not fatal.
  pool.on('error', onError);
  return pool;
}

export async function withTx<T>(db: Db, work: (tx: Tx) => Promise<T>): Promise<T> {
  const client = await db.connect();
  const later: (() => unknown)[] = [];
  let failure: Error | undefined;
  try {
    await client.query('BEGIN');
    const result = await work({
      query: client.query.bind(client) as pg.PoolClient['query'],
      afterCommit: (fn) => later.push(fn),
    });
    await client.query('COMMIT');
    for (const fn of later) await fn();
    return result;
  } catch (err) {
    failure = err as Error;
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    // Discard the connection if it broke; AppErrors leave it healthy.
    const broken = failure !== undefined && 'code' in failure && String(failure.code).startsWith('08');
    client.release(broken);
  }
}

/** Idempotent schema setup. The advisory lock stops two instances racing at boot. */
export async function migrate(db: Db): Promise<void> {
  const sql = await readFile(new URL('../db/schema.sql', import.meta.url), 'utf8');
  await withTx(db, async (tx) => {
    await tx.query('SELECT pg_advisory_xact_lock(727274)');
    await tx.query(sql);
  });
}
