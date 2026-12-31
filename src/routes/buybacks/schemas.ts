import { z } from 'zod';
import type { BuybackRow } from '../../core/buybacks.js';
import { pydanticJsonOrNull } from '../../core/datetime-out.js';
import { decimalString, INT4_MAX, intField, minChars, orNull, textField } from '../../core/fields.js';
import { staleRateAckField } from '../../core/gold-guard.js';
import { lotLabelField } from '../lots/schemas.js';
import { queryInt } from '../query.js';

/** Python's buyback_quote parameters, in its order (the order of the 422 items). */
export const quoteQuery = z.object({
  karat: textField,
  weight_grams: decimalString({ precision: 10, scale: 3, gt: 0 }),
  margin_mode: textField.optional(),
  // a negative margin is refused at the till, as the settings screen refuses it (owner decision 5a)
  margin_value: decimalString({ precision: 12, scale: 4, ge: 0 }).optional(),
});

/** Python's BuybackCreate, in its key order (the order of the 422 items). Unknown keys are dropped. */
export const buybackBody = z.object({
  seller_name: textField.pipe(minChars(1)),
  seller_phone: textField.pipe(minChars(1)),
  kind: textField,
  karat: orNull(textField),
  weight_grams: orNull(decimalString({ precision: 10, scale: 3, gt: 0 })),
  coin_type_id: orNull(textField),
  ounce_type_id: orNull(textField),
  quantity: orNull(intField({ gt: 0, le: INT4_MAX })),
  manual_price: orNull(decimalString({ precision: 12, scale: 2, ge: 0, minusZero: 'refuse' })),
  margin_mode: orNull(textField),
  margin_value: orNull(decimalString({ precision: 12, scale: 4, ge: 0 })), // owner decision 5a
  expected_rate: orNull(decimalString({ precision: 10, scale: 2, gt: 0 })),
  notes: orNull(textField),
  lot_label: lotLabelField, // Node only: names the lot a PURE_GOLD buyback makes
  // the shared parser: a plain string would let T25:00 or +25:00 roll over
  stale_rate_ack: staleRateAckField,
});

/** BuybackReceiptOut, in Python's key order. */
export const buybackOut = (r: BuybackRow) => ({
  id: r.id,
  occurred_at: pydanticJsonOrNull(r.occurredAt),
  seller_name: r.sellerName,
  seller_phone: r.sellerPhone,
  cashier_id: r.cashierId,
  kind: r.kind,
  karat: r.karat,
  weight_grams: r.weightGrams,
  quantity: r.quantity,
  coin_type_id: r.coinTypeId,
  ounce_type_id: r.ounceTypeId,
  result_lot_id: r.resultLotId,
  product_id: r.productId,
  buy_price_usd: r.buyPriceUsd,
  gold_rate_at_buy: r.goldRateAtBuy,
  buyback_margin_mode: r.buybackMarginMode,
  buyback_margin_value: r.buybackMarginValue,
  price_mode: r.priceMode,
  notes: r.notes,
});

/** Python's list_buybacks parameters, in its order (the order of the 422 items). The page cap is Python's: the admin screen sees the newest 50 (owner list). */
export const listQuery = z.object({
  kind: textField.default(''),
  status: textField.default(''), // 'pending' only: used pieces bought and not yet melted or restocked (carry 10; Python ignored it)
  cashier_id: textField.default(''),
  granularity: textField.default(''),
  date: textField.default(''),
  page: queryInt(1, 1),
  page_size: queryInt(20, 1, 100),
});

export const buybackParams = z.object({ id: textField });
