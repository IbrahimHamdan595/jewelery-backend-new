import type { coinTypes, products } from '../db/schema.js';
import { KARAT_PURITY, type Karat } from './karat.js';
import { Dec, money } from './money.js';
import type { SettingsRow } from './settings.js';

type ProductRow = typeof products.$inferSelect;
type CoinRow = typeof coinTypes.$inferSelect;

type ProductPrice = {
  purityRate: string;
  effectiveRate: string;
  metalValue: string;
  marginAmount: string;
  stoneValue: string;
  finalPrice: string;
};
export type UnitPrice = { effectiveRate: string; metalValue: string; marginAmount: string; finalPrice: string };
export type KaratMarkups = Pick<SettingsRow, 'markupK18' | 'markupK21' | 'markupK24'>;
export type PricedProduct = Pick<ProductRow, 'karat' | 'weightGrams' | 'marginPercent' | 'makingCharge' | 'stoneValueUsd'>;
export type PricedUnit = Pick<CoinRow, 'karat' | 'weightGrams' | 'markupPerGram' | 'marginMode' | 'marginValue'>;

/** The owner's per-gram addition for a karat; K22 has none. */
export function karatMarkup(m: KaratMarkups, karat: Karat): string {
  const byKarat: Record<Karat, string> = { K18: m.markupK18, K21: m.markupK21, K22: '0', K24: m.markupK24 };
  return byKarat[karat];
}

// Python's calculate_price. Not exported: callers go through priceProduct so a price is never re-derived.
function productPrice(i: {
  rate24k: string;
  karat: Karat;
  weightGrams: string;
  marginPercent: string;
  makingCharge: string;
  karatMarkup: string;
  stoneValue: string | null;
}): ProductPrice {
  const purityRate = new Dec(i.rate24k).times(KARAT_PURITY[i.karat]);
  const effectiveRate = purityRate.plus(i.karatMarkup);
  const metalValue = effectiveRate.times(i.weightGrams);
  const marginAmount = metalValue.times(new Dec(i.marginPercent).div(100));
  const stone = new Dec(i.stoneValue ?? '0');
  // Parts stay unrounded; only the returned figures round, once each.
  const finalPrice = metalValue.plus(marginAmount).plus(i.makingCharge).plus(stone);
  return {
    purityRate: money(purityRate),
    effectiveRate: money(effectiveRate),
    metalValue: money(metalValue),
    marginAmount: money(marginAmount),
    stoneValue: money(stone),
    finalPrice: money(finalPrice),
  };
}

// Python's calculate_unit_price, except the rate follows the type's karat as a product's does (Python priced every unit at 24K).
function unitPrice(i: {
  rate24k: string;
  karat: Karat;
  weightGrams: string;
  markupPerGram: string;
  marginMode: 'USD' | 'PERCENT';
  marginValue: string;
}): UnitPrice {
  if (i.marginMode !== 'USD' && i.marginMode !== 'PERCENT') {
    throw new Error(`margin_mode must be 'USD' or 'PERCENT', got '${String(i.marginMode)}'`);
  }
  const effectiveRate = new Dec(i.rate24k).times(KARAT_PURITY[i.karat]).plus(i.markupPerGram);
  const metalValue = effectiveRate.times(i.weightGrams);
  const marginAmount =
    i.marginMode === 'PERCENT' ? metalValue.times(new Dec(i.marginValue).div(100)) : new Dec(i.marginValue);
  return {
    effectiveRate: money(effectiveRate),
    metalValue: money(metalValue),
    marginAmount: money(marginAmount),
    finalPrice: money(metalValue.plus(marginAmount)),
  };
}

/** The one product price (P1): the stone value is always included. */
export function priceProduct(p: PricedProduct, rate24k: string, m: KaratMarkups): ProductPrice {
  return productPrice({
    rate24k,
    karat: p.karat,
    weightGrams: p.weightGrams,
    marginPercent: p.marginPercent,
    makingCharge: p.makingCharge,
    karatMarkup: karatMarkup(m, p.karat),
    stoneValue: p.stoneValueUsd,
  });
}

export function priceUnit(u: PricedUnit, rate24k: string): UnitPrice {
  return unitPrice({ rate24k, ...u });
}
