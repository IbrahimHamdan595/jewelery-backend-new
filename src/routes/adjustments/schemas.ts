import { z } from 'zod';
import { decimalString, minChars, shortTextField, textField } from '../../core/fields.js';
import { queryInt } from '../query.js';

/** Python's AdjustmentCreate, in its key order. `delta` is signed (the manual_adjustments.delta column). */
export const adjustmentBody = z.object({
  target_type: textField,
  target_id: shortTextField, // ix_manual_adjustments_target is a btree
  delta: decimalString({ precision: 12, scale: 3 }),
  reason: textField,
  notes: textField.pipe(minChars(1)),
});

export const adjustmentListQuery = z.object({
  target_type: textField.default(''),
  target_id: textField.default(''),
  page: queryInt(1, 1),
  page_size: queryInt(50, 1, 200),
});
