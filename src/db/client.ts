import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import * as schema from './schema.js';

export type Db = NodePgDatabase<typeof schema>;
export type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];
export type DbOrTx = Db | Tx;

/** One snapshot for a count and a page: repeatable read, read only. */
export const readSnapshot = <T>(db: Db, fn: (tx: Tx) => Promise<T>): Promise<T> =>
  db.transaction(fn, { isolationLevel: 'repeatable read', accessMode: 'read only' });

const TIMESTAMPTZ = 1184;
const DATE = 1082;
const NUMERIC_ARRAY = 1231;
const TEXT_ARRAY = 1009 as never; // missing from pg-types' TypeId union

// numeric (1700) stays a string by default; timestamptz and date stay raw text too;
// numeric[] would come back as floats, so it is read as an array of strings
const types = {
  getTypeParser: ((oid: number, format?: 'text' | 'binary') =>
    oid === TIMESTAMPTZ || oid === DATE
      ? (v: string) => v
      : oid === NUMERIC_ARRAY
        ? pg.types.getTypeParser(TEXT_ARRAY, 'text')
        : pg.types.getTypeParser(oid, format ?? 'text')) as typeof pg.types.getTypeParser,
};

export function createDb(url: string): { db: Db; pool: pg.Pool } {
  const pool = new pg.Pool({ connectionString: url, types, connectionTimeoutMillis: 5000 });
  // an idle client dropped by the server emits 'error'; unhandled, it would crash the process
  pool.on('error', (err) => console.error('idle database client error:', err.message));
  return { db: drizzle({ client: pool, schema }), pool };
}
