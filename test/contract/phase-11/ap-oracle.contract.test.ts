import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { apAging, supplierStatement, type AgingOut, type StatementOut } from '../../../src/core/ap.js';
import { supplierBalances, supplierPayments, supplierPurchases, suppliers } from '../../../src/db/schema.js';
import { seedDatabase } from '../../../src/db/seed.js';
import { ADMIN } from '../../helpers/app.js';
import { createTestDatabase } from '../../helpers/db.js';
import { adminId } from '../../helpers/gl.js';

// The recording comes from tools/ref/ap-oracle.sh: Python's compute_ap_aging (asserted equal to the per-supplier oracle there) and
// supplier_statement over the same fixture. Node loads the same documents into a fresh database and answers with apAging and supplierStatement.

type Fixture = {
  as_of: string[];
  statements: { name: string; supplier_id: string; from: string; until: string }[];
  suppliers: { id: string; name: string; created_at: string }[];
  purchases: { id: string; supplier_id: string; occurred_at: string; payment_mode: 'CASH' | 'GOLD' | 'MIXED'; total_cash_due: string; cash_paid_at_creation: string; total_grams_due_by_karat: Record<string, string>; grams_paid_at_creation_by_karat: Record<string, string>; created_at: string }[];
  payments: { id: string; supplier_id: string; paid_at: string; unit: 'CASH' | 'GOLD'; karat: 'K18' | 'K21' | 'K22' | 'K24' | null; amount: string }[];
  balances: { supplier_id: string; unit: 'CASH' | 'GOLD'; karat: string; balance: string }[];
};
type PyStatement = Omit<StatementOut, 'opening_cash_balance'>;
type Oracle = { recordedAt: string; aging: Record<string, AgingOut>; statements: { name: string; result: PyStatement }[] };

const fixture = JSON.parse(readFileSync(new URL('../../fixtures/ap-oracle-documents.json', import.meta.url), 'utf8')) as Fixture;
const oracle = JSON.parse(readFileSync(new URL('./ap-oracle.json', import.meta.url), 'utf8')) as Oracle;

const buckets = (b: Partial<Record<string, string>> = {}) => ({ '0_30': '0.00', '31_60': '0.00', '61_90': '0.00', '90_plus': '0.00', ...b });

type Planned<T, P> = { why: string; expect: (py: P) => T };

/** Aging: Node's answer, written out where it differs from Python's (S8 and G9; Python counted everything up to today and used the UTC day). */
const AGING: Record<string, Planned<AgingOut, AgingOut>> = {
  '2026-06-30': {
    why: "S8: S11's 120.00 purchase of 07-10 and its 30.00 payment of 07-12 come after as_of, so only the 100.00 of 06-01 is owed (Python 190.00); S12's 10.000 K21 bought 06-20 was repaid 07-08, so it is still owed on 06-30 (Python: none). G9: S10's purchase at 22:30Z on 05-30 is 05-31 in Beirut, 30 days old, so 0_30 (Python: the UTC day, 31 days, 31_60)",
    expect: (py) => ({
      ...py,
      cash_buckets: buckets({ '0_30': '337.00', '31_60': '440.00', '61_90': '420.50', '90_plus': '2005.00' }),
      cash_total: '3202.50',
      metal_owed_by_karat: { ...py.metal_owed_by_karat, K21: '52.845' },
      by_supplier: {
        ...py.by_supplier,
        S10: { name: 'Late purchase', cash_buckets: buckets({ '0_30': '75.00' }), metal_by_karat: {} },
        S11: { name: 'After as-of', cash_buckets: buckets({ '0_30': '100.00' }), metal_by_karat: {} },
        S12: { name: 'Gold repaid after', cash_buckets: buckets(), metal_by_karat: { K21: '10.000' } },
      },
    }),
  },
};

