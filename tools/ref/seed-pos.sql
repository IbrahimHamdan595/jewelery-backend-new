-- Fixed point-of-sale rows for jewelry_ref (after reset-ref.sql and seed-catalog.sql) or a jewelry_test_* database only, never real data.
-- One DO block, so psql and runSqlFile run it alike; the guard and every write share the block, so a failed guard writes nothing.
-- Node's phase-10 contract test loads it on a throwaway test database with runSqlFile, as seed-ar.sql.
-- Every timestamp is fixed (2026-01-15/16 UTC); each order has its own instant, so the list's order is fixed. Cashier: ref_cashier_000000000000000000001.
-- Totals follow Python's rules: VAT 11% on the pre-discount subtotal, half-even; total = subtotal + VAT - discount; LBP at 89500.
DO $$
BEGIN
  IF NOT (current_database() = 'jewelry_ref' OR current_database() LIKE 'jewelry\_test\_%') THEN
    RAISE EXCEPTION 'refusing: seed-pos.sql is for jewelry_ref or a jewelry_test_* database, not %', current_database();
  END IF;
UPDATE settings SET max_discount_percent = 10;
INSERT INTO products (id, code, name_en, name_ar, category, category_id, karat, weight_grams, margin_percent, making_charge,
  photos, is_active, on_hand_qty, min_stock_qty, status, cost_basis_usd, created_at, updated_at) VALUES
  ('ref_pos_ring', 'REF-POS-RING', 'Gold Ring', '', 'Rings', 'ref_cat_rings', 'K21', 5.000, 15.00, 20.00,
   '[]', true, 3, NULL, 'AVAILABLE', 300.00, '2026-01-07 00:00:00+00', '2026-01-07 00:00:00+00');
INSERT INTO customers (id, name, phone, email, currency, credit_limit, notes, is_active, created_at) VALUES
  ('ref_cust_1', 'Credit Customer', NULL, NULL, 'USD', 5000.00, NULL, true, '2026-01-01 00:00:11+00'),
  ('ref_cust_low', 'Low Limit', NULL, NULL, 'USD', 100.00, NULL, true, '2026-01-01 00:00:12+00');
INSERT INTO orders (id, order_number, status, payment_method, customer_name, cashier_id, subtotal, vat_percent, vat_amount,
  total_usd, total_lbp, lbp_exchange_rate, voided_at, voided_by, void_reason, created_at, discount_percent, discount_amount, customer_id) VALUES
  ('ref_pos_ord_void', 'ORD-20260115-001', 'COMPLETED', 'CASH', NULL, 'ref_cashier_000000000000000000001', 1278.46, 11.00, 140.63,
   1419.09, 127008555.00, 89500.00, NULL, NULL, NULL, '2026-01-15 10:00:00+00', 0.00, 0.00, NULL),
  ('ref_pos_ord_refund', 'ORD-20260115-002', 'COMPLETED', 'CASH', NULL, 'ref_cashier_000000000000000000001', 1000.00, 11.00, 110.00,
   1010.00, 90395000.00, 89500.00, NULL, NULL, NULL, '2026-01-15 10:01:00+00', 10.00, 100.00, NULL),
  ('ref_pos_ord_partial', 'ORD-20260115-003', 'PARTIALLY_REFUNDED', 'CASH', NULL, 'ref_cashier_000000000000000000001', 1046.26, 11.00, 115.09,
   1161.35, 103940825.00, 89500.00, NULL, NULL, NULL, '2026-01-15 10:02:00+00', 0.00, 0.00, NULL),
  ('ref_pos_ord_credit_open', 'ORD-20260115-004', 'COMPLETED', 'CREDIT', 'Credit Customer', 'ref_cashier_000000000000000000001', 755.33, 11.00, 83.09,
   838.42, 75038590.00, 89500.00, NULL, NULL, NULL, '2026-01-15 10:03:00+00', 0.00, 0.00, 'ref_cust_1'),
  ('ref_pos_ord_credit_paid', 'ORD-20260115-005', 'COMPLETED', 'CREDIT', 'Credit Customer', 'ref_cashier_000000000000000000001', 755.33, 11.00, 83.09,
   838.42, 75038590.00, 89500.00, NULL, NULL, NULL, '2026-01-15 10:04:00+00', 0.00, 0.00, 'ref_cust_1'),
  ('ref_pos_ord_credit_refund', 'ORD-20260115-006', 'COMPLETED', 'CREDIT', 'Credit Customer', 'ref_cashier_000000000000000000001', 755.33, 11.00, 83.09,
   838.42, 75038590.00, 89500.00, NULL, NULL, NULL, '2026-01-15 10:05:00+00', 0.00, 0.00, 'ref_cust_1');
