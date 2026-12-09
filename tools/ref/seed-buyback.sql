-- Fixed buyback rows for jewelry_ref (after reset-ref.sql and seed-catalog.sql) or a jewelry_test_* database only, never real
-- data. One DO block, so psql and runSqlFile run it alike; the guard and every write share the block, so a failed guard writes
-- nothing. Node's phase-08 contract test loads it on a throwaway test database with runSqlFile.
-- Every occurred_at, created_at and acquired_at is fixed (10:00 UTC, 12:00 in Beirut), so lists and the day filter are
-- deterministic. The cashier on every buyback is the reference cashier. The receipts are recorded for these rows only, because a
-- receipt's reference is the buyback's id, which the replay cannot mask.
DO $$
BEGIN
  IF NOT (current_database() = 'jewelry_ref' OR current_database() LIKE 'jewelry\_test\_%') THEN
    RAISE EXCEPTION 'refusing: seed-buyback.sql is for jewelry_ref or a jewelry_test_* database, not %', current_database();
  END IF;
INSERT INTO products (id, code, name_en, name_ar, category, category_id, karat, weight_grams, margin_percent, making_charge,
  photos, is_active, is_used, cost_basis_usd, on_hand_qty, min_stock_qty, status, created_at, updated_at) VALUES
  ('ref_prod_bangle', 'REF-BANGLE-0001', 'Gold Bangle', '', 'Rings', 'ref_cat_rings', 'K21', 7.500, 15.00, 20.00,
   '[]', true, false, 600.00, 4, NULL, 'AVAILABLE', '2026-01-07 00:00:00+00', '2026-01-07 00:00:00+00');
INSERT INTO gold_lots (id, karat, weight_grams, weight_remaining_grams, source, source_ref_type, source_ref_id, cost_basis_usd,
  acquired_at, notes, is_depleted, created_at, updated_at) VALUES
  ('ref_lot_bb_pure', 'K21', 10.000, 10.000, 'BUYBACK', 'walkin_buyback', 'ref_bb_pure', 855.00, '2026-02-01 10:00:00+00',
   'From walk-in buyback ref_bb_pure', false, '2026-02-01 10:00:00+00', '2026-02-01 10:00:00+00');
INSERT INTO walkin_buybacks (id, occurred_at, seller_name, seller_phone, cashier_id, kind, result_lot_id, coin_type_id,
  ounce_type_id, product_id, quantity, weight_grams, karat, buy_price_usd, gold_rate_at_buy, buyback_margin_mode,
  buyback_margin_value, price_mode, notes, created_at) VALUES
  ('ref_bb_pure', '2026-02-01 10:00:00+00', 'Seed Seller 1', '+961 70 100001', 'ref_cashier_000000000000000000001', 'PURE_GOLD',
   'ref_lot_bb_pure', NULL, NULL, NULL, NULL, 10.000, 'K21', 855.00, 100.00, 'USD_PER_GRAM', 2.0000, 'FORMULA', NULL,
   '2026-02-01 10:00:00+00'),
  ('ref_bb_coin_manual', '2026-02-02 10:00:00+00', 'Seed Seller 2', '+961 70 100002', 'ref_cashier_000000000000000000001', 'COIN',
   NULL, 'ref_coin_lira', NULL, NULL, 3, 24.000, 'K22', 100.00, 100.00, NULL, NULL, 'MANUAL', NULL, '2026-02-02 10:00:00+00'),
  ('ref_bb_used_1', '2026-02-03 10:00:00+00', 'Seed Seller 3', '+961 70 100003', 'ref_cashier_000000000000000000001', 'USED_PRODUCT',
   NULL, NULL, NULL, NULL, NULL, 10.000, 'K21', 800.00, 100.00, NULL, NULL, 'MANUAL', NULL, '2026-02-03 10:00:00+00'),
  ('ref_bb_used_2', '2026-02-04 10:00:00+00', 'Seed Seller 4', '+961 70 100004', 'ref_cashier_000000000000000000001', 'USED_PRODUCT',
   NULL, NULL, NULL, NULL, NULL, 6.000, 'K18', 300.00, 100.00, NULL, NULL, 'MANUAL', NULL, '2026-02-04 10:00:00+00'),
  ('ref_bb_used_3', '2026-02-05 10:00:00+00', 'Seed Seller 5', '+961 70 100005', 'ref_cashier_000000000000000000001', 'USED_PRODUCT',
   NULL, NULL, NULL, NULL, NULL, 4.000, 'K22', 250.00, 100.00, NULL, NULL, 'MANUAL', NULL, '2026-02-05 10:00:00+00');
END $$;
