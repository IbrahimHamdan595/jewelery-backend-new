import { describe, expect, it } from 'vitest';
import { HttpError } from '../../../src/core/http-errors.js';
import { applyPayment, checkAllocations, fifoAllocate, type DocStatus, type OpenDoc } from '../../../src/core/allocations.js';
import { assertTender } from '../../../src/core/gl-fx.js';

const doc = (id: string, over: Partial<OpenDoc> = {}): OpenDoc => ({
  id, number: `INV-${id}`, currency: 'USD', total: '100.00', amountPaid: '0.00', status: 'OPEN', ...over,
});
const lock = (...docs: OpenDoc[]) => new Map(docs.map((d) => [d.id, d]));
const pay = { amount: '100.00', currency: 'USD' };
const pick = (docId: string, amount: string) => ({ docId, amount });
const refusal = (fn: () => void): { status: number; detail: unknown } => {
  try {
    fn();
  } catch (e) {
    if (e instanceof HttpError) return { status: e.status, detail: e.detail };
    throw e;
  }
  throw new Error('expected a refusal');
};
const check = (picks: ReturnType<typeof pick>[], locked: Map<string, OpenDoc>, p = pay, label: 'invoice' | 'bill' = 'invoice', between?: () => void) =>
  checkAllocations(picks, locked, p, label, between);

describe('checkAllocations', () => {
  const A = doc('a');
  it('an unknown document → 422 "Invoice not found for allocation 1."', () => {
    expect(refusal(() => check([pick('x', '1.00')], lock(A)))).toEqual({ status: 422, detail: 'Invoice not found for allocation 1.' });
  });
  it("label 'bill' → 'Bill not found for allocation 1.'", () => {
    expect(refusal(() => check([pick('x', '1.00')], lock(A), pay, 'bill'))).toEqual({ status: 422, detail: 'Bill not found for allocation 1.' });
  });
  it('[unknown, unknown] → not found for allocation 1', () => {
    expect(refusal(() => check([pick('x', '1.00'), pick('x', '1.00')], lock(A))).detail).toBe('Invoice not found for allocation 1.');
  });
  it('the same document twice → 422 "Allocation 2 repeats an earlier invoice."', () => {
    expect(refusal(() => check([pick('a', '1.00'), pick('a', '1.00')], lock(A)))).toEqual({ status: 422, detail: 'Allocation 2 repeats an earlier invoice.' });
  });
  it("label 'bill' → 'Allocation 2 repeats an earlier bill.'", () => {
    expect(refusal(() => check([pick('a', '1.00'), pick('a', '1.00')], lock(A), pay, 'bill')).detail).toBe('Allocation 2 repeats an earlier bill.');
  });
  it('a document in another currency → 422 with the settlement text', () => {
    const L = doc('l', { currency: 'LBP' });
    expect(refusal(() => check([pick('l', '1.00')], lock(L)))).toEqual({
      status: 422,
      detail: 'settlement recorded in USD cannot be applied to a LBP document — record it in LBP',
    });
  });
  it('a VOID document → 409 "Invoice INV-v is void."', () => {
    const V = doc('v', { status: 'VOID' });
    expect(refusal(() => check([pick('v', '1.00')], lock(V)))).toEqual({ status: 409, detail: 'Invoice INV-v is void.' });
  });
  it("label 'bill' → 409 'Bill INV-v is void.'", () => {
    const V = doc('v', { status: 'VOID' });
    expect(refusal(() => check([pick('v', '1.00')], lock(V), pay, 'bill')).detail).toBe('Bill INV-v is void.');
  });
  it('more than owed → 409 "Cannot apply 60.00 to invoice INV-p: only 50.00 is owed."', () => {
    const P = doc('p', { amountPaid: '50.00', status: 'PARTIAL' });
    expect(refusal(() => check([pick('p', '60.00')], lock(P)))).toEqual({
      status: 409,
      detail: 'Cannot apply 60.00 to invoice INV-p: only 50.00 is owed.',
    });
  });
  it('a PAID document owes 0.00', () => {
    const P = doc('p', { amountPaid: '100.00', status: 'PAID' });
    expect(refusal(() => check([pick('p', '1.00')], lock(P))).detail).toBe('Cannot apply 1.00 to invoice INV-p: only 0.00 is owed.');
  });
  it('a PAID document owes 0.00 even when its amount_paid is below its total', () => {
    const P = doc('p', { amountPaid: '40.00', status: 'PAID' });
    expect(refusal(() => check([pick('p', '1.00')], lock(P))).detail).toBe('Cannot apply 1.00 to invoice INV-p: only 0.00 is owed.');
  });
  it('a pick equal to what is owed passes; one cent more → 409', () => {
    expect(() => check([pick('a', '100.00')], lock(A))).not.toThrow();
    expect(refusal(() => check([pick('a', '100.01')], lock(A), { amount: '200.00', currency: 'USD' })).status).toBe(409);
  });
  it('picks totalling the payment pass; one cent more → 422', () => {
    const B = doc('b');
    expect(() => check([pick('a', '60.00'), pick('b', '40.00')], lock(A, B))).not.toThrow();
    expect(refusal(() => check([pick('a', '60.00'), pick('b', '40.01')], lock(A, B)))).toEqual({
      status: 422,
      detail: 'Allocations total 100.01 is more than the payment of 100.00.',
    });
  });
  it('picks below the payment pass (the rest is left unapplied)', () => {
    expect(() => check([pick('a', '10.00')], lock(A))).not.toThrow();
  });
  it('[a USD pick above what is owed, an LBP pick] on a USD receipt → 422 settlement text, not 409', () => {
    const L = doc('l', { currency: 'LBP' });
    expect(refusal(() => check([pick('a', '150.00'), pick('l', '1.00')], lock(A, L)))).toEqual({
      status: 422,
      detail: 'settlement recorded in USD cannot be applied to a LBP document — record it in LBP',
    });
  });
  it('[a VOID pick, an LBP pick] → 422 settlement text', () => {
    const V = doc('v', { status: 'VOID' });
    const L = doc('l', { currency: 'LBP' });
    expect(refusal(() => check([pick('v', '1.00'), pick('l', '1.00')], lock(V, L))).status).toBe(422);
  });
  it('[a repeated pick, an LBP pick] → settlement text, before the repeat', () => {
    const L = doc('l', { currency: 'LBP' });
    expect(refusal(() => check([pick('a', '1.00'), pick('a', '1.00'), pick('l', '1.00')], lock(A, L))).detail).toMatch(/^settlement recorded in USD/);
  });
  it('[I, I] → 422 "Allocation 2 repeats an earlier invoice." (nothing else wrong)', () => {
    expect(refusal(() => check([pick('a', '1.00'), pick('a', '1.00')], lock(A))).status).toBe(422);
  });
  it('between runs after the lookup and currency checks, before repeat, void, owed and sum', () => {
    const calls: string[] = [];
    const between = () => {
      calls.push('between');
      throw new HttpError(422, 'cannot settle');
    };
    const V = doc('v', { status: 'VOID' });
    expect(refusal(() => check([pick('v', '1.00')], lock(V), pay, 'invoice', between)).detail).toBe('cannot settle');
    expect(calls).toEqual(['between']);
    // a missing document is still refused first
    expect(refusal(() => check([pick('x', '1.00')], lock(V), pay, 'invoice', between)).detail).toBe('Invoice not found for allocation 1.');
    expect(calls).toEqual(['between']);
    // a passing between lets the later rules run
    expect(refusal(() => check([pick('v', '1.00')], lock(V), pay, 'invoice', () => undefined)).status).toBe(409);
  });
  it('an empty list passes and between still runs once', () => {
    let n = 0;
    check([], lock(A), pay, 'invoice', () => void n++);
    expect(n).toBe(1);
  });
});