INSERT INTO order_items (id, order_id, product_id, product_code, product_name, karat, weight_grams, gold_rate_at_sale, margin_percent,
  making_charge, final_price, created_at, item_kind, coin_type_id, ounce_type_id, quantity, refunded_qty, refunded_amount, refunded_at,
  cost_basis_usd, stone_value_at_sale, stone_cost_at_sale) VALUES
  ('ref_pos_oi_void_ring', 'ref_pos_ord_void', 'ref_pos_ring', 'REF-POS-RING', 'Gold Ring', 'K21', 5.000, 100.00, 15.00, 20.00, 523.13,
   '2026-01-15 10:00:00+00', 'PRODUCT', NULL, NULL, 1, 0, 0.00, NULL, 300.00, NULL, NULL),
  ('ref_pos_oi_void_coin', 'ref_pos_ord_void', NULL, 'REF-COIN-LIRA', 'Gold Lira', 'K22', 8.000, 100.00, 0.00, 0.00, 755.33,
   '2026-01-15 10:00:00+00', 'COIN', 'ref_coin_lira', NULL, 1, 0, 0.00, NULL, NULL, NULL, NULL),
  ('ref_pos_oi_refund', 'ref_pos_ord_refund', NULL, 'REF-COIN-LIRA', 'Gold Lira', 'K22', 8.000, 100.00, 0.00, 0.00, 1000.00,
   '2026-01-15 10:01:00+00', 'COIN', 'ref_coin_lira', NULL, 2, 0, 0.00, NULL, NULL, NULL, NULL),
  ('ref_pos_oi_partial', 'ref_pos_ord_partial', 'ref_pos_ring', 'REF-POS-RING', 'Gold Ring', 'K21', 5.000, 100.00, 15.00, 20.00, 1046.26,
   '2026-01-15 10:02:00+00', 'PRODUCT', NULL, NULL, 2, 1, 523.13, '2026-01-16 09:00:00+00', 600.00, NULL, NULL),
  ('ref_pos_oi_credit_open', 'ref_pos_ord_credit_open', NULL, 'REF-COIN-LIRA', 'Gold Lira', 'K22', 8.000, 100.00, 0.00, 0.00, 755.33,
   '2026-01-15 10:03:00+00', 'COIN', 'ref_coin_lira', NULL, 1, 0, 0.00, NULL, NULL, NULL, NULL),
  ('ref_pos_oi_credit_paid', 'ref_pos_ord_credit_paid', NULL, 'REF-COIN-LIRA', 'Gold Lira', 'K22', 8.000, 100.00, 0.00, 0.00, 755.33,
   '2026-01-15 10:04:00+00', 'COIN', 'ref_coin_lira', NULL, 1, 0, 0.00, NULL, NULL, NULL, NULL),
  ('ref_pos_oi_credit', 'ref_pos_ord_credit_refund', NULL, 'REF-COIN-LIRA', 'Gold Lira', 'K22', 8.000, 100.00, 0.00, 0.00, 755.33,
   '2026-01-15 10:05:00+00', 'COIN', 'ref_coin_lira', NULL, 1, 0, 0.00, NULL, NULL, NULL, NULL);
-- line_no is a Node column (Python's schema has none): set it where it exists, 1 for every line but the void order's coin
IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'order_items' AND column_name = 'line_no') THEN
  EXECUTE 'UPDATE order_items SET line_no = CASE WHEN id = ''ref_pos_oi_void_coin'' THEN 2 ELSE 1 END';
END IF;
INSERT INTO ar_invoices (id, invoice_no, customer_id, order_id, invoice_date, due_date, currency, subtotal, vat_amount, total, amount_paid,
  status, gl_entry_id, memo, created_at, fx_rate) VALUES
  ('ref_inv_open', 'AR-20260115-001', 'ref_cust_1', 'ref_pos_ord_credit_open', '2026-01-15', NULL, 'USD', 755.33, 83.09, 838.42, 0.00,
   'OPEN', NULL, 'Credit sale ORD-20260115-004', '2026-01-15 10:03:00+00', 1),
  ('ref_inv_paid', 'AR-20260115-002', 'ref_cust_1', 'ref_pos_ord_credit_paid', '2026-01-15', NULL, 'USD', 755.33, 83.09, 838.42, 100.00,
   'PARTIAL', NULL, 'Credit sale ORD-20260115-005', '2026-01-15 10:04:00+00', 1),
  ('ref_inv_credit', 'AR-20260115-003', 'ref_cust_1', 'ref_pos_ord_credit_refund', '2026-01-15', NULL, 'USD', 755.33, 83.09, 838.42, 0.00,
   'OPEN', NULL, 'Credit sale ORD-20260115-006', '2026-01-15 10:05:00+00', 1);
INSERT INTO ar_invoice_lines (id, invoice_id, description, quantity, unit_price, line_total) VALUES
  ('ref_invl_open', 'ref_inv_open', 'Credit sale ORD-20260115-004', 1, 755.33, 755.33),
  ('ref_invl_paid', 'ref_inv_paid', 'Credit sale ORD-20260115-005', 1, 755.33, 755.33),
  ('ref_invl_credit', 'ref_inv_credit', 'Credit sale ORD-20260115-006', 1, 755.33, 755.33);
INSERT INTO ar_receipts (id, receipt_no, customer_id, receipt_date, currency, amount, payment_system_key, unapplied_amount, gl_entry_id, memo,
  created_at, fx_rate) VALUES
  ('ref_pos_rc_paid', 'RC-20260115-001', 'ref_cust_1', '2026-01-15', 'USD', 100.00, 'CASH', 0.00, NULL, NULL, '2026-01-15 11:00:00+00', 1);
INSERT INTO ar_receipt_allocations (id, receipt_id, invoice_id, amount) VALUES
  ('ref_pos_alloc_paid', 'ref_pos_rc_paid', 'ref_inv_paid', 100.00);
INSERT INTO gl_entry_sequence (day_key, last_seq) VALUES
  ('AR20260115', 3), ('RC20260115', 1);
END $$;
