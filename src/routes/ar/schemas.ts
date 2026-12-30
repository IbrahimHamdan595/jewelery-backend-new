import { z } from 'zod';
import type { ArInvoiceRow, CustomerRow } from '../../core/ar.js';
import { dateField, decimalString, INT4_MAX, intField, nonEmpty, orNull, textField } from '../../core/fields.js';
import { queryInt } from '../query.js';

export const customerCreateBody = z.object({
  name: textField,
  phone: orNull(textField),
  email: orNull(textField),
  notes: orNull(textField),
  currency: textField.default('USD'),
  credit_limit: orNull(decimalString({ precision: 18, scale: 2, ge: 0, minusZero: 'refuse' })),
});

export const customerOut = (c: CustomerRow) => ({
  id: c.id, name: c.name, phone: c.phone, email: c.email, currency: c.currency, credit_limit: c.creditLimit, is_active: c.isActive,
});

const invoiceLineBody = z.object({
  description: textField.default(''),
  quantity: intField({ ge: 1, le: INT4_MAX }).default(1),
  unit_price: decimalString({ precision: 18, scale: 2, ge: 0, minusZero: 'refuse' }),
});

export const invoiceBody = z.object({
  customer_id: textField,
  invoice_date: dateField,
  due_date: orNull(dateField),
  vat_percent: decimalString({ precision: 5, scale: 2, ge: 0, le: 100 }).default('0'),
  memo: textField.default(''),
  fx_rate: orNull(decimalString({ precision: 18, scale: 6, gt: 0 })),
  lines: z.array(invoiceLineBody).superRefine(nonEmpty),
});

export const invoiceListQuery = z.object({ customer_id: textField.default(''), limit: queryInt(200, 1, 1000) });
// every POS sale with a phone makes a customer, so the AR list is searched and capped rather than sent whole
// page or page_size asks for one page with the total; with neither, the whole list up to `limit`
export const customerListQuery = z.object({
  search: textField.default(''),
  limit: queryInt(200, 1, 500),
  page: queryInt(undefined, 1),
  page_size: queryInt(undefined, 1, 100),
});

export const invoiceListItem = (i: ArInvoiceRow) => ({
  id: i.id, invoice_no: i.invoiceNo, customer_id: i.customerId, invoice_date: i.invoiceDate, currency: i.currency, total: i.total, amount_paid: i.amountPaid, status: i.status,
});

const allocationBody = z.object({ invoice_id: textField, amount: decimalString({ precision: 18, scale: 2, gt: 0 }) });

/** `allocations` null, absent or [] means oldest first. */
export const receiptBody = z.object({
  customer_id: textField,
  receipt_date: dateField,
  amount: decimalString({ precision: 18, scale: 2, gt: 0 }),
  payment_system_key: textField.default('CASH'),
  memo: textField.default(''),
  allocations: orNull(z.array(allocationBody)),
  currency: textField.default('USD'),
  fx_rate: orNull(decimalString({ precision: 18, scale: 6, gt: 0 })),
});

export const agingQuery = z.object({ as_of: dateField, customer_id: textField.default('') });
export const statementParams = z.object({ customer_id: textField });
export const statementQuery = z.object({
  from: dateField, until: dateField, format: textField.default(''), lang: textField.default('en'), currency: textField.default(''),
});
