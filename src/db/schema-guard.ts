import { readFile } from 'node:fs/promises';
import pg from 'pg';

export type SchemaCheck = { state: 'current' | 'behind' | 'ahead' | 'missing' | 'unreachable' | 'error'; refuse: boolean; message: string };

type Entry = { tag: string; when: number };

const NO_MIGRATIONS: SchemaCheck = {
  state: 'missing',
  refuse: true,
  message: 'Database has no migrations table; run npm run db:migrate against this database first.',
};
const NOT_SEEDED: SchemaCheck = { state: 'missing', refuse: true, message: 'Database is not seeded; run npm run db:seed against this database first.' };

// created_at is the drizzle migrator's copy of the journal's `when`
function compare(db: string | null, entries: Entry[], last: Entry): SchemaCheck {
  if (db === null) return NO_MIGRATIONS; // the table exists but is empty: a failed first db:migrate
  const when = Number(db);
  if (when === last.when) return { state: 'current', refuse: false, message: `Database schema is current (${last.tag}).` };
  if (when > last.when) {
    return { state: 'ahead', refuse: false, message: `Database schema is ahead of this build (${db} > ${last.tag}); starting anyway (an older build during a deploy).` };
  }
  const dbTag = entries.find((e) => e.when === when)?.tag ?? db;
  return {
    state: 'behind',
    refuse: true,
    message: `Database schema is behind this build: the database's last migration is ${dbTag}, this build expects ${last.tag}. Run npm run db:migrate against this database first.`,
  };
}

// a server that answered (any SQLSTATE) refuses; only a server never reached lets the start go on
function failed(e: unknown): SchemaCheck {
  if (e instanceof pg.DatabaseError && e.code === '42P01') return NO_MIGRATIONS;
  if (e instanceof pg.DatabaseError) return { state: 'error', refuse: true, message: `Database refused the schema check (${e.code}: ${e.message}); check DATABASE_URL.` };
  // happy eyeballs' AggregateError has an empty message and only a code
  const reason = e instanceof Error ? e.message || String((e as NodeJS.ErrnoException).code) : String(e);
  return { state: 'unreachable', refuse: false, message: `Could not check the database schema (${reason}); starting anyway.` };
}

/** Is this database migrated to this build's journal, and seeded? Read only; one connection, always closed. */
export async function checkSchema(url: string, journalUrl = new URL('../../drizzle/meta/_journal.json', import.meta.url)): Promise<SchemaCheck> {
  const { entries } = JSON.parse(await readFile(journalUrl, 'utf8')) as { entries: Entry[] };
  const last = entries.at(-1);
  if (!last) throw new Error('The drizzle journal has no migrations');
  const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 5000 });
  try {
    await client.connect();
    const { rows } = await client.query<{ last: string | null }>('SELECT max(created_at)::text AS last FROM drizzle.__drizzle_migrations');
    const verdict = compare(rows[0]?.last ?? null, entries, last);
    if (verdict.refuse) return verdict;
    const heads = await client.query<{ heads: string }>(
      'SELECT (SELECT count(*) FROM inventory_ledger_chain_head) + (SELECT count(*) FROM gl_journal_chain_head) + (SELECT count(*) FROM auth_audit_chain_head) AS heads',
    );
    return Number(heads.rows[0]?.heads) < 3 ? NOT_SEEDED : verdict;
  } catch (e) {
    return failed(e);
  } finally {
    await client.end();
  }
}