/** Statements: every one gains `opening_cash_balance` (S3); S09 starts from its 200.00 of May, S10's purchase falls on its Beirut day (G9). */
const STATEMENTS: Record<string, Planned<StatementOut, PyStatement>> = {
  'S09 owed from May, June statement': {
    why: 'S3: the 200.00 bought in May is the opening balance, so the 80.00 payment leaves 120.00 (Python started at zero: -80.00)',
    expect: (py) => ({ ...py, opening_cash_balance: '200.00', events: [{ ...py.events[0]!, balance: '120.00' }], closing_cash_balance: '120.00' }),
  },
  'S10 the 22:30 UTC purchase': {
    why: 'G9: 22:30Z on 05-30 is 05-31 in Beirut (Python: 05-30); opening is 0.00 (S3)',
    expect: (py) => ({ ...py, opening_cash_balance: '0.00', events: [{ ...py.events[0]!, date: '2026-05-31' }] }),
  },
  'S01 Bullion, the whole year': {
    why: 'S3: the new key, 0.00 here (nothing before 2026-01-01); everything else equal',
    expect: (py) => ({ ...py, opening_cash_balance: '0.00' }),
  },
};

let t: Awaited<ReturnType<typeof createTestDatabase>>;
beforeAll(async () => {
  t = await createTestDatabase();
  await seedDatabase(t.db, ADMIN);
  const actor = await adminId(t.db);
  await t.db.insert(suppliers).values(fixture.suppliers.map((s) => ({ id: s.id, name: s.name, createdAt: s.created_at })));
  await t.db.insert(supplierPurchases).values(
    fixture.purchases.map((p) => ({
      id: p.id,
      supplierId: p.supplier_id,
      occurredAt: p.occurred_at,
      paymentMode: p.payment_mode,
      totalCashDue: p.total_cash_due,
      cashPaidAtCreation: p.cash_paid_at_creation,
      totalGramsDueByKarat: p.total_grams_due_by_karat,
      gramsPaidAtCreationByKarat: p.grams_paid_at_creation_by_karat,
      createdByUserId: actor,
      createdAt: p.created_at,
    })),
  );
  await t.db.insert(supplierPayments).values(fixture.payments.map((y) => ({ id: y.id, supplierId: y.supplier_id, paidAt: y.paid_at, unit: y.unit, karat: y.karat, amount: y.amount, paidByUserId: actor })));
  await t.db.insert(supplierBalances).values(fixture.balances.map((b) => ({ supplierId: b.supplier_id, unit: b.unit, karat: b.karat, balance: b.balance })));
}, 30_000);
afterAll(() => t?.close());

describe('AP oracle: Python aging and statements vs Node', () => {
  it('every planned difference names a recorded case', () => {
    expect(Object.keys(oracle.aging)).toEqual(fixture.as_of);
    expect(oracle.statements.map((s) => s.name)).toEqual(fixture.statements.map((s) => s.name));
    for (const [asOf, p] of Object.entries(AGING)) {
      const py = oracle.aging[asOf];
      expect(py, asOf).toBeDefined();
      expect(p.expect(py!), `${asOf} must still differ: ${p.why}`).not.toEqual(py);
    }
    for (const [name, p] of Object.entries(STATEMENTS)) {
      const py = oracle.statements.find((s) => s.name === name)?.result;
      expect(py, name).toBeDefined();
      expect(p.expect(py!), `${name} must still differ: ${p.why}`).not.toEqual(py);
    }
  });

  it("Node's AP aging and statements match Python's oracle, apart from S3, S8 and G9", async () => {
    for (const asOf of fixture.as_of) {
      const py = oracle.aging[asOf]!;
      expect(await apAging(t.db, asOf), `aging ${asOf}`).toEqual(AGING[asOf]?.expect(py) ?? py);
    }
    for (const s of fixture.statements) {
      const py = oracle.statements.find((r) => r.name === s.name)!.result;
      expect(await supplierStatement(t.db, s.supplier_id, s.from, s.until), s.name).toEqual(STATEMENTS[s.name]!.expect(py));
    }
  });
});
