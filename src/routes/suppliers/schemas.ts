import { z } from 'zod';
import { pydanticJsonOrNull } from '../../core/datetime-out.js';
import { atMost, clear, decimalString, instantField, INT4_MAX, intField, keep, minChars, orNull, shortTextField, textField } from '../../core/fields.js';
import type { BalanceRow, SupplierRow } from '../../core/supplier-balances.js';
import type { PurchaseRow } from '../../core/supplier-purchases.js';
import type { supplierPayments, supplierPurchaseItems } from '../../db/schema.js';
import { lotLabelField } from '../lots/schemas.js';
import { PRODUCT_DECIMALS, blankToNull, photosField } from '../products/schemas.js';
import { queryBool, queryInt } from '../query.js';

export const supplierParams = z.object({ id: textField });

export const supplierListQuery = z.object({
  search: textField.default(''),
  is_active: queryBool(undefined),
  page: queryInt(1, 1),
  page_size: queryInt(50, 1, 200),
});

export const purchaseParams = z.object({ purchaseId: textField });

/** Python's list_purchases parameters, in its order (the order of the 422 items). */
export const purchaseListQuery = z.object({
  granularity: textField.default(''),
  date: textField.default(''),
  supplier_id: textField.default(''),
  page: queryInt(1, 1),
  page_size: queryInt(20, 1, 100),
});

export const supplierCreateBody = z.object({
  name: textField.pipe(minChars(1)),
  contact_name: orNull(textField),
  phone: orNull(textField),
  email: orNull(textField),
  address: orNull(textField),
  default_currency: textField.default('USD'),
  payment_terms: orNull(textField),
  notes: orNull(textField),
});

// null ignores a NOT NULL column (keep) and clears a nullable one (clear)
export const supplierUpdateBody = z.object({
  name: keep(textField),
  default_currency: keep(textField),
  is_active: keep(z.boolean()),
  contact_name: clear(textField),
  phone: clear(textField),
  email: clear(textField),
  address: clear(textField),
  payment_terms: clear(textField),
  notes: clear(textField),
});
export type SupplierUpdate = z.output<typeof supplierUpdateBody>;

// S9: one rule per destination column; the cash due lands in supplier_balances numeric(12,3), so nine whole digits
const cash = decimalString({ precision: 11, scale: 2, ge: 0, minusZero: 'refuse' });
const grams = decimalString({ precision: 10, scale: 3, gt: 0 });

/**
 * Phase 5's create rules for the keys Python reads, plus stone_cost_usd (open point 2 (a)); every key optional with no default (R17),
 * so a missing key reaches core, where Python's texts are raised in Python's order. Other keys are kept but never read, so a spec of
 * only unknown keys is not empty, as in Python.
 */
const productSpec = z.looseObject({
  name_en: shortTextField.optional(),
  name_ar: shortTextField.optional(),
  category: shortTextField.optional(),
  category_id: z.preprocess(blankToNull, shortTextField.nullable().optional()),
  karat: textField.optional(),
  weight_grams: decimalString(PRODUCT_DECIMALS.weight_grams).optional(),
  margin_percent: decimalString(PRODUCT_DECIMALS.margin_percent).optional(),
  making_charge: decimalString(PRODUCT_DECIMALS.making_charge).optional(),
  photos: photosField.optional(),
  stone_cost_usd: decimalString(PRODUCT_DECIMALS.stone_cost_usd).nullable().optional(),
});

const goldPayment = z.object({ lot_id: textField, grams, karat: textField });

/** Python's PurchaseCreate, PurchaseItemIn and GoldPaymentIn, in their key order (the order of the 422 items). */
export const purchaseBody = z.object({
  occurred_at: orNull(instantField),
  payment_mode: textField,
  trade_markup_per_gram: orNull(decimalString({ precision: 10, scale: 4 })),
  total_cash_due: cash.default('0.00'),
  total_grams_due_by_karat: z.record(textField, decimalString({ precision: 12, scale: 3, ge: 0, minusZero: 'refuse' })).default({}),
  cash_paid_at_creation: cash.default('0.00'),
  gold_payments_at_creation: z.array(goldPayment).superRefine(atMost(500)).default([]),
  items: z
    .array(
      z.object({
        item_kind: textField,
        unit_cost_usd: decimalString({ precision: 12, scale: 2, ge: 0, minusZero: 'refuse' }),
        notes: orNull(textField),
        product: orNull(productSpec),
        coin_type_id: orNull(textField),
        ounce_type_id: orNull(textField),
        quantity: orNull(intField({ gt: 0, le: INT4_MAX })),
        weight_grams: orNull(grams),
        karat: orNull(textField),
        lot_label: lotLabelField, // Node only: names a PURE_GOLD line's lot
      }),
    )
    .superRefine(atMost(500)) // one insert per purchase: keep it under Postgres's 65,535 parameters, as orders do
    .default([]),
  notes: orNull(textField),
});

