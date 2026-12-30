import { eq, sql, type SQL } from 'drizzle-orm';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { phoneKey } from '../../core/customers.js';
import { pydanticJson, pydanticJsonOrNull } from '../../core/datetime-out.js';
import { fieldDiff } from '../../core/field-diff.js';
import { escapeLike } from '../../core/fields.js';
import { HttpError } from '../../core/http-errors.js';
import { INVENTORY_EVENT, appendInventoryEvent } from '../../core/inventory-ledger.js';
import { Dec, fixedHalfEven, money } from '../../core/money.js';
import { readSnapshot, type Db, type DbOrTx } from '../../db/client.js';
import { customers } from '../../db/schema.js';
import { signedIn, type AuthHooks } from '../../plugins/auth.js';
import { pageOffset } from '../query.js';
import { customerListQuery, customerParams, customerUpdateBody, lookupQuery } from './schemas.js';

/**
 * Shop customers: who they are and what they buy. The showroom captures the customer on every POS order, in the same `customers`
 * table accounting uses for sales on account. Status groups:
 *   paid        placed and paid, a later refund does not un-place it
 *   kept        money the shop kept: a full refund leaves total_usd as it was, so REFUNDED is out; a partial one already lowered it
 *   considered  everything but a void (a till mistake, not the customer's choice)
 *   not bought  asked for but never paid: PENDING or CANCELLED
 */
const PAID = sql`('COMPLETED', 'PARTIALLY_REFUNDED', 'REFUNDED')`;
const KEPT = sql`('COMPLETED', 'PARTIALLY_REFUNDED')`;
const NOT_BOUGHT = sql`('PENDING', 'CANCELLED')`;
const LOOKUP_MIN_DIGITS = 4;

const STATS = sql`
  SELECT customer_id,
         count(*) FILTER (WHERE status IN ${PAID})::int AS paid_orders,
         count(*) FILTER (WHERE status = 'PENDING')::int AS pending_orders,
         count(*) FILTER (WHERE status = 'CANCELLED')::int AS cancelled_orders,
         coalesce(sum(total_usd) FILTER (WHERE status IN ${KEPT}), 0) AS total_spent,
         count(*) FILTER (WHERE status IN ${KEPT})::int AS kept_orders,
         max(created_at) FILTER (WHERE status <> 'VOIDED') AS last_order_at
    FROM orders WHERE customer_id IS NOT NULL GROUP BY customer_id`;

type StatsRow = { paid_orders: number; pending_orders: number; cancelled_orders: number; total_spent: string; kept_orders: number; last_order_at: string | null };
/** A customer with no orders has no STATS row. */
const NO_STATS: StatsRow = { paid_orders: 0, pending_orders: 0, cancelled_orders: 0, total_spent: '0', kept_orders: 0, last_order_at: null };
/** STATS columns for a LEFT JOIN as `s`, zero where the customer has no orders. */
const STATS_COLS = sql`coalesce(s.paid_orders, 0) AS paid_orders, coalesce(s.pending_orders, 0) AS pending_orders, coalesce(s.cancelled_orders, 0) AS cancelled_orders,
  coalesce(s.total_spent, 0) AS total_spent, coalesce(s.kept_orders, 0) AS kept_orders, s.last_order_at`;

function statsOut(r: StatsRow) {
  return {
    paid_orders: r.paid_orders,
    pending_orders: r.pending_orders,
    cancelled_orders: r.cancelled_orders,
    total_spent: money(r.total_spent),
    avg_order_value: r.kept_orders ? fixedHalfEven(new Dec(r.total_spent).div(r.kept_orders), 2) : '0.00',
    last_order_at: pydanticJsonOrNull(r.last_order_at),
  };
}

const SORTS: Record<string, SQL> = {
  spent: sql`s.total_spent DESC NULLS LAST, c.name, c.id`,
  orders: sql`s.paid_orders DESC NULLS LAST, c.name, c.id`,
  recent: sql`s.last_order_at DESC NULLS LAST, c.name, c.id`,
  name: sql`c.name, c.id`,
};

type CustomerBase = { id: string; name: string; phone: string | null; email: string | null; notes: string | null; created_at: string; created_by_name: string | null };

