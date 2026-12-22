-- Fixed PDF rows for jewelry_ref (after reset-ref.sql, seed-accounting.sql and seed-ar.sql) or a jewelry_test_* database only, never real data.
-- One DO block, so psql and runSqlFile run it alike; the guard and every write share the block, so a failed guard writes nothing.
-- Node's phase-14 contract test loads it after seed-accounting.sql and seed-ar.sql with runSqlFile. Every created_at is fixed;
-- no row has a GL entry, an order, a supplier or a tax code. ref_pdf_bill_ar's Arabic number is the ASCII-safe file name case.
DO $$
BEGIN
  IF NOT (current_database() = 'jewelry_ref' OR current_database() LIKE 'jewelry\_test\_%') THEN
    RAISE EXCEPTION 'refusing: seed-pdf.sql is for jewelry_ref or a jewelry_test_* database, not %', current_database();
  END IF;
INSERT INTO customers (id, name, phone, email, currency, credit_limit, notes, is_active, created_at) VALUES
  ('ref_pdf_cust', 'محمد العامل', NULL, NULL, 'USD', NULL, NULL, true, '2026-01-01 00:00:11+00');
INSERT INTO ar_invoices (id, invoice_no, customer_id, order_id, invoice_date, due_date, currency, subtotal, vat_amount, total, amount_paid, status, gl_entry_id, memo, created_at, fx_rate) VALUES
  ('ref_pdf_inv', 'AR-20260805-009', 'ref_pdf_cust', NULL, '2026-08-05', NULL, 'USD', 1000.00, 110.00, 1110.00, 500.00, 'PARTIAL', NULL, 'Contract seed', '2026-01-01 00:01:11+00', 1),
  ('ref_pdf_inv_void', 'AR-20260806-009', 'ref_pdf_cust', NULL, '2026-08-06', NULL, 'USD', 50.00, 0.00, 50.00, 0.00, 'VOID', NULL, 'Contract seed', '2026-01-01 00:01:12+00', 1);
INSERT INTO ar_invoice_lines (id, invoice_id, description, quantity, unit_price, line_total) VALUES
  ('ref_pdf_inv_l1', 'ref_pdf_inv', 'خاتم ذهب', 1, 1000.00, 1000.00),
  ('ref_pdf_inv_void_l1', 'ref_pdf_inv_void', 'Ring', 1, 50.00, 50.00);
INSERT INTO vendor_bills (id, bill_no, vendor_name, supplier_id, bill_date, due_date, currency, subtotal, vat_amount, total, amount_paid, status, payment_system_key, gl_entry_id, memo, tax_code_id, created_at, fx_rate) VALUES
  ('ref_pdf_bill', 'BILL-9', 'Gold Supplier', NULL, '2026-08-05', NULL, 'USD', 800.00, 0.00, 800.00, 0.00, 'OPEN', NULL, NULL, 'Contract seed', NULL, '2026-01-01 00:02:11+00', 1),
  ('ref_pdf_bill_ar', 'فاتورة-١', 'مورّد الذهب', NULL, '2026-08-06', NULL, 'USD', 100.00, 0.00, 100.00, 0.00, 'OPEN', NULL, NULL, 'Contract seed', NULL, '2026-01-01 00:02:12+00', 1);
INSERT INTO vendor_bill_lines (id, bill_id, description, expense_account_id, amount) VALUES
  ('ref_pdf_bill_l1', 'ref_pdf_bill', 'Rent', 'ref_acct_rent', 800.00),
  ('ref_pdf_bill_ar_l1', 'ref_pdf_bill_ar', 'إيجار', 'ref_acct_rent', 100.00);
END $$;
