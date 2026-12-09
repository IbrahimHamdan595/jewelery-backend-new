import { z } from 'zod';
import { dateField, maxChars, textField } from '../../core/fields.js';
import { queryInt } from '../query.js';

export const snapshotParams = z.object({ id: textField });

export const snapshotCreateBody = z.object({
  assessment_date: dateField,
  notes: textField.pipe(maxChars(1000)).nullable().default(null),
});

/** Python's list_snapshots parameters, in its order (the order of the 422 items). */
export const snapshotListQuery = z.object({
  page: queryInt(1, 1),
  page_size: queryInt(50, 1, 200),
  from_date: dateField.optional(),
  to_date: dateField.optional(),
});
