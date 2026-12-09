-- Fixed stock and supplier rows for jewelry_ref (after reset-ref.sql and seed-catalog.sql) or a jewelry_test_* database only,
-- never real data. One DO block, so psql and runSqlFile run it alike; the guard and every write share the block, so a failed
-- guard writes nothing. Node's phase-07 contract test loads it on a throwaway test database with runSqlFile.
-- Every timestamp is fixed. With seed-catalog.sql the unit reconcile shows LIRA +3 and OZ-1 +1 in both apps, plus Python's
-- false drifts HALF -2 (a partly refunded order is skipped) and OZ-HALF +2 (a refunded order counts whole) (I5).
-- The supplier reconcile shows GOLD K21 +5.000 (stored 25, due 30 - 10 paid) and the orphan's CASH 12.500; CASH 500 is clean.
DO $$
BEGIN
  IF NOT (current_database() = 'jewelry_ref' OR current_database() LIKE 'jewelry\_test\_%') THEN
    RAISE EXCEPTION 'refusing: seed-stock.sql is for jewelry_ref or a jewelry_test_* database, not %', current_database();
  END IF;
INSERT INTO coin_types (id, code, name_en, name_ar, karat, weight_grams, markup_per_gram, margin_mode, margin_value,
  on_hand_qty, min_stock_qty, is_active, created_at, updated_at) VALUES
  ('ref_coin_half', 'REF-COIN-HALF', 'Half Lira', '', 'K21', 4.000, 0.0000, 'USD', 5.00, 8, NULL, true,
   '2026-01-11 00:00:00+00', '2026-01-11 00:00:00+00');
INSERT INTO ounce_types (id, code, name_en, name_ar, karat, weight_grams, markup_per_gram, margin_mode, margin_value,
  on_hand_qty, min_stock_qty, is_active, created_at, updated_at) VALUES
  ('ref_oz_half', 'REF-OZ-HALF', 'Half oz Bar', '', 'K24', 15.552, 0.0000, 'PERCENT', 2.00, 5, NULL, true,
   '2026-01-11 00:00:00+00', '2026-01-11 00:00:00+00');
INSERT INTO suppliers (id, name, default_currency, is_active, created_at, updated_at) VALUES
  ('ref_sup_gold', 'Contract Gold Supplier', 'USD', true, '2026-01-12 00:00:00+00', '2026-01-12 00:00:00+00'),
  ('ref_sup_orphan', 'Contract Orphan Supplier', 'USD', true, '2026-01-12 00:00:01+00', '2026-01-12 00:00:01+00');
INSERT INTO supplier_purchases (id, supplier_id, occurred_at, payment_mode, total_cash_due, total_grams_due_by_karat,
  cash_paid_at_creation, grams_paid_at_creation_by_karat, notes, created_by_user_id, created_at) VALUES
  ('ref_pur_cash', 'ref_sup_gold', '2026-01-13 00:00:00+00', 'CASH', 1000.00, '{}', 400.00, '{}', NULL,
   'ref_admin_0000000000000000000001', '2026-01-13 00:00:00+00'),
  ('ref_pur_gold', 'ref_sup_gold', '2026-01-13 00:00:01+00', 'GOLD', 0.00, '{"K21": "30.000"}', 0.00, '{"K21": "10.000"}', NULL,
   'ref_admin_0000000000000000000001', '2026-01-13 00:00:01+00');
INSERT INTO supplier_purchase_items (id, purchase_id, item_kind, coin_type_id, ounce_type_id, quantity, unit_cost_usd) VALUES
  ('ref_pit_coin_half', 'ref_pur_cash', 'COIN', 'ref_coin_half', NULL, 10, 60.00),
  ('ref_pit_oz_half', 'ref_pur_cash', 'OUNCE', NULL, 'ref_oz_half', 5, 80.00);
INSERT INTO supplier_payments (id, supplier_id, paid_at, unit, karat, amount, paid_by_user_id, notes) VALUES
  ('ref_pay_cash', 'ref_sup_gold', '2026-01-14 00:00:00+00', 'CASH', NULL, 100.000, 'ref_admin_0000000000000000000001', NULL);
INSERT INTO supplier_balances (supplier_id, unit, karat, balance, updated_at) VALUES
  ('ref_sup_gold', 'CASH', '', 500.000, '2026-01-14 00:00:00+00'),
  ('ref_sup_gold', 'GOLD', 'K21', 25.000, '2026-01-14 00:00:00+00'),
  ('ref_sup_orphan', 'CASH', '', 12.500, '2026-01-14 00:00:00+00');
INSERT INTO orders (id, order_number, status, payment_method, cashier_id, subtotal, vat_percent, vat_amount, total_usd, total_lbp,
  lbp_exchange_rate, voided_at, voided_by, void_reason, created_at) VALUES
  ('ref_ord_partial', 'REF-ORD-0001', 'PARTIALLY_REFUNDED', 'CASH', 'ref_cashier_000000000000000000001', 300.00, 0.00, 0.00, 300.00,
   26850000.00, 89500.00, NULL, NULL, NULL, '2026-01-15 00:00:00+00'),
  ('ref_ord_refunded', 'REF-ORD-0002', 'REFUNDED', 'CASH', 'ref_cashier_000000000000000000001', 400.00, 0.00, 0.00, 400.00,
   35800000.00, 89500.00, NULL, NULL, NULL, '2026-01-15 00:00:01+00'),
  ('ref_ord_voided', 'REF-ORD-0003', 'VOIDED', 'CASH', 'ref_cashier_000000000000000000001', 400.00, 0.00, 0.00, 400.00,
   35800000.00, 89500.00, '2026-01-15 01:00:00+00', 'ref_admin_0000000000000000000001', 'Contract void', '2026-01-15 00:00:02+00');
INSERT INTO order_items (id, order_id, product_code, product_name, karat, weight_grams, gold_rate_at_sale, margin_percent,
  making_charge, final_price, created_at, item_kind, coin_type_id, ounce_type_id, quantity, refunded_qty, refunded_amount, refunded_at) VALUES
  ('ref_oi_partial', 'ref_ord_partial', 'REF-COIN-HALF', 'Half Lira', 'K21', 4.000, 100.00, 0.00, 0.00, 300.00,
   '2026-01-15 00:00:00+00', 'COIN', 'ref_coin_half', NULL, 3, 1, 100.00, '2026-01-16 00:00:00+00'),
  ('ref_oi_refunded', 'ref_ord_refunded', 'REF-OZ-HALF', 'Half oz Bar', 'K24', 15.552, 100.00, 0.00, 0.00, 400.00,
   '2026-01-15 00:00:01+00', 'OUNCE', NULL, 'ref_oz_half', 2, 2, 400.00, '2026-01-16 00:00:01+00'),
  ('ref_oi_voided', 'ref_ord_voided', 'REF-COIN-HALF', 'Half Lira', 'K21', 4.000, 100.00, 0.00, 0.00, 400.00,
   '2026-01-15 00:00:02+00', 'COIN', 'ref_coin_half', NULL, 4, 0, 0.00, NULL);
END $$;
