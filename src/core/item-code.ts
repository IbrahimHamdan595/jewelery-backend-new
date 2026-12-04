// [SCALE] sequences: no lock, no max+1 read; a rolled-back create leaves a gap (codes are labels, not fiscal numbers)
import { sql } from 'drizzle-orm';
import type { DbOrTx } from '../db/client.js';
import { KARAT_LABEL, type Karat } from './karat.js';

type ItemKind = 'PRODUCT' | 'COIN' | 'OUNCE';

const KIND_SLUG: Record<ItemKind, string> = { PRODUCT: 'product', COIN: 'coin', OUNCE: 'ounce' };
const KIND_PREFIX: Record<ItemKind, string> = { PRODUCT: 'FN-', COIN: 'FN-COIN-', OUNCE: 'FN-OZ-' };

const seqs = (kind: ItemKind): Record<Karat, string> => ({
  K18: `item_code_${KIND_SLUG[kind]}_k18`,
  K21: `item_code_${KIND_SLUG[kind]}_k21`,
  K22: `item_code_${KIND_SLUG[kind]}_k22`,
  K24: `item_code_${KIND_SLUG[kind]}_k24`,
});

export const ITEM_CODE_SEQUENCE: Record<ItemKind, Record<Karat, string>> = {
  PRODUCT: seqs('PRODUCT'),
  COIN: seqs('COIN'),
  OUNCE: seqs('OUNCE'),
};

export const itemCodePrefix = (kind: ItemKind, karat: Karat): string => `${KIND_PREFIX[kind]}${KARAT_LABEL[karat]}-`;

export async function nextItemCode(db: DbOrTx, kind: ItemKind, karat: Karat): Promise<string> {
  const name = ITEM_CODE_SEQUENCE[kind][karat]; // from the constant map only, never from input
  const { rows } = await db.execute<{ n: string }>(sql`SELECT nextval(${name}::regclass) AS n`);
  return itemCodePrefix(kind, karat) + String(rows[0]!.n).padStart(4, '0');
}
