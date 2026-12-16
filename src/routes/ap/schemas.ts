import { z } from 'zod';
import { dateField, textField } from '../../core/fields.js';

export const agingQuery = z.object({ as_of: dateField });
export const statementParams = z.object({ supplierId: textField });
export const statementQuery = z.object({ from: dateField, until: dateField });