const cashAmount = decimalString({ precision: 11, scale: 2, gt: 0 });
const gramsAmount = decimalString({ precision: 12, scale: 3, gt: 0 });

/**
 * Python's PaymentCreate. The amount's rule follows the raw unit (S9): CASH at 2 places, anything else at 3 (an unknown unit then gets
 * Python's `Invalid unit` 422 from core). The amount's own issues keep their place at ['body', 'amount'].
 */
export const paymentBody = z
  .object({ unit: textField, karat: orNull(textField), amount: z.unknown(), gold_payments: z.array(goldPayment).default([]), notes: orNull(textField) })
  .transform((b, ctx) => {
    const r = (b.unit === 'CASH' ? cashAmount : gramsAmount).safeParse(b.amount);
    if (r.success) return { ...b, amount: r.data };
    for (const i of r.error.issues) ctx.issues.push({ code: 'custom', input: b.amount, message: i.message, path: ['amount'], params: 'params' in i ? (i.params as Record<string, unknown>) : undefined });
    return z.NEVER;
  });

/** Python's SupplierOut. */
export const supplierOut = (s: SupplierRow) => ({
  id: s.id,
  name: s.name,
  contact_name: s.contactName,
  phone: s.phone,
  email: s.email,
  address: s.address,
  default_currency: s.defaultCurrency,
  payment_terms: s.paymentTerms,
  notes: s.notes,
  is_active: s.isActive,
  created_at: pydanticJsonOrNull(s.createdAt),
  updated_at: pydanticJsonOrNull(s.updatedAt),
});

/** A CASH row has no karat: the table keeps '' for it. */
export const balanceOut = (b: BalanceRow) => ({ unit: b.unit, karat: b.karat === '' ? null : b.karat, balance: b.balance });

type ItemRow = typeof supplierPurchaseItems.$inferSelect;
type PaymentRow = typeof supplierPayments.$inferSelect;

const itemOut = (i: ItemRow) => ({
  id: i.id,
  item_kind: i.itemKind,
  product_id: i.productId,
  coin_type_id: i.coinTypeId,
  ounce_type_id: i.ounceTypeId,
  lot_id: i.lotId,
  quantity: i.quantity,
  weight_grams: i.weightGrams,
  karat: i.karat,
  unit_cost_usd: i.unitCostUsd,
  notes: i.notes,
});

/** Python's PurchaseOut. */
export const purchaseOut = (p: PurchaseRow, items: ItemRow[]) => ({
  id: p.id,
  supplier_id: p.supplierId,
  occurred_at: pydanticJsonOrNull(p.occurredAt),
  payment_mode: p.paymentMode,
  trade_markup_per_gram: p.tradeMarkupPerGram,
  total_cash_due: p.totalCashDue,
  total_grams_due_by_karat: p.totalGramsDueByKarat,
  cash_paid_at_creation: p.cashPaidAtCreation,
  grams_paid_at_creation_by_karat: p.gramsPaidAtCreationByKarat,
  notes: p.notes,
  created_by_user_id: p.createdByUserId,
  created_at: pydanticJsonOrNull(p.createdAt),
  items: items.map(itemOut),
});

/** Python's PaymentOut. */
export const paymentOut = (p: PaymentRow) => ({
  id: p.id,
  supplier_id: p.supplierId,
  paid_at: pydanticJsonOrNull(p.paidAt),
  unit: p.unit,
  karat: p.karat,
  amount: p.amount,
  source_lot_ids: p.sourceLotIds,
  paid_by_user_id: p.paidByUserId,
  notes: p.notes,
});

export type PurchaseListRow = {
  purchase: PurchaseRow;
  supplierName: string | null;
  itemCount: number;
};

/** Python's PurchaseListItemOut; the name falls back to "—" (unreachable with the FK, kept). */
export const purchaseListOut = ({ purchase: p, supplierName, itemCount }: PurchaseListRow) => ({
  id: p.id,
  supplier_id: p.supplierId,
  supplier_name: supplierName ?? '—',
  occurred_at: pydanticJsonOrNull(p.occurredAt),
  payment_mode: p.paymentMode,
  total_cash_due: p.totalCashDue,
  total_grams_due_by_karat: p.totalGramsDueByKarat,
  item_count: itemCount,
  notes: p.notes,
});
