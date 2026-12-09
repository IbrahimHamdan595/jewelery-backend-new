import { z } from 'zod';
import { pydanticJson } from '../../core/datetime-out.js';
import { clear, decimalString, keep, httpUrlField, INT4_MAX, intField, shortTextField, textField, type DecimalRule } from '../../core/fields.js';
import type { products } from '../../db/schema.js';

/** The I4 limits: one rule per NUMERIC column of `products`. */
export const PRODUCT_DECIMALS = {
  weight_grams: { precision: 10, scale: 3, gt: 0 },
  margin_percent: { precision: 5, scale: 2, ge: 0 },
  making_charge: { precision: 10, scale: 2, ge: 0 },
  stone_value_usd: { precision: 12, scale: 2, ge: 0 },
  stone_cost_usd: { precision: 12, scale: 2, ge: 0 },
  stone_carats: { precision: 8, scale: 3, ge: 0 },
} satisfies Record<string, DecimalRule>;
type DecimalKey = keyof typeof PRODUCT_DECIMALS;

const dec = (k: DecimalKey) => decimalString(PRODUCT_DECIMALS[k]);
const qty = intField({ ge: 0, le: INT4_MAX });

// order is capped at a safe integer: the ledger's canonical JSON refuses anything larger
export const photosField = z.array(
  z.object({ url: httpUrlField, isHero: z.boolean().optional(), order: intField({ ge: 0, le: Number.MAX_SAFE_INTEGER }).optional() }),
);

// "" (the form with no category chosen) means none
export const blankToNull = (v: unknown): unknown => (v === '' ? null : v);

// Python's field order, which is the order of the 422 list; unknown keys (has_stones, status, code…) are stripped
export const productCreateBody = z.object({
  name_en: shortTextField,
  name_ar: shortTextField.default(''),
  category: shortTextField,
  category_id: z.preprocess(blankToNull, shortTextField.nullable().default(null)),
  karat: textField,
  weight_grams: dec('weight_grams'),
  margin_percent: dec('margin_percent'),
  making_charge: dec('making_charge'),
  photos: photosField.default([]),
  on_hand_qty: qty.default(1),
  min_stock_qty: qty.nullable().default(null),
  stone_value_usd: dec('stone_value_usd').nullable().default(null),
  stone_cost_usd: dec('stone_cost_usd').nullable().default(null),
  stone_carats: dec('stone_carats').nullable().default(null),
  stone_count: qty.nullable().default(null),
  stone_cert: textField.nullable().default(null),
  stone_note: textField.nullable().default(null),
});
export type ProductCreate = z.output<typeof productCreateBody>;

// on_hand_qty is not here: it is stripped, so the edit form cannot overwrite the stock (I2)
export const productUpdateBody = z.object({
  name_en: keep(shortTextField),
  name_ar: keep(shortTextField),
  category: keep(shortTextField),
  category_id: z.preprocess(blankToNull, clear(shortTextField)),
  karat: keep(textField),
  weight_grams: keep(dec('weight_grams')),
  margin_percent: keep(dec('margin_percent')),
  making_charge: keep(dec('making_charge')),
  photos: keep(photosField),
  is_active: keep(z.boolean()),
  min_stock_qty: clear(qty),
  stone_value_usd: clear(dec('stone_value_usd')),
  stone_cost_usd: clear(dec('stone_cost_usd')),
  stone_carats: clear(dec('stone_carats')),
  stone_count: clear(qty),
  stone_cert: clear(textField),
  stone_note: clear(textField),
});
export type ProductUpdate = z.output<typeof productUpdateBody>;

export const productParams = z.object({ id: textField });

type Row = typeof products.$inferSelect;
type Photo = { url: string; isHero?: boolean; order?: number };

/** Python's ProductOut. */
export const productOut = (p: Row) => ({
  id: p.id,
  code: p.code,
  name_en: p.nameEn,
  name_ar: p.nameAr,
  category: p.category,
  category_id: p.categoryId,
  karat: p.karat,
  weight_grams: p.weightGrams,
  margin_percent: p.marginPercent,
  making_charge: p.makingCharge,
  photos: p.photos as Photo[],
  is_active: p.isActive,
  on_hand_qty: p.onHandQty,
  min_stock_qty: p.minStockQty,
  is_used: p.isUsed,
  cost_basis_usd: p.costBasisUsd,
  status: p.status,
  source_ref_type: p.sourceRefType,
  source_ref_id: p.sourceRefId,
  stone_value_usd: p.stoneValueUsd,
  stone_cost_usd: p.stoneCostUsd,
  stone_carats: p.stoneCarats,
  stone_count: p.stoneCount,
  stone_cert: p.stoneCert,
  stone_note: p.stoneNote,
  created_at: pydanticJson(p.createdAt),
  updated_at: pydanticJson(p.updatedAt),
});
