import { eq } from 'drizzle-orm';
import type { DbOrTx } from '../db/client.js';
import { settings } from '../db/schema.js';
import { pydanticJson } from './datetime-out.js';

export type SettingsRow = typeof settings.$inferSelect;

// [SCALE] one primary-key read, deliberately uncached: with several instances a cache would serve the old VAT after a PATCH elsewhere
export async function getSettings(db: DbOrTx): Promise<SettingsRow | undefined> {
  const [row] = await db.select().from(settings).where(eq(settings.id, 'singleton'));
  return row;
}

/** SettingsOut in the contract's key order (decimals already strings at column scale). */
export function settingsOut(row: SettingsRow) {
  return {
    id: row.id,
    store_name: row.storeName,
    store_name_ar: row.storeNameAr,
    logo_url: row.logoUrl,
    address: row.address,
    phone: row.phone,
    vat_number: row.vatNumber,
    default_margin_pct: row.defaultMarginPct,
    default_making_charge: row.defaultMakingCharge,
    markup_k18: row.markupK18,
    markup_k21: row.markupK21,
    markup_k24: row.markupK24,
    vat_percent: row.vatPercent,
    lbp_exchange_rate: row.lbpExchangeRate,
    receipt_footer: row.receiptFooter,
    gold_refresh_minutes: row.goldRefreshMinutes,
    default_buyback_margin_mode: row.defaultBuybackMarginMode,
    default_buyback_margin_value: row.defaultBuybackMarginValue,
    buyback_rate_drift_pct_max: row.buybackRateDriftPctMax,
    nisab_grams: row.nisabGrams,
    max_discount_percent: row.maxDiscountPercent,
    accounting_auto_post_enabled: row.accountingAutoPostEnabled,
    updated_at: pydanticJson(row.updatedAt),
  };
}

