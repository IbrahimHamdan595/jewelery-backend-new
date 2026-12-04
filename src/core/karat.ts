import { karatEnum } from '../db/schema.js';
import { HttpError } from './http-errors.js';

export type Karat = (typeof karatEnum.enumValues)[number];

/** Fineness as the shop prices it (K24 is 0.999, not 1). Strings: money math stays in Dec. */
export const KARAT_PURITY: Readonly<Record<Karat, string>> = { K18: '0.750', K21: '0.875', K22: '0.917', K24: '0.999' };

export const KARATS: readonly Karat[] = karatEnum.enumValues;
export const KARAT_LABEL: Record<Karat, '18K' | '21K' | '22K' | '24K'> = { K18: '18K', K21: '21K', K22: '22K', K24: '24K' };

/** Exact match only ('k21' is refused, as Python's enum is). */
export function parseKarat(raw: string): Karat {
  const k = KARATS.find((v) => v === raw);
  if (!k) throw new HttpError(422, `Invalid karat '${raw}'`);
  return k;
}
