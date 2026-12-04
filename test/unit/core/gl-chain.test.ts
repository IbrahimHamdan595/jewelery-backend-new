import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { entryHash, type CanonicalValue } from '../../../src/core/canonical.js';
import { glChainFields } from '../../../src/core/gl-chain.js';
import { normaliseLine } from '../../../src/core/gl-lines.js';

type Vector = { name: string; fields: Record<string, CanonicalValue>; prev: string; canonical: string; sha256: string };
const vectors = JSON.parse(readFileSync(new URL('../../fixtures/hash-vectors.json', import.meta.url), 'utf8')) as Vector[];

describe('glChainFields', () => {
  it('equals the hash-vectors GL vector and its sha256', () => {
    const v = vectors.find((x) => x.name === 'gl_entry_two_lines')!;
    const fields = glChainFields(
      {
        entryNo: 'JE-20261115-001',
        entryDate: '2026-11-15',
        memo: 'gold sale',
        sourceType: 'MANUAL',
        sourceId: null,
        reversesEntryId: null,
        actorUserId: 'u-admin',
        occurredAt: '2026-11-15T10:00:00.000Z',
      },
      [
        normaliseLine({
          accountId: 'acc-cogs',
          moneyDebit: '1.11',
          moneyCredit: '2.22',
          fxRate: '3.333333',
          baseDebit: '4.44',
          baseCredit: '5.55',
          metalDebitGrams: '6.666',
          metalCreditGrams: '7.777',
          karat: 'K21',
          memo: 'line one',
        }),
        normaliseLine({
          accountId: 'acc-inv',
          moneyDebit: '8.88',
          moneyCredit: '9.99',
          currency: 'LBP',
          fxRate: '89500',
          baseDebit: '5.55',
          baseCredit: '4.44',
          metalDebitGrams: '7.777',
          metalCreditGrams: '6.666',
          karat: 'K21',
        }),
      ],
    );
    expect(fields).toEqual(v.fields);
    expect(entryHash(fields, v.prev)).toBe(v.sha256);
  });
});
