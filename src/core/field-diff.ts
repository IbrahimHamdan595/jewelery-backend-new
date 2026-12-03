import { Dec } from './money.js';

export type DiffValue = string | boolean | null;
export type FieldChange = { from: DiffValue; to: DiffValue };

function same(a: DiffValue, b: DiffValue, byValue: boolean): boolean {
  if (byValue && typeof a === 'string' && typeof b === 'string') return new Dec(a).eq(b);
  return a === b;
}

/** Python's field diff: the union of keys (a missing key is null); keys in `byValue` compare as decimals. Values are returned as given. */
export function fieldDiff(
  before: Record<string, DiffValue>,
  after: Record<string, DiffValue>,
  byValue: ReadonlySet<string> = new Set(),
): Record<string, FieldChange> {
  const out: Record<string, FieldChange> = {};
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const from = before[key] ?? null;
    const to = after[key] ?? null;
    if (!same(from, to, byValue.has(key))) out[key] = { from, to };
  }
  return out;
}
