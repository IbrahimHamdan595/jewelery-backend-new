import { z } from 'zod';
import { DATE_SHAPE, isCalendarDate, resolveRange } from '../../core/daterange.js';
import { pydanticJson, pydanticJsonOrNull } from '../../core/datetime-out.js';
import { atMost, decimalTextWith, INT4_MAX, intField, orNull, textField } from '../../core/fields.js';
import { staleRateAckField } from '../../core/gold-guard.js';
import type { LoadedOrder, OrderRow } from '../../core/orders.js';
import { queryDatetime, queryInt } from '../query.js';

/** Python's OrderItemIn. The kind is judged in the handler (its 400 text), the quantity's lower bound too. */
const cartLine = z.object({
  item_kind: textField.default('PRODUCT'),
  product_id: orNull(textField),
  coin_type_id: orNull(textField),
  ounce_type_id: orNull(textField),
  quantity: intField({ le: INT4_MAX }).default(1),
});

/** The customer as the showroom captures them; checked in the handler (its 422 texts). */
const customerIn = z.object({ name: textField, phone: textField, email: orNull(textField), notes: orNull(textField) });

const paymentMethod = z.enum(['CASH', 'CARD', 'MIXED', 'CREDIT']);

/** POS order creation. The order is PENDING: no payment method here, the cashier picks it at payment (payBody). */
export const checkoutBody = z.object({
  items: z.array(cartLine).superRefine(atMost(500)), // shortcut: 500 lines is far above a real cart; raise it with the one-insert limit in mind (Postgres 65,535 parameters)
  customer_name: orNull(textField),
  customer_id: orNull(textField),
  customer: customerIn.nullable().default(null),
  discount_percent: decimalTextWith(2).default({ value: '0', text: '0' }),
  /** the total the screen showed: the sale is refused (409) when today's price gives another one */
  expected_total_usd: decimalTextWith(2),
  stale_rate_ack: staleRateAckField,
});

/** The cashier collects payment on a PENDING order. CREDIT needs a customer: this one, or the one already on the order. */
export const payBody = z.object({ payment_method: paymentMethod, customer_id: orNull(textField) });

/** Closing a PENDING order unpaid; a blank reason is the handler's 422. */
export const cancelBody = z.object({ reason: textField });

/** Python's VoidRequest: the reason is required, `""` allowed. */
export const voidBody = z.object({ reason: textField });

/** Python's ItemRefundRequest: absent or null refunds the rest of the line; the lower bound is the handler's 422. */
export const refundBody = z.object({ quantity: orNull(intField({ le: INT4_MAX })) });

export const orderParams = z.object({ id: textField });
export const refundParams = z.object({ id: textField, itemId: textField });

/** OrderItemOut, in Python's key order. */
const lineOut = (l: LoadedOrder['items'][number], showCost: boolean) => ({
  id: l.id,
  item_kind: l.itemKind,
  product_id: l.productId,
  coin_type_id: l.coinTypeId,
  ounce_type_id: l.ounceTypeId,
  quantity: l.quantity,
  product_code: l.productCode,
  product_name: l.productName,
  product_name_ar: l.productNameAr,
  karat: l.karat,
  weight_grams: l.weightGrams,
  gold_rate_at_sale: l.goldRateAtSale,
  margin_percent: showCost ? l.marginPercent : null,
  making_charge: l.makingCharge,
  final_price: l.finalPrice,
  stone_value_at_sale: l.stoneValueAtSale,
  stone_cost_at_sale: showCost ? l.stoneCostAtSale : null,
  refunded_qty: l.refundedQty,
  refunded_amount: l.refundedAmount,
  refunded_at: pydanticJsonOrNull(l.refundedAt),
});

/** OrderOut, in Python's key order; stone cost and margin only for a role that sees cost (seesCost). */
export const orderOut = (o: LoadedOrder, showCost: boolean) => ({
  id: o.id,
  order_number: o.orderNumber,
  status: o.status,
  payment_method: o.paymentMethod,
  customer_name: o.customerName,
  cashier_id: o.cashierId,
  cashier: o.cashier,
  subtotal: o.subtotal,
  vat_percent: o.vatPercent,
  vat_amount: o.vatAmount,
  discount_percent: o.discountPercent,
  discount_amount: o.discountAmount,
  total_usd: o.totalUsd,
  total_lbp: o.totalLbp,
  lbp_exchange_rate: o.lbpExchangeRate,
  voided_at: pydanticJsonOrNull(o.voidedAt),
  voided_by: o.voidedBy,
  void_reason: o.voidReason,
  paid_at: pydanticJsonOrNull(o.paidAt),
  paid_by: o.paidBy,
  paid_by_user: o.paidByUser,
  customer_id: o.customerId,
  customer: o.customer,
  created_at: pydanticJson(o.createdAt),
  items: o.items.map((l) => lineOut(l, showCost)),
});

/** `from_date=` is no filter (Python: `str = ""`, filtered only when truthy). A bare day is the whole Beirut day: it starts at
 *  that day's local midnight and ends one microsecond before the next (Python read it as UTC midnight, dropping the last day). */
const dayBound = (end: boolean) =>
  z.preprocess((v) => {
    if (v === '') return undefined;
    if (typeof v !== 'string' || !DATE_SHAPE.test(v) || !isCalendarDate(v)) return v;
    const day = resolveRange('day', v);
    return end ? new Date(Date.parse(day.end) - 1).toISOString().replace('Z', '999Z') : day.start;
  }, queryDatetime);
const fromDate = dayBound(false);
const toDate = dayBound(true);

/** Python's list_orders parameters, in its order (the order of the 422 items). */
export const orderListQuery = z.object({
  from_date: fromDate,
  to_date: toDate,
  granularity: textField.default(''),
  date: textField.default(''),
  cashier: textField.default(''),
  payment: textField.default(''),
  status: textField.default(''),
  /** cashier desk: (part of) the order number, or the customer's name */
  search: textField.default(''),
  page: queryInt(1, 1),
  page_size: queryInt(20, 1, 100),
});

export const orderExportQuery = z.object({ from_date: fromDate, to_date: toDate });

type SummaryRow = { order: OrderRow; cashier: { id: string; name: string; email: string }; itemCount: number };

/** OrderSummaryOut, in Python's key order. */
export const orderSummaryOut = ({ order: o, cashier, itemCount }: SummaryRow) => ({
  id: o.id,
  order_number: o.orderNumber,
  status: o.status,
  payment_method: o.paymentMethod,
  customer_name: o.customerName,
  cashier,
  total_usd: o.totalUsd,
  total_lbp: o.totalLbp,
  item_count: itemCount,
  created_at: pydanticJson(o.createdAt),
  paid_at: pydanticJsonOrNull(o.paidAt),
});
