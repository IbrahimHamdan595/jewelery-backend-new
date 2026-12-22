import { textField } from '../../core/fields.js';

export const invoicePdfParams = { invoice_id: textField };
export const billPdfParams = { bill_id: textField };
export const langQuery = { lang: textField.default('en') };
