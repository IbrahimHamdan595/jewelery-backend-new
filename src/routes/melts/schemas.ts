import { z } from 'zod';
import { pydanticJson } from '../../core/datetime-out.js';
import { decimalString, INT4_MAX, intField, maxChars, minChars, orNull, textField } from '../../core/fields.js';
import type { MeltResult, UndoResult } from '../../core/melts.js';
import { lotLabelField, lotOut } from '../lots/schemas.js';

/** Python's MeltCreate, in its key order, plus I3's `quantity` (null or absent means 1, ruling 13). Unknown keys are dropped. */
export const meltBody = z.object({
  product_id: orNull(textField),
  walkin_buyback_id: orNull(textField),
  quantity: orNull(intField({ gt: 0, le: INT4_MAX })),
  override_weight_grams: orNull(decimalString({ precision: 10, scale: 3, gt: 0 })),
  override_karat: orNull(textField),
  notes: orNull(textField),
  lot_label: lotLabelField, // Node only: names the lot the melt makes
});

/** Python's MeltOut; `occurred_at` is the stored MELT row's instant (Python printed its own clock after commit). */
export const meltOut = (r: MeltResult) => ({
  id: r.lot.id,
  occurred_at: pydanticJson(r.occurredAt),
  source_type: r.sourceType,
  source_id: r.sourceId,
  lot: lotOut(r.lot),
});

export const undoParams = z.object({ lotId: textField });
/** Node only (owner decision 2a): why the melt was a mistake, kept in the MELT_UNDONE row. */
export const undoBody = z.object({ reason: textField.pipe(minChars(3)).pipe(maxChars(500)) });

/** `quantity_restored` is null for a buyback. */
export const undoOut = (r: UndoResult) => ({ lot: lotOut(r.lot), source_type: r.sourceType, source_id: r.sourceId, quantity_restored: r.quantityRestored });