async function customerDetail(q: DbOrTx, id: string) {
  const { rows: [c] } = await q.execute<CustomerBase>(sql`
    SELECT c.id, c.name, c.phone, c.email, c.notes, c.created_at, u.name AS created_by_name
      FROM customers c LEFT JOIN users u ON u.id = c.created_by WHERE c.id = ${id}`);
  if (!c) throw new HttpError(404, 'Customer not found');
  const { rows: [stats] } = await q.execute<StatsRow>(sql`SELECT * FROM (${STATS}) s WHERE s.customer_id = ${id}`);
  const mine = sql`o.customer_id = ${id} AND o.status <> 'VOIDED'`;
  const bought = sql`coalesce(sum(i.quantity - i.refunded_qty) FILTER (WHERE o.status IN ${PAID}), 0)::int`;
  const notBought = sql`coalesce(sum(i.quantity) FILTER (WHERE o.status IN ${NOT_BOUGHT}), 0)::int`;
  const { rows: items } = await q.execute<{ product_code: string; product_name: string; item_kind: string; karat: string; orders: number; bought: number; not_bought: number; last_at: string | null }>(sql`
    SELECT i.product_code, i.product_name, i.item_kind::text AS item_kind, i.karat::text AS karat, count(DISTINCT i.order_id)::int AS orders,
           ${bought} AS bought, ${notBought} AS not_bought, max(o.created_at) AS last_at
      FROM order_items i JOIN orders o ON o.id = i.order_id WHERE ${mine}
     GROUP BY i.product_code, i.product_name, i.item_kind, i.karat
     ORDER BY count(DISTINCT i.order_id) DESC, ${bought} DESC, i.product_code LIMIT 15`);
  // products only (coins and bars have no category): the category table's name when linked, else the product's text category
  const { rows: cats } = await q.execute<{ label: string; name_ar: string | null; bought: number; not_bought: number }>(sql`
    SELECT coalesce(cat.name_en, p.category) AS label, cat.name_ar, ${bought} AS bought, ${notBought} AS not_bought
      FROM order_items i JOIN orders o ON o.id = i.order_id JOIN products p ON p.id = i.product_id LEFT JOIN categories cat ON cat.id = p.category_id
     WHERE ${mine} GROUP BY 1, 2 ORDER BY ${bought} + ${notBought} DESC, 1`);
  const { rows: karats } = await q.execute<{ karat: string; bought: number; not_bought: number }>(sql`
    SELECT i.karat::text AS karat, ${bought} AS bought, ${notBought} AS not_bought
      FROM order_items i JOIN orders o ON o.id = i.order_id WHERE ${mine} GROUP BY i.karat ORDER BY ${bought} + ${notBought} DESC, 1`);
  const { rows: orders } = await q.execute<{ id: string; order_number: string; status: string; payment_method: string | null; total_usd: string; item_count: number; created_at: string; paid_at: string | null }>(sql`
    SELECT o.id, o.order_number, o.status::text AS status, o.payment_method::text AS payment_method, o.total_usd,
           (SELECT count(*)::int FROM order_items i WHERE i.order_id = o.id) AS item_count, o.created_at, o.paid_at
      FROM orders o WHERE o.customer_id = ${id} ORDER BY o.created_at DESC, o.id DESC LIMIT 100`);
  return {
    id: c.id, name: c.name, phone: c.phone, email: c.email, notes: c.notes,
    created_at: pydanticJson(c.created_at), created_by_name: c.created_by_name,
    stats: statsOut(stats ?? NO_STATS),
    top_items: items.map((r) => ({
      product_code: r.product_code, product_name: r.product_name, item_kind: r.item_kind, karat: r.karat,
      orders: r.orders, bought_qty: r.bought, not_bought_qty: r.not_bought, last_at: pydanticJsonOrNull(r.last_at),
    })),
    categories: cats.map((r) => ({ key: r.label, label_en: r.label, label_ar: r.name_ar || null, bought_qty: r.bought, not_bought_qty: r.not_bought })),
    karats: karats.map((r) => ({ key: r.karat, label_en: r.karat, label_ar: null, bought_qty: r.bought, not_bought_qty: r.not_bought })),
    orders: orders.map((o) => ({ ...o, total_usd: money(o.total_usd), created_at: pydanticJson(o.created_at), paid_at: pydanticJsonOrNull(o.paid_at) })),
  };
}

