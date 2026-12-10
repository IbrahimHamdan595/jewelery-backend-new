import { z } from 'zod';
import { pydanticJson, pydanticJsonOrNull } from '../../core/datetime-out.js';
import { atMost, decimalTextWith, INT4_MAX, intField, orNull, textField } from '../../core/fields.js';
import { staleRateAckField } from '../../core/gold-guard.js';
import type { LineRow, LoadedOrder, OrderRow } from '../../core/orders.js';
import { queryDatetime, queryInt } from '../query.js';

/** Python's OrderItemIn. The kind is judged in the handler (its 400 text), the quantity's lower bound too. */
const cartLine = z.object({
  item_kind: textField.default('PRODUCT'),
  product_id: orNull(textField),
  coin_type_id: orNull(textField),
  ounce_type_id: orNull(textField),
  quantity: intField({ le: INT4_MAX }).default(1),
});

/** Python's CheckoutRequest, in its key order. */
export const checkoutBody = z.object({
  items: z.array(cartLine).superRefine(atMost(500)), // shortcut: 500 lines is far above a real cart; raise it with the one-insert limit in mind (Postgres 65,535 parameters)
  payment_method: z.enum(['CASH', 'CARD', 'MIXED', 'CREDIT']),
  customer_name: orNull(textField),
  customer_id: orNull(textField),
  discount_percent: decimalTextWith(2).default({ value: '0', text: '0' }),
  stale_rate_ack: staleRateAckField,
});

/** Python's VoidRequest: the reason is required, `""` allowed. */
export const voidBody = z.object({ reason: textField });

/** Python's ItemRefundRequest: absent or null refunds the rest of the line; the lower bound is the handler's 422. */
export const refundBody = z.object({ quantity: orNull(intField({ le: INT4_MAX })) });

export const orderParams = z.object({ id: textField });
export const refundParams = z.object({ id: textField, itemId: textField });

/** OrderItemOut, in Python's key order. */
const lineOut = (l: LineRow) => ({
  id: l.id,
  item_kind: l.itemKind,
  product_id: l.productId,
  coin_type_id: l.coinTypeId,
  ounce_type_id: l.ounceTypeId,
  quantity: l.quantity,
  product_code: l.productCode,
  product_name: l.productName,
  karat: l.karat,
  weight_grams: l.weightGrams,
  gold_rate_at_sale: l.goldRateAtSale,
  margin_percent: l.marginPercent,
  making_charge: l.makingCharge,
  final_price: l.finalPrice,
  stone_value_at_sale: l.stoneValueAtSale,
  stone_cost_at_sale: l.stoneCostAtSale,
  refunded_qty: l.refundedQty,
  refunded_amount: l.refundedAmount,
  refunded_at: pydanticJsonOrNull(l.refundedAt),
});

/** OrderOut, in Python's key order. */
export const orderOut = (o: LoadedOrder) => ({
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
  created_at: pydanticJson(o.createdAt),
  items: o.items.map(lineOut),
});

/** `from_date=` is no filter (Python: `str = ""`, filtered only when truthy). */
const blankAsAbsent = z.preprocess((v) => (v === '' ? undefined : v), queryDatetime);

/** Python's list_orders parameters, in its order (the order of the 422 items). */
export const orderListQuery = z.object({
  from_date: blankAsAbsent,
  to_date: blankAsAbsent,
  granularity: textField.default(''),
  date: textField.default(''),
  cashier: textField.default(''),
  payment: textField.default(''),
  status: textField.default(''),
  page: queryInt(1, 1),
  page_size: queryInt(20, 1, 100),
});

export const orderExportQuery = z.object({ from_date: blankAsAbsent, to_date: blankAsAbsent });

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
});
