import { z } from 'zod';
import { decimalString, maxChars, minChars, textField } from '../../core/fields.js';

/** Unknown keys are stripped. The reason is trimmed before the length check, and the trimmed text is what is stored (owner decision 4). */
export const overrideBody = z.object({
  rate_24k: decimalString({ precision: 10, scale: 2, gt: 0 }),
  reason: textField.trim().pipe(minChars(3)).pipe(maxChars(500)),
  // a rate more than MAX_PLAUSIBLE_DRIFT from the last live one is refused unless the admin confirms it
  confirm: z.boolean().optional(),
});

// None of these reaches SQL (R8): `range` is a Map key, the others are checked by parseCalendarFilter
export const historyQuery = z.object({
  range: z.string().optional(),
  granularity: z.string().optional(),
  date: z.string().optional(),
});

// a Map, not an object: `?range=toString` must not find Object.prototype members (R3)
export const RANGE_HOURS = new Map([
  ['24h', 24],
  ['7d', 168],
  ['30d', 720],
]);
