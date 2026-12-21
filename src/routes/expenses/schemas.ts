import { z } from 'zod';
import type { BillRow, listExpenseAccounts } from '../../core/expenses.js';
import { atMost, dateField, decimalString, nonEmpty, orNull, shortTextField, textField } from '../../core/fields.js';

type ExpenseAccount = Awaited<ReturnType<typeof listExpenseAccounts>>[number];
export const expenseAccountOut = (a: ExpenseAccount) => ({ id: a.id, code: a.code, name: a.name, system_key: a.systemKey });

const billLineBody = z.object({
  description: textField.default(''),
  expense_account_id: orNull(textField),
  expense_system_key: orNull(textField),
  amount: decimalString({ precision: 18, scale: 2, gt: 0 }),
});

/** Python's VendorBillCreate, in its key order. `currency` and `payment_system_key` are text here and checked by parseChoice in the route. */
export const billBody = z.object({
  vendor_name: shortTextField,
  supplier_id: orNull(textField),
  bill_date: dateField,
  due_date: orNull(dateField),
  memo: textField.default(''),
  payment_system_key: orNull(textField),
  tax_code_id: orNull(textField),
  currency: textField.default('USD'),
  fx_rate: orNull(decimalString({ precision: 18, scale: 6, gt: 0 })),
  // shortcut: 500 lines is far above a real bill; raise it with the one-insert limit in mind (Postgres 65,535 parameters)
  lines: z.array(billLineBody).superRefine(nonEmpty).superRefine(atMost(500)),
});

/** Python's `from_date` (alias `from`) and `until`, both required. */
export const reportQuery = z.object({ from: dateField, until: dateField });

export const billListQuery = z.object({ vendor_name: textField.default('') });

const paymentAllocationBody = z.object({ bill_id: textField, amount: decimalString({ precision: 18, scale: 2, gt: 0 }) });

/** Python's VendorPaymentCreate, in its key order (R14: CASH and USD by default). `allocations` null, absent or [] means oldest first. */
export const paymentBody = z.object({
  vendor_name: shortTextField,
  payment_date: dateField,
  amount: decimalString({ precision: 18, scale: 2, gt: 0 }),
  payment_system_key: textField.default('CASH'),
  memo: textField.default(''),
  // shortcut: 500 allocations is far above a real payment; raise it with the one-insert limit in mind (Postgres 65,535 parameters)
  allocations: orNull(z.array(paymentAllocationBody).superRefine(atMost(500))),
  currency: textField.default('USD'),
  fx_rate: orNull(decimalString({ precision: 18, scale: 6, gt: 0 })),
});

export const billListItem = (b: BillRow) => ({
  id: b.id, bill_no: b.billNo, vendor_name: b.vendorName, bill_date: b.billDate, total: b.total, currency: b.currency, amount_paid: b.amountPaid, status: b.status,
});
