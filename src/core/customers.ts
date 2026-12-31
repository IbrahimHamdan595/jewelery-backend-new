import { asc, eq } from 'drizzle-orm';
import type { Tx } from '../db/client.js';
import { customers } from '../db/schema.js';
import { HttpError } from './http-errors.js';
import { newId } from './ids.js';

export type ShopCustomerIn = { name: string; phone: string; email: string | null; notes: string | null };

/** The digits of a phone number ("03 123-456" → "03123456"), or null when it has none: how a returning customer is recognised. */
export function phoneKey(phone: string | null | undefined): string | null {
  const digits = (phone ?? '').replace(/\D/g, '');
  // Lebanon's code only: 7 digits after it take the local 0 (+961 3 123 999 is 03 123 999), 8 stay as they are (+961 71 555 001 is 71 555 001)
  return digits.replace(/^(?:00)?961(?=\d{7}$)/, '0').replace(/^(?:00)?961(?=\d{8}$)/, '') || null;
}

export const MIN_PHONE_DIGITS = 6;

/** 422 before any stock moves: details sent must be usable, and showroom staff must say who the customer is. */
export function assertCustomerInput(b: { customer_id: string | null; customer: ShopCustomerIn | null }, role: string): void {
  const c = b.customer;
  if (c) {
    if (c.name.trim() === '') throw new HttpError(422, 'Customer name is required');
    if ((phoneKey(c.phone) ?? '').length < MIN_PHONE_DIGITS) throw new HttpError(422, `Customer phone must have at least ${MIN_PHONE_DIGITS} digits`);
  } else if (role === 'SALES' && !b.customer_id) {
    throw new HttpError(422, 'Customer name and phone are required');
  }
}

/**
 * The order's customer: the id the POS picked (404 if unknown), the oldest customer with this phone's digits, or a new one.
 * Both null when the order names no customer.
 */
export async function resolveCustomer(
  tx: Tx,
  b: { customer_id: string | null; customer: ShopCustomerIn | null },
  actorId: string,
): Promise<{ id: string | null; name: string | null }> {
  if (b.customer_id) {
    const [c] = await tx.select({ id: customers.id, name: customers.name }).from(customers).where(eq(customers.id, b.customer_id));
    if (!c) throw new HttpError(404, 'Customer not found');
    return c;
  }
  return b.customer ? byPhone(tx, b.customer, actorId) : { id: null, name: null };
}

/** What a returning customer's row gains: an email only where it had none, new notes on a line of their own. Pure. */
export function fillIn(row: { email: string | null; notes: string | null }, email: string | null, notes: string | null): { email?: string; notes?: string } {
  const set: { email?: string; notes?: string } = {};
  if (email && !row.email) set.email = email;
  if (notes) set.notes = row.notes ? `${row.notes}\n${notes}` : notes;
  return set;
}

/** A returning customer gets a missing email filled in and new notes appended; nothing is overwritten. */
async function byPhone(tx: Tx, c: ShopCustomerIn, actorId: string): Promise<{ id: string; name: string }> {
  const key = phoneKey(c.phone);
  const email = c.email?.trim() || null;
  const notes = c.notes?.trim() || null;
  // shortcut: two first-time orders for the same new phone at the same instant can create two customers; add a unique phone_key if that bites
  const [existing] = await tx.select().from(customers).where(eq(customers.phoneKey, key!)).orderBy(asc(customers.createdAt), asc(customers.id)).limit(1).for('no key update');
  if (existing) {
    const set = fillIn(existing, email, notes);
    if (Object.keys(set).length) await tx.update(customers).set(set).where(eq(customers.id, existing.id));
    return { id: existing.id, name: existing.name };
  }
  const [row] = await tx
    .insert(customers)
    .values({
      id: newId(), name: c.name.trim(), phone: c.phone.trim(), phoneKey: key, email, notes, currency: 'USD',
      // a shop customer is not an account customer: no credit until accounting sets a limit (NULL would mean unlimited)
      creditLimit: '0', isActive: true, createdBy: actorId,
    })
    .returning({ id: customers.id, name: customers.name });
  return row!;
}