export const customerRoutes: FastifyPluginAsyncZod<{ db: Db; auth: AuthHooks }> = async (app, { db, auth }) => {
  // POS: recognise a returning customer while the phone is typed; the start of the digits, at most five, nothing until specific enough
  app.get('/lookup', { preValidation: auth.requireUser, schema: { querystring: lookupQuery } }, async (req) => {
    const key = phoneKey(req.query.phone) ?? '';
    if (key.length < LOOKUP_MIN_DIGITS) return [];
    const { rows } = await db.execute<{ id: string; name: string; phone: string | null; email: string | null; paid_orders: number }>(sql`
      SELECT c.id, c.name, c.phone, c.email,
             (SELECT count(*) FROM orders o WHERE o.customer_id = c.id AND o.status IN ${PAID})::int AS paid_orders
        FROM (SELECT id, name, phone, email, phone_key, created_at FROM customers
               WHERE is_active AND phone_key LIKE ${`${key}%`} ORDER BY phone_key, created_at, id LIMIT 5) c
       ORDER BY c.phone_key, c.created_at, c.id`);
    // runs on every keystroke at the till: the five customers first, then their orders through ix_orders_customer (not a scan of all orders)
    return rows;
  });

  app.get('/', { prefixTrailingSlash: 'no-slash', preValidation: auth.requireAdmin, schema: { querystring: customerListQuery } }, async (req) => {
    const { search, sort, page, page_size } = req.query;
    const term = search.trim();
    const digits = phoneKey(term);
    const where = term
      ? sql`WHERE c.name ILIKE ${`%${escapeLike(term)}%`} OR c.email ILIKE ${`%${escapeLike(term)}%`}${digits ? sql` OR c.phone_key LIKE ${`%${digits}%`}` : sql``}`
      : sql``;
    return readSnapshot(db, async (tx) => {
      const { rows: [total] } = await tx.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM customers c ${where}`);
      // shortcut: OFFSET paging over a per-request aggregate of every order; precompute the stats if customers pass ~100k
      const { rows } = await tx.execute<{ id: string; name: string; phone: string | null; email: string | null; created_at: string } & StatsRow>(sql`
        SELECT c.id, c.name, c.phone, c.email, c.created_at, ${STATS_COLS}
          FROM customers c LEFT JOIN (${STATS}) s ON s.customer_id = c.id ${where}
         ORDER BY ${SORTS[sort]!} LIMIT ${page_size} OFFSET ${pageOffset(page, page_size)}`);
      return {
        items: rows.map((r) => ({ id: r.id, name: r.name, phone: r.phone, email: r.email, created_at: pydanticJson(r.created_at), ...statsOut(r) })),
        total: total?.n ?? 0,
      };
    });
  });

  app.get('/:id', { preValidation: auth.requireAdmin, schema: { params: customerParams } }, async (req) => readSnapshot(db, (tx) => customerDetail(tx, req.params.id)));

  // correct a customer's details; CUSTOMER_UPDATED carries the per-field diff
  app.patch('/:id', { preValidation: auth.requireAdmin, schema: { params: customerParams, body: customerUpdateBody } }, async (req) =>
    db.transaction(async (tx) => {
      const [c] = await tx.select().from(customers).where(eq(customers.id, req.params.id)).for('no key update');
      if (!c) throw new HttpError(404, 'Customer not found');
      const b = req.body;
      if (b.name != null && b.name.trim() === '') throw new HttpError(422, 'Customer name is required');
      const blank = (v: string | null | undefined, was: string | null) => (v == null ? was : v.trim() || null);
      const after = { name: b.name != null ? b.name.trim() : c.name, phone: blank(b.phone, c.phone), email: blank(b.email, c.email), notes: blank(b.notes, c.notes) };
      const diff = fieldDiff({ name: c.name, phone: c.phone, email: c.email, notes: c.notes }, after);
      if (Object.keys(diff).length) {
        await tx.update(customers).set({ ...after, name: after.name, phoneKey: phoneKey(after.phone) }).where(eq(customers.id, c.id));
        await appendInventoryEvent(tx, { eventType: INVENTORY_EVENT.CUSTOMER_UPDATED, actorUserId: signedIn(req).id, refType: 'customer', refId: c.id, payload: { diff } });
      }
      return customerDetail(tx, c.id);
    }),
  );
};
