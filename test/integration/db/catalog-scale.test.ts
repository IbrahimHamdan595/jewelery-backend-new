import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Db } from '../../../src/db/client.js';
import { createTestDatabase } from '../../helpers/db.js';

let t: Awaited<ReturnType<typeof createTestDatabase>>;
let db: Db;
beforeAll(async () => {
  t = await createTestDatabase();
  db = t.db;
});
afterAll(() => t.close());

/** The plan as JSON text, inside a transaction so the planner switches are local. */
async function plan(query: string, switches: string[]): Promise<string> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL enable_seqscan = off`);
    for (const s of switches) await tx.execute(sql.raw(`SET LOCAL ${s} = off`));
    const { rows } = await tx.execute<{ 'QUERY PLAN': unknown }>(sql.raw(`EXPLAIN (FORMAT JSON) ${query}`));
    return JSON.stringify(rows[0]!['QUERY PLAN']);
  });
}

describe('catalog scale', () => {
  it('pg_trgm is installed and the 12 sequences exist', async () => {
    const ext = await db.execute(sql`SELECT 1 FROM pg_extension WHERE extname = 'pg_trgm'`);
    expect(ext.rows).toHaveLength(1);
    const seq = await db.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM pg_sequences WHERE sequencename LIKE 'item_code_%'`);
    expect(seq.rows[0]!.n).toBe(12);
  });

  it('the redundant ix_products_code is gone; products_code_key stays', async () => {
    const { rows } = await db.execute<{ indexname: string }>(sql`SELECT indexname FROM pg_indexes WHERE tablename = 'products'`);
    const names = rows.map((r) => r.indexname);
    expect(names).not.toContain('ix_products_code');
    expect(names).toContain('products_code_key');
  });

  it('the hot catalog queries use their indexes', async () => {
    const page = await plan('SELECT * FROM products ORDER BY created_at DESC, id DESC LIMIT 20', []);
    expect(page).toContain('ix_products_created_at_id');

    const noPlainIndexScans = ['enable_indexscan', 'enable_indexonlyscan'];
    const search = await plan(`SELECT * FROM products WHERE name_en ILIKE '%ring%' OR code ILIKE '%ring%'`, noPlainIndexScans);
    expect(search).toContain('ix_products_name_trgm');
    expect(search).toContain('ix_products_code_trgm');

    const cat = await plan(`SELECT * FROM products WHERE category_id = 'c1'`, noPlainIndexScans);
    expect(cat).toContain('ix_products_category_id');
  });
});
