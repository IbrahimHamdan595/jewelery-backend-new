import { parseChoice } from './fields.js';
import { HttpError } from './http-errors.js';
import { KARAT_PURITY, type Karat } from './karat.js';
import { Dec, money, roundHalfUp } from './money.js';
import type { SettingsRow } from './settings.js';

export const MARGIN_MODES = ['USD_PER_GRAM', 'PERCENT'] as const;
export type MarginMode = (typeof MARGIN_MODES)[number];

type PriceIn = { rate24k: string; karat: Karat; weightGrams: string; marginMode: string; marginValue: string };

/** Python's compute_buyback_price: each figure is the half-up rounding of its own unrounded value. Checks run mode, PERCENT < 100, effective > 0. */
export function buybackPrice(p: PriceIn): { purityRate: string; effectiveRatePerGram: string; buyPrice: string } {
  if (p.marginMode !== 'USD_PER_GRAM' && p.marginMode !== 'PERCENT') {
    throw new HttpError(422, `margin_mode must be 'USD_PER_GRAM' or 'PERCENT', got '${p.marginMode}'`);
  }
  const margin = new Dec(p.marginValue);
  if (p.marginMode === 'PERCENT' && margin.gte(100)) throw new HttpError(422, `PERCENT margin must be < 100, got ${p.marginValue}`);
  const purity = new Dec(p.rate24k).times(KARAT_PURITY[p.karat]);
  const effective = p.marginMode === 'USD_PER_GRAM' ? purity.minus(margin) : purity.times(new Dec(1).minus(margin.div(100)));
  if (effective.lte(0)) {
    throw new HttpError(422, `Buyback margin produces a non-positive rate (purity_rate=${money(purity)}, effective=${money(effective)}). Refusing to compute.`);
  }
  const r2 = (x: Dec) => roundHalfUp(x, 2).toFixed(2);
  return { purityRate: r2(purity), effectiveRatePerGram: r2(effective), buyPrice: r2(effective.times(p.weightGrams)) };
}

/** A manual price wins (no margin is recorded); else the body's mode and value, else the settings'. '' means the default mode. */
export function resolveMargin(
  b: { manual_price: string | null; margin_mode: string | null; margin_value: string | null },
  s: SettingsRow,
): { priceMode: 'FORMULA' | 'MANUAL'; marginMode: MarginMode | null; marginValue: string | null } {
  if (b.manual_price !== null) return { priceMode: 'MANUAL', marginMode: null, marginValue: null };
  const raw = b.margin_mode || s.defaultBuybackMarginMode;
  return {
    priceMode: 'FORMULA',
    marginMode: parseChoice(MARGIN_MODES, raw, `Invalid margin_mode '${raw}'`),
    marginValue: b.margin_value ?? s.defaultBuybackMarginValue,
  };
}

/** The rate may drift from the quote by at most `maxPct` percent; the limit is compared unrounded, the text prints half-even. */
export function assertRateDrift(current: string, expected: string, maxPct: string): void {
  const exp = new Dec(expected);
  if (exp.lte(0)) return;
  const pct = new Dec(current).minus(exp).abs().div(exp).times(100);
  if (pct.gt(maxPct)) {
    throw new HttpError(
      409,
      `Gold rate drifted ${pct.toFixed(2)}% since quote (quoted ${expected}, current ${money(current)}, max ${maxPct}%). Re-quote and confirm with seller.`,
    );
  }
}
