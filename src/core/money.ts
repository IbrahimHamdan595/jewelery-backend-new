import { Decimal } from 'decimal.js';

// Independent clone: never touch the global Decimal config. Python's default context: 28 digits, ties to even.
export const Dec = Decimal.clone({ precision: 28, rounding: Decimal.ROUND_HALF_EVEN });
export type Dec = InstanceType<typeof Dec>;

/** Strings or Dec only: a JS number has already lost digits before it gets here. */
export type DecInput = string | Dec;

function finite(x: DecInput): Dec {
  const d = new Dec(x);
  if (!d.isFinite()) throw new RangeError(`not a finite decimal: ${d.toString()}`);
  return d;
}

export const roundHalfUp = (x: DecInput, places: number): Dec =>
  finite(x).toDecimalPlaces(places, Dec.ROUND_HALF_UP);

export const roundHalfEven = (x: DecInput, places: number): Dec =>
  finite(x).toDecimalPlaces(places, Dec.ROUND_HALF_EVEN);

/** Fixed-point string. Never rounds: callers round first. */
export function toScale(x: DecInput, scale: number): string {
  const d = finite(x);
  if (d.decimalPlaces() > scale) {
    throw new RangeError(`${d.toString()} has more than ${scale} decimal places`);
  }
  return d.toFixed(scale);
}

export function money(x: DecInput): string {
  const r = roundHalfUp(x, 2);
  return r.isZero() ? '0.00' : r.toFixed(2);
}

/** A half-even quantize printed at `scale` (a GL amount; decimal.js never prints -0.00). */
export const fixedHalfEven = (x: DecInput, scale: number): string => roundHalfEven(x, scale).toFixed(scale);
