import type { karatEnum } from '../db/schema.js';

export type Karat = (typeof karatEnum.enumValues)[number];

/** Fineness as the shop prices it (K24 is 0.999, not 1). Strings: money math stays in Dec. */
export const KARAT_PURITY: Readonly<Record<Karat, string>> = { K18: '0.750', K21: '0.875', K22: '0.917', K24: '0.999' };
