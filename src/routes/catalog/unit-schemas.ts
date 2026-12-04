import { z } from 'zod';
import { pydanticJsonOrNull } from '../../core/datetime-out.js';
import { clear, decimalString, keep, httpUrlField, INT4_MAX, intField, minChars, shortTextField, textField, type DecimalRule } from '../../core/fields.js';
import { HttpError } from '../../core/http-errors.js';
import type { coinTypes } from '../../db/schema.js';
import type { CurrentRate } from '../../core/gold-rate.js';
import { money } from '../../core/money.js';
import type { UnitPrice } from '../../core/pricing.js';

/** The I4 limits: one rule per NUMERIC column of coin_types / ounce_types (identical columns). */
export const UNIT_DECIMALS = {
  weight_grams: { precision: 10, scale: 3, gt: 0 },
  markup_per_gram: { precision: 10, scale: 4 },
  margin_value: { precision: 12, scale: 2, ge: 0 },
} satisfies Record<string, DecimalRule>;
type DecimalKey = keyof typeof UNIT_DECIMALS;
const dec = (k: DecimalKey) => decimalString(UNIT_DECIMALS[k]);

// textField first, so a NUL is a 422 before the length check
const nameField = textField.pipe(minChars(1));
const minStock = intField({ ge: 0, le: INT4_MAX });


// Python's field order, which is the order of the 422 list. Decimal defaults use prefault so they are scaled too.
export const unitCreateBody = z.object({
  code: shortTextField.nullable().optional(),
  name_en: nameField,
  name_ar: textField.default(''),
  karat: textField,
  weight_grams: dec('weight_grams'),
  markup_per_gram: dec('markup_per_gram').prefault('0'),
  margin_mode: textField,
  margin_value: dec('margin_value').prefault('0'),
  min_stock_qty: minStock.nullable().default(null),
  photo_url: httpUrlField.nullable().default(null),
});
export type UnitCreate = z.output<typeof unitCreateBody>;

export const unitUpdateBody = z.object({
  name_en: keep(nameField),
  name_ar: keep(textField),
  karat: keep(textField),
  weight_grams: keep(dec('weight_grams')),
  markup_per_gram: keep(dec('markup_per_gram')),
  margin_mode: keep(textField),
  margin_value: keep(dec('margin_value')),
  min_stock_qty: clear(minStock),
  photo_url: clear(httpUrlField),
  is_active: keep(z.boolean()),
});
export type UnitUpdate = z.output<typeof unitUpdateBody>;

export const unitParams = z.object({ id: textField });

export function parseMarginMode(raw: string): 'USD' | 'PERCENT' {
  if (raw === 'USD' || raw === 'PERCENT') return raw;
  throw new HttpError(422, `Invalid margin_mode '${raw}'`);
}

type Row = typeof coinTypes.$inferSelect;

/** Python's UnitTypeOut. */
export const unitOut = (r: Row) => ({
  id: r.id,
  code: r.code,
  name_en: r.nameEn,
  name_ar: r.nameAr,
  karat: r.karat,
  weight_grams: r.weightGrams,
  markup_per_gram: r.markupPerGram,
  margin_mode: r.marginMode,
  margin_value: r.marginValue,
  on_hand_qty: r.onHandQty,
  min_stock_qty: r.minStockQty,
  photo_url: r.photoUrl,
  is_active: r.isActive,
  created_at: pydanticJsonOrNull(r.createdAt),
  updated_at: pydanticJsonOrNull(r.updatedAt),
});

/** Python's UnitPriceOut. */
export const unitPriceOut = (r: Row, rate: CurrentRate, price: UnitPrice) => ({
  type_id: r.id,
  code: r.code,
  gold_rate_24k: money(rate.rate24k),
  effective_rate: price.effectiveRate,
  metal_value: price.metalValue,
  margin_amount: price.marginAmount,
  final_price: price.finalPrice,
  on_hand_qty: r.onHandQty,
  rate_source: rate.source,
  rate_is_stale: rate.isStale,
});
