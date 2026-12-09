import { z } from 'zod';
import { INT4_MAX, intField, maxChars, minChars, shortTextField, textField } from '../../core/fields.js';
import { queryInt } from '../query.js';

export const takeParams = z.object({ takeId: textField });
export const lineParams = z.object({ takeId: textField, lineId: textField });

export const takeCreateBody = z.object({ notes: textField.pipe(maxChars(1000)).nullable().default(null) });

export const takeListQuery = z.object({
  status: textField.default(''),
  page: queryInt(1, 1),
  page_size: queryInt(50, 1, 200),
});

/** `ref_type` stays text: it is judged after the take lock, as Python's 409 comes first. `ref_id` sits in a btree index. */
export const lineCreateBody = z.object({
  ref_type: textField,
  ref_id: shortTextField,
  counted_qty: intField({ ge: 0, le: INT4_MAX }),
});

export const lineUpdateBody = z.object({ counted_qty: intField({ ge: 0, le: INT4_MAX }) });

export const rejectBody = z.object({ reason: textField.pipe(minChars(3)).pipe(maxChars(500)) });
