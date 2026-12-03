import { z } from 'zod';
import { decimalString, textField, type DecimalRule } from '../../core/fields.js';
import { pydanticParams } from '../../core/http-errors.js';

/** The A5 limits: one rule per NUMERIC column of `settings`. */
export const SETTINGS_DECIMALS = {
  vat_percent: { precision: 5, scale: 2, ge: 0, le: 100 },
  buyback_rate_drift_pct_max: { precision: 5, scale: 2, ge: 0, le: 100 },
  max_discount_percent: { precision: 5, scale: 2, ge: 0, le: 100 },
  // owner decision 2: no 100 cap (a sales margin can exceed 100%); the column's own limit, 999.99, applies
  default_margin_pct: { precision: 5, scale: 2, ge: 0 },
  default_making_charge: { precision: 10, scale: 2, ge: 0 },
  markup_k18: { precision: 10, scale: 2, ge: 0 },
  markup_k21: { precision: 10, scale: 2, ge: 0 },
  markup_k24: { precision: 10, scale: 2, ge: 0 },
  lbp_exchange_rate: { precision: 18, scale: 2, gt: 0 },
  default_buyback_margin_value: { precision: 12, scale: 4, ge: 0 },
  nisab_grams: { precision: 10, scale: 3, gt: 0 },
} satisfies Record<string, DecimalRule>;

const blank = (v: unknown): boolean => v === null || (typeof v === 'string' && v.trim() === '');
// null alone means "unchanged"; "" is a real value (address, phone) or a type error (the flag)
const dropNull = (v: unknown): unknown => (v === null ? undefined : v);
// null or a blank string (a cleared number box) means "unchanged"
const dropBlank = (v: unknown): unknown => (blank(v) ? undefined : v);

const dec = (name: keyof typeof SETTINGS_DECIMALS) => z.preprocess(dropBlank, decimalString(SETTINGS_DECIMALS[name]).optional());
// the column is NOT NULL: a blank or null name is refused (owner decision 1), not dropped
const storeName = textField
  .refine((s) => s.trim().length >= 1, {
    message: 'String should have at least 1 character',
    params: pydanticParams('string_too_short', { min_length: 1 }),
  })
  .optional();
const text = z.preprocess(dropNull, textField.optional());
const clearable = textField.nullable().optional();

/** Python's SettingsUpdate. Unknown keys (id, updated_at, gold_refresh_minutes: A9) are stripped, never refused. */
export const settingsPatchBody = z.object({
  store_name: storeName,
  store_name_ar: clearable,
  logo_url: clearable,
  address: text,
  phone: text,
  vat_number: clearable,
  default_margin_pct: dec('default_margin_pct'),
  default_making_charge: dec('default_making_charge'),
  markup_k18: dec('markup_k18'),
  markup_k21: dec('markup_k21'),
  markup_k24: dec('markup_k24'),
  vat_percent: dec('vat_percent'),
  lbp_exchange_rate: dec('lbp_exchange_rate'),
  receipt_footer: clearable,
  default_buyback_margin_mode: z.preprocess(dropBlank, z.enum(['USD_PER_GRAM', 'PERCENT']).optional()),
  default_buyback_margin_value: dec('default_buyback_margin_value'),
  buyback_rate_drift_pct_max: dec('buyback_rate_drift_pct_max'),
  nisab_grams: dec('nisab_grams'),
  max_discount_percent: dec('max_discount_percent'),
  accounting_auto_post_enabled: z.preprocess(dropNull, z.boolean().optional()),
});
export type SettingsPatch = z.output<typeof settingsPatchBody>;
