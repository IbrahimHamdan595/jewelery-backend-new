import { z } from 'zod';
import { textField } from '../../core/fields.js';
import { queryInt } from '../query.js';

export const lookupQuery = z.object({ phone: textField.default('') });

export const customerListQuery = z.object({
  search: textField.default(''),
  sort: z.enum(['spent', 'orders', 'recent', 'name']).default('recent'),
  page: queryInt(1, 1),
  page_size: queryInt(25, 1, 100),
});

export const customerParams = z.object({ id: textField });

/** Absent or null leaves a field as it is; a blank phone, email or notes clears it; a blank name is the handler's 422. */
export const customerUpdateBody = z.object({
  name: textField.nullable().optional(),
  phone: textField.nullable().optional(),
  email: textField.nullable().optional(),
  notes: textField.nullable().optional(),
});
