import { and, count, desc, eq, gte, ilike, inArray, lt, lte, or, sql } from 'drizzle-orm';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { Config } from '../../config.js';
import { csvRow } from '../../core/csv.js';
import { parseCalendarFilter } from '../../core/daterange.js';
import { isoformat } from '../../core/datetime-out.js';
import { escapeLike, parseChoice } from '../../core/fields.js';
import { HttpError } from '../../core/http-errors.js';
import { cancelOrder, checkout, loadOrder, payOrder, refundItem, voidOrder } from '../../core/orders.js';
import { Dec, money } from '../../core/money.js';
import { saleReceipt } from '../../core/receipt.js';
import { getSettings } from '../../core/settings.js';
import { readSnapshot, type Db, type Tx } from '../../db/client.js';
import { orderItems, orders as t, orderstatusEnum, paymentmethodEnum, users } from '../../db/schema.js';
import { seesCost, signedIn, type AuthHooks } from '../../plugins/auth.js';
import { pageOffset } from '../query.js';
import { cancelBody, checkoutBody, orderExportQuery, orderListQuery, orderOut, orderParams, orderSummaryOut, payBody, refundBody, refundParams, voidBody } from './schemas.js';

type Range = { from_date?: string; to_date?: string };

const dateFilters = (q: Range) => and(q.from_date ? gte(t.createdAt, q.from_date) : undefined, q.to_date ? lte(t.createdAt, q.to_date) : undefined);

const itemCount = sql<number>`(select count(*)::int from ${orderItems} where ${orderItems.orderId} = ${t.id})`;

/** Orders with their cashier and line count, newest first; id DESC makes two orders at one instant page stably. */
const summaries = (tx: Tx | Db, where: ReturnType<typeof and>) =>
  tx
    .select({ order: t, cashier: { id: users.id, name: users.name, email: users.email }, itemCount })
    .from(t)
    .innerJoin(users, eq(users.id, t.cashierId))
    .where(where)
    .orderBy(desc(t.createdAt), desc(t.id));

const EXPORT_HEADER = ['Order #', 'Date', 'Cashier', 'Items', 'Subtotal USD', 'VAT', 'Total USD', 'Total LBP', 'Payment', 'Status'];

