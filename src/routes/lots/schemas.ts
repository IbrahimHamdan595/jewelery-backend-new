import { z } from 'zod';
import { pydanticJsonOrNull } from '../../core/datetime-out.js';
import { decimalString, instantField, textField } from '../../core/fields.js';
import { HttpError } from '../../core/http-errors.js';
import { lotsourceEnum } from '../../db/schema.js';

type LotSource = (typeof lotsourceEnum.enumValues)[number];
/** The only sources this endpoint creates; the rest come from the buyback, supplier and melt flows. */
export const API_LOT_SOURCES: readonly LotSource[] = ['SEED', 'ADJUSTMENT'];

/** Exact match only, as Python's enum is. */
export function parseLotSource(raw: string): LotSource {
  const s = lotsourceEnum.enumValues.find((v) => v === raw);
  if (!s) throw new HttpError(422, `Invalid source '${raw}'`);
  return s;
}

// Python's field order; prefault so the default is scaled like a sent value
export const lotCreateBody = z.object({
  karat: textField,
  weight_grams: decimalString({ precision: 10, scale: 3, gt: 0 }),
  source: textField,
  cost_basis_usd: decimalString({ precision: 12, scale: 2, ge: 0 }).prefault('0'),
  acquired_at: instantField.nullable().optional(),
  notes: textField.nullable().optional(),
});

// unknown keys are stripped, so weight cannot change here
export const lotUpdateBody = z.object({ notes: textField.nullable().optional() });

export const lotParams = z.object({ id: textField });

type LotRow = {
  id: string;
  karat: string;
  weightGrams: string;
  weightRemainingGrams: string;
  source: string;
  sourceRefType: string | null;
  sourceRefId: string | null;
  costBasisUsd: string;
  acquiredAt: string | null;
  notes: string | null;
  isDepleted: boolean;
  createdAt: string | null;
  updatedAt: string | null;
};

/** Python's LotOut. */
export const lotOut = (l: LotRow) => ({
  id: l.id,
  karat: l.karat,
  weight_grams: l.weightGrams,
  weight_remaining_grams: l.weightRemainingGrams,
  source: l.source,
  source_ref_type: l.sourceRefType,
  source_ref_id: l.sourceRefId,
  cost_basis_usd: l.costBasisUsd,
  acquired_at: pydanticJsonOrNull(l.acquiredAt),
  notes: l.notes,
  is_depleted: l.isDepleted,
  created_at: pydanticJsonOrNull(l.createdAt),
  updated_at: pydanticJsonOrNull(l.updatedAt),
});
