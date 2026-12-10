import { HttpError } from './http-errors.js';
import { Dec, money } from './money.js';

export type DocStatus = 'OPEN' | 'PARTIAL' | 'PAID' | 'VOID';
export type OpenDoc = { id: string; number: string; currency: string; total: string; amountPaid: string; status: DocStatus };
export type Pick = { docId: string; amount: string };

const owedOf = (d: OpenDoc): Dec => new Dec(d.total).minus(d.amountPaid);

/**
 * Hand-picked allocations (S1), after the caller locked the paying party's documents.
 * Python's order where it answers (not found, currency, `between`), then the rules Python never had.
 */
export function checkAllocations(
  picks: readonly Pick[],
  locked: ReadonlyMap<string, OpenDoc>,
  payment: { amount: string; currency: string },
  label: 'invoice' | 'bill',
  between?: () => void,
): void {
  const Label = label[0]!.toUpperCase() + label.slice(1);
  picks.forEach((p, i) => {
    const d = locked.get(p.docId);
    if (!d) throw new HttpError(422, `${Label} not found for allocation ${i + 1}.`);
    if (d.currency !== payment.currency) {
      throw new HttpError(422, `settlement recorded in ${payment.currency} cannot be applied to a ${d.currency} document — record it in ${d.currency}`);
    }
  });
  between?.();
  const seen = new Set<string>();
  let sum = new Dec(0);
  picks.forEach((p, i) => {
    if (seen.has(p.docId)) throw new HttpError(422, `Allocation ${i + 1} repeats an earlier ${label}.`);
    seen.add(p.docId);
    const d = locked.get(p.docId)!;
    if (d.status === 'VOID') throw new HttpError(409, `${Label} ${d.number} is void.`);
    const owed = d.status === 'PAID' ? new Dec(0) : owedOf(d);
    if (new Dec(p.amount).gt(owed)) {
      throw new HttpError(409, `Cannot apply ${money(p.amount)} to ${label} ${d.number}: only ${money(owed)} is owed.`);
    }
    sum = sum.plus(p.amount);
  });
  if (sum.gt(payment.amount)) {
    throw new HttpError(422, `Allocations total ${money(sum)} is more than the payment of ${money(payment.amount)}.`);
  }
}

/** Oldest first: the caller passes the documents in that order. */
export function fifoAllocate(docs: readonly OpenDoc[], amount: string): { picks: Pick[]; remaining: string } {
  let remaining = new Dec(amount);
  const picks: Pick[] = [];
  for (const d of docs) {
    if (remaining.lte(0)) break;
    if (d.status === 'VOID') continue;
    const owed = owedOf(d);
    if (owed.lte(0)) continue;
    const take = Dec.min(remaining, owed);
    picks.push({ docId: d.id, amount: money(take) });
    remaining = remaining.minus(take);
  }
  return { picks, remaining: money(remaining) };
}

export function applyPayment(doc: OpenDoc, amount: string): { amountPaid: string; status: 'PARTIAL' | 'PAID' } {
  const paid = new Dec(doc.amountPaid).plus(amount);
  return { amountPaid: money(paid), status: paid.gte(doc.total) ? 'PAID' : 'PARTIAL' };
}
