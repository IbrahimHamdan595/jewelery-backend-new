import { Decimal } from 'decimal.js';

// Independent clone: never touch the global Decimal config.
export const Dec = Decimal.clone({ precision: 28 });
export type Dec = InstanceType<typeof Dec>;

export const roundHalfUp = (x: Decimal.Value, places: number): Dec =>
  new Dec(x).toDecimalPlaces(places, Dec.ROUND_HALF_UP);

export const roundHalfEven = (x: Decimal.Value, places: number): Dec =>
  new Dec(x).toDecimalPlaces(places, Dec.ROUND_HALF_EVEN);

/** Fixed-point string. Never rounds: callers round first. */
export function toScale(x: Decimal.Value, scale: number): string {
  const d = new Dec(x);
  if (d.decimalPlaces() > scale) {
    throw new RangeError(`${d.toString()} has more than ${scale} decimal places`);
  }
  return d.toFixed(scale);
}

export function money(x: Decimal.Value): string {
  const r = roundHalfUp(x, 2);
  return r.isZero() ? '0.00' : r.toFixed(2);
}
