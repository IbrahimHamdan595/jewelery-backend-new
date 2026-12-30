import { sql, type SQL, type SQLWrapper } from 'drizzle-orm';

// A PENDING order took its pieces off on_hand at checkout, but the shop owns them, on the shelf, until it is paid or cancelled.
const HELD_BY = { products: 'product_id', coin_types: 'coin_type_id', ounce_types: 'ounce_type_id' } as const;
type StockTable = keyof typeof HELD_BY;

/** A FROM item: one row (id, held) per item that PENDING orders hold. */
const heldPieces = (table: StockTable) => {
  const col = HELD_BY[table];
  return sql.raw(`(SELECT oi.${col} AS id, sum(oi.quantity)::int AS held FROM order_items oi JOIN orders o ON o.id = oi.order_id
    WHERE o.status = 'PENDING' AND oi.${col} IS NOT NULL GROUP BY oi.${col})`);
};

/** For a list: LEFT JOIN `from` ON `on` and select `qty` (0 when none), so the PENDING orders are read once, not once per row. */
export const heldJoin = (table: StockTable) => ({
  from: sql`${heldPieces(table)} held_pieces`,
  on: sql.raw(`held_pieces.id = ${table}.id`),
  qty: sql<number>`COALESCE(held_pieces.held, 0)`,
});

/** The quantity of the item `id` that PENDING orders hold (0 when none), as a scalar. */
export const heldQty = (table: StockTable, id: SQLWrapper | string): SQL<number> =>
  sql<number>`COALESCE((SELECT h.held FROM ${heldPieces(table)} h WHERE h.id = ${id}), 0)`;

/**
 * The stock table as a FROM item with `owned_qty`: on hand plus held. A product's on-hand count matters only while it is AVAILABLE or
 * RESERVED (zakat's rule); its held pieces always count, because selling the last piece turns the product SOLD before it is paid.
 */
export const ownedStock = (table: StockTable) => {
  const onHand = sql.raw(table === 'products' ? `CASE WHEN t.status IN ('AVAILABLE', 'RESERVED') THEN t.on_hand_qty ELSE 0 END` : 't.on_hand_qty');
  return sql`(SELECT t.*, ${onHand} + COALESCE(h.held, 0) AS owned_qty FROM ${sql.raw(table)} t LEFT JOIN ${heldPieces(table)} h ON h.id = t.id)`;
};