describe('assertTender', () => {
  it('same currency, or a USD document paid in any tender, passes', () => {
    expect(() => assertTender('LBP', 'LBP')).not.toThrow();
    expect(() => assertTender('USD', 'LBP')).not.toThrow();
    expect(() => assertTender('USD', 'USD')).not.toThrow();
  });
  it('an LBP document into USD cash → 422 cannot settle', () => {
    expect(refusal(() => assertTender('LBP', 'USD'))).toEqual({
      status: 422,
      detail: 'cannot settle a LBP document with USD cash; use a LBP cash account',
    });
  });
});

describe('fifoAllocate', () => {
  it('100 and 50 owed, 120 paid → picks 100 and 20, remaining 0.00', () => {
    const r = fifoAllocate([doc('a'), doc('b', { total: '50.00' })], '120.00');
    expect(r).toEqual({ picks: [pick('a', '100.00'), pick('b', '20.00')], remaining: '0.00' });
  });
  it('30 owed, 100 paid → pick 30, remaining 70.00', () => {
    expect(fifoAllocate([doc('a', { total: '30.00' })], '100.00')).toEqual({ picks: [pick('a', '30.00')], remaining: '70.00' });
  });
  it('an owed of 0 is skipped', () => {
    const r = fifoAllocate([doc('a', { amountPaid: '100.00', status: 'PAID' }), doc('b')], '40.00');
    expect(r).toEqual({ picks: [pick('b', '40.00')], remaining: '0.00' });
  });
  it('a VOID document is skipped even with an owed balance', () => {
    const r = fifoAllocate([doc('v', { status: 'VOID' }), doc('b')], '40.00');
    expect(r).toEqual({ picks: [pick('b', '40.00')], remaining: '0.00' });
  });
  it('stops once nothing remains', () => {
    expect(fifoAllocate([doc('a'), doc('b')], '100.00').picks).toEqual([pick('a', '100.00')]);
  });
});

describe('applyPayment', () => {
  it('partial → PARTIAL; exact → PAID', () => {
    const s = (x: ReturnType<typeof applyPayment>['status']): DocStatus => x;
    expect(applyPayment(doc('a'), '40.00')).toEqual({ amountPaid: '40.00', status: s('PARTIAL') });
    expect(applyPayment(doc('a', { amountPaid: '40.00' }), '60.00')).toEqual({ amountPaid: '100.00', status: 'PAID' });
  });
});
