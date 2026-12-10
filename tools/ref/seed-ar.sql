-- Fixed receivables rows for jewelry_ref (after reset-ref.sql and seed-accounting.sql) or a jewelry_test_* database only, never real data.
-- One DO block, so psql and runSqlFile run it alike; the guard and every write share the block, so a failed guard writes nothing.
-- Node's phase-09 contract test loads it on a throwaway test database with runSqlFile, as seed-accounting.sql.
-- Every created_at is fixed; every row has gl_entry_id NULL and order_id NULL (Phase 9 seeds no order).
-- Periods 2026-11 and 2026-12 (seed-accounting.sql) are OPEN; 2026-10 is not.
DO $$
BEGIN
  IF NOT (current_database() = 'jewelry_ref' OR current_database() LIKE 'jewelry\_test\_%') THEN
    RAISE EXCEPTION 'refusing: seed-ar.sql is for jewelry_ref or a jewelry_test_* database, not %', current_database();
  END IF;
INSERT INTO customers (id, name, phone, email, currency, credit_limit, notes, is_active, created_at) VALUES
  ('ref_cust_a', 'Contract Customer A', '+961 70 100001', 'a@example.com', 'USD', 1000.00, NULL, true, '2026-01-01 00:00:01+00'),
  ('ref_cust_b', 'Contract Customer B', NULL, NULL, 'LBP', NULL, NULL, true, '2026-01-01 00:00:02+00'),
  ('ref_cust_c', 'Contract Customer C', NULL, NULL, 'USD', NULL, NULL, true, '2026-01-01 00:00:03+00');
INSERT INTO ar_invoices (id, invoice_no, customer_id, order_id, invoice_date, due_date, currency, subtotal, vat_amount, total, amount_paid, status, gl_entry_id, memo, created_at, fx_rate) VALUES
  ('ref_inv_a_old', 'AR-20260801-001', 'ref_cust_a', NULL, '2026-08-01', NULL, 'USD', 300.00, 0.00, 300.00, 0.00, 'OPEN', NULL, 'Contract seed', '2026-01-01 00:01:01+00', 1),
  ('ref_inv_a_part', 'AR-20261101-001', 'ref_cust_a', NULL, '2026-11-01', NULL, 'USD', 200.00, 0.00, 200.00, 50.00, 'PARTIAL', NULL, 'Contract seed', '2026-01-01 00:01:02+00', 1),
  ('ref_inv_b_lbp', 'AR-20261110-001', 'ref_cust_b', NULL, '2026-11-10', NULL, 'LBP', 8950000.00, 0.00, 8950000.00, 0.00, 'OPEN', NULL, 'Contract seed', '2026-01-01 00:01:03+00', 89500),
  ('ref_inv_b_pick', 'AR-20261120-001', 'ref_cust_b', NULL, '2026-11-20', NULL, 'LBP', 1790000.00, 0.00, 1790000.00, 0.00, 'OPEN', NULL, 'Contract seed', '2026-01-01 00:01:04+00', 89500);
INSERT INTO ar_invoice_lines (id, invoice_id, description, quantity, unit_price, line_total) VALUES
  ('ref_invl_a_old', 'ref_inv_a_old', 'Contract seed', 1, 300.00, 300.00),
  ('ref_invl_a_part', 'ref_inv_a_part', 'Contract seed', 1, 200.00, 200.00),
  ('ref_invl_b_lbp', 'ref_inv_b_lbp', 'Contract seed', 1, 8950000.00, 8950000.00),
  ('ref_invl_b_pick', 'ref_inv_b_pick', 'Contract seed', 1, 1790000.00, 1790000.00);
INSERT INTO ar_receipts (id, receipt_no, customer_id, receipt_date, currency, amount, payment_system_key, unapplied_amount, gl_entry_id, memo, created_at, fx_rate) VALUES
  ('ref_rc_a_1', 'RC-20261105-001', 'ref_cust_a', '2026-11-05', 'USD', 50.00, 'CASH', 0.00, NULL, NULL, '2026-01-01 00:02:01+00', 1);
INSERT INTO ar_receipt_allocations (id, receipt_id, invoice_id, amount) VALUES
  ('ref_alloc_a_1', 'ref_rc_a_1', 'ref_inv_a_part', 50.00);
INSERT INTO gl_entry_sequence (day_key, last_seq) VALUES
  ('AR20260801', 1), ('AR20261101', 1), ('AR20261110', 1), ('AR20261120', 1), ('RC20261105', 1);
END $$;