export const orderRoutes: FastifyPluginAsyncZod<{ db: Db; auth: AuthHooks; gold: Config['gold'] }> = async (app, { db, auth, gold }) => {
  app.post('/', { prefixTrailingSlash: 'no-slash', preValidation: auth.requireUser, schema: { body: checkoutBody } }, async (req, reply) => {
    const out = await db.transaction(async (tx) => {
      const { id: actorId, role } = signedIn(req);
      const id = await checkout(tx, req.body, { actorId, role, gold });
      return orderOut((await loadOrder(tx, id))!, seesCost(role));
    });
    return reply.code(201).send(out);
  });

  // Python's order: the calendar filter, then payment and status (Python 500s on a bad one). The list and its revenue are the
  // cashier's and the back office's: showroom staff only create orders.
  app.get('/', { prefixTrailingSlash: 'no-slash', preValidation: auth.denySales, schema: { querystring: orderListQuery } }, async (req) => {
    const { granularity, date, cashier, payment, status, search, page, page_size } = req.query;
    const term = escapeLike(search.trim());
    const range = parseCalendarFilter(granularity, date);
    const where = and(
      range ? and(gte(t.createdAt, range.start), lt(t.createdAt, range.end)) : dateFilters(req.query),
      cashier ? eq(t.cashierId, cashier) : undefined,
      payment ? eq(t.paymentMethod, parseChoice(paymentmethodEnum.enumValues, payment, `Invalid payment '${payment}'`)) : undefined,
      status ? eq(t.status, parseChoice(orderstatusEnum.enumValues, status, `Invalid status '${status}'`)) : undefined,
      term ? or(ilike(t.orderNumber, `%${term}%`), ilike(t.customerName, `%${term}%`)) : undefined,
    );
    return readSnapshot(db, async (tx) => {
      const [total] = await tx.select({ n: count() }).from(t).where(where);
      const [rev] = await tx
        .select({ sum: sql<string>`coalesce(sum(${t.totalUsd}), 0)`, n: count() })
        .from(t)
        // a partly refunded sale counts with what was kept (its total_usd is already net), as the dashboard counts it
        .where(and(where, inArray(t.status, ['COMPLETED', 'PARTIALLY_REFUNDED'])));
      // shortcut: OFFSET paging; switch to keyset if orders pass ~1M rows
      const rows = await summaries(tx, where).limit(page_size).offset(pageOffset(page, page_size));
      const n = rev?.n ?? 0;
      return {
        items: rows.map(orderSummaryOut),
        total: total?.n ?? 0,
        total_revenue: money(rev?.sum ?? '0'),
        avg_order_value: n ? money(new Dec(rev?.sum ?? '0').div(n)) : '0.00',
      };
    });
  });

  // Registered before /:id
  app.get('/export', { preValidation: auth.requireAdmin, schema: { querystring: orderExportQuery } }, async (req, reply) => {
    // shortcut: the whole range is read into memory, as Python's; page it if the shop's order table outgrows that
    const rows = await readSnapshot(db, (tx) => summaries(tx, dateFilters(req.query)));
    const body = [
      csvRow(EXPORT_HEADER),
      ...rows.map(({ order: o, cashier, itemCount: n }) =>
        csvRow([o.orderNumber, isoformat(o.createdAt), cashier.name, n, money(o.subtotal), money(o.vatAmount), money(o.totalUsd), money(o.totalLbp), o.paymentMethod ?? '', o.status]),
      ),
    ].join('');
    return reply.type('text/csv; charset=utf-8').header('content-disposition', 'attachment; filename=orders.csv').send(body);
  });

  app.get('/:id', { preValidation: auth.requireUser, schema: { params: orderParams } }, async (req) => {
    const order = await readSnapshot(db, (tx) => loadOrder(tx, req.params.id));
    // showroom staff read back the orders they created (the POS confirmation) and nothing else; 404, not 403, so ids cannot be probed
    const me = signedIn(req);
    if (!order || (me.role === 'SALES' && order.cashierId !== me.id)) throw new HttpError(404, 'Order not found');
    return orderOut(order, seesCost(me.role));
  });

  // three statements in one snapshot: the order with its cashier, its lines, the settings
  app.get('/:id/receipt', { preValidation: auth.denySales, schema: { params: orderParams } }, async (req) => {
    const { order, settings } = await readSnapshot(db, async (tx) => ({ order: await loadOrder(tx, req.params.id), settings: await getSettings(tx) }));
    if (!order) throw new HttpError(404, 'Order not found');
    // a receipt is proof of payment
    if (order.status === 'PENDING' || order.status === 'CANCELLED') throw new HttpError(409, 'This order has not been paid; there is no receipt to print');
    if (!settings) throw new HttpError(500, 'Settings not configured');
    return saleReceipt(order, settings);
  });

  app.post('/:id/pay', { preValidation: auth.requireCashier, schema: { params: orderParams, body: payBody } }, async (req) =>
    db.transaction(async (tx) => {
      await payOrder(tx, { orderId: req.params.id, paymentMethod: req.body.payment_method, customerId: req.body.customer_id, actorId: signedIn(req).id });
      return orderOut((await loadOrder(tx, req.params.id))!, seesCost(signedIn(req).role));
    }),
  );

  app.post('/:id/cancel', { preValidation: auth.requireCashier, schema: { params: orderParams, body: cancelBody } }, async (req) =>
    db.transaction(async (tx) => {
      await cancelOrder(tx, { orderId: req.params.id, reason: req.body.reason, actorId: signedIn(req).id });
      return orderOut((await loadOrder(tx, req.params.id))!, seesCost(signedIn(req).role));
    }),
  );

  app.post('/:id/void', { preValidation: auth.requireAdmin, schema: { params: orderParams, body: voidBody } }, async (req) =>
    db.transaction(async (tx) => {
      await voidOrder(tx, { orderId: req.params.id, reason: req.body.reason, actorId: signedIn(req).id });
      return orderOut((await loadOrder(tx, req.params.id))!, seesCost(signedIn(req).role));
    }),
  );

  app.post('/:id/items/:itemId/refund', { preValidation: auth.requireAdmin, schema: { params: refundParams, body: refundBody } }, async (req) =>
    db.transaction(async (tx) => {
      await refundItem(tx, { orderId: req.params.id, itemId: req.params.itemId, quantity: req.body.quantity, actorId: signedIn(req).id });
      return orderOut((await loadOrder(tx, req.params.id))!, seesCost(signedIn(req).role));
    }),
  );
};
