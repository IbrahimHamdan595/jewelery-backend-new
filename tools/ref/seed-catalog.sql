-- Fixed catalog rows for jewelry_ref (after reset-ref.sql) or a jewelry_test_* database only, never real data.
-- One DO block, so psql and runSqlFile run it alike; the guard and every write share the block, so a failed guard writes nothing
-- (the file overwrites settings.markup_k18). Node's contract test loads it on a throwaway test database, as seed-gold.sql.
-- Every created_at, updated_at and acquired_at is fixed, so list orders are deterministic.
-- Seeded codes use a REF- prefix, so the first API create is FN-...-0001 in both apps.
DO $$
BEGIN
  IF NOT (current_database() = 'jewelry_ref' OR current_database() LIKE 'jewelry\_test\_%') THEN
    RAISE EXCEPTION 'refusing: seed-catalog.sql is for jewelry_ref or a jewelry_test_* database, not %', current_database();
  END IF;
INSERT INTO categories (id, name_en, name_ar, slug, is_active, created_at) VALUES
  ('ref_cat_rings', 'Rings', 'خواتم', 'rings', true, '2026-01-01 00:00:01+00'),
  ('ref_cat_chains', 'Chains', 'سلاسل', 'chains', true, '2026-01-01 00:00:02+00'),
  ('ref_cat_old', 'Old Stock', '', 'old-stock', false, '2026-01-01 00:00:03+00'),
  ('ref_cat_spare', 'Spare', '', 'spare', true, '2026-01-01 00:00:04+00');
INSERT INTO products (id, code, name_en, name_ar, category, category_id, karat, weight_grams, margin_percent, making_charge,
  photos, is_active, on_hand_qty, min_stock_qty, status, stone_value_usd, stone_cost_usd, stone_carats, stone_count, stone_cert,
  created_at, updated_at) VALUES
  ('ref_prod_ring', 'REF-RING-0001', 'Diamond Ring', 'خاتم ألماس', 'Rings', 'ref_cat_rings', 'K24', 5.000, 10.00, 5.55,
   '[{"url":"https://cdn.example.test/products/ring-a.jpg","isHero":false,"order":0},{"url":"https://cdn.example.test/products/ring-b.jpg","isHero":true,"order":1}]',
   true, 2, 2, 'AVAILABLE', 300.00, 150.00, 0.500, 1, 'GIA-1', '2026-01-02 00:00:00+00', '2026-01-02 00:00:00+00'),
  ('ref_prod_chain', 'REF-CHAIN-0001', 'Gold Chain', 'سلسلة ذهب', 'Chains', 'ref_cat_chains', 'K18', 4.800, 18.00, 25.00,
   '[]', true, 5, NULL, 'AVAILABLE', NULL, NULL, NULL, NULL, NULL, '2026-01-03 00:00:00+00', '2026-01-03 00:00:00+00'),
  ('ref_prod_sold', 'REF-SOLD-0001', 'Sold Bracelet', '', 'Rings', 'ref_cat_rings', 'K21', 10.000, 15.00, 20.00,
   '[]', true, 0, NULL, 'SOLD', NULL, NULL, NULL, NULL, NULL, '2026-01-04 00:00:00+00', '2026-01-04 00:00:00+00'),
  ('ref_prod_melted', 'REF-MELT-0001', 'Melted Pendant', '', 'Chains', 'ref_cat_chains', 'K21', 3.000, 15.00, 20.00,
   '[]', true, 1, NULL, 'MELTED', NULL, NULL, NULL, NULL, NULL, '2026-01-05 00:00:00+00', '2026-01-05 00:00:00+00'),
  ('ref_prod_spare', 'REF-SPARE-0001', 'Spare Charm', '', 'Misc', NULL, 'K18', 1.200, 15.00, 10.00,
   '[]', true, 1, NULL, 'AVAILABLE', NULL, NULL, NULL, NULL, NULL, '2026-01-06 00:00:00+00', '2026-01-06 00:00:00+00');
INSERT INTO coin_types (id, code, name_en, name_ar, karat, weight_grams, markup_per_gram, margin_mode, margin_value,
  on_hand_qty, min_stock_qty, is_active, created_at, updated_at) VALUES
  ('ref_coin_lira', 'REF-COIN-LIRA', 'Gold Lira', 'ليرة ذهب', 'K22', 8.000, 1.5000, 'USD', 10.00, 3, 5, true,
   '2026-01-01 00:00:00+00', '2026-01-01 00:00:00+00');
INSERT INTO ounce_types (id, code, name_en, name_ar, karat, weight_grams, markup_per_gram, margin_mode, margin_value,
  on_hand_qty, min_stock_qty, is_active, created_at, updated_at) VALUES
  ('ref_oz_bar', 'REF-OZ-1', '1 oz Bar', 'أونصة', 'K24', 31.103, 0.0000, 'PERCENT', 2.00, 1, 1, true,
   '2026-01-01 00:00:00+00', '2026-01-01 00:00:00+00');
INSERT INTO gold_lots (id, karat, weight_grams, weight_remaining_grams, source, source_ref_type, source_ref_id, cost_basis_usd,
  acquired_at, notes, is_depleted, created_at, updated_at) VALUES
  ('ref_lot_seed', 'K21', 100.000, 80.000, 'SEED', NULL, NULL, 5000.00, '2026-01-10 00:00:00+00', 'opening', false,
   '2026-01-10 00:00:00+00', '2026-01-10 00:00:00+00'),
  ('ref_lot_melt', 'K21', 3.000, 3.000, 'MELT', 'product', 'ref_prod_melted', 0.00, '2026-01-08 00:00:00+00', NULL, false,
   '2026-01-08 00:00:00+00', '2026-01-08 00:00:00+00'),
  ('ref_lot_empty', 'K18', 10.000, 0.000, 'ADJUSTMENT', NULL, NULL, 0.00, '2026-01-09 00:00:00+00', NULL, true,
   '2026-01-09 00:00:00+00', '2026-01-09 00:00:00+00');
INSERT INTO gold_rate_overrides (id, rate_24k, set_by, set_at, is_active) VALUES
  ('ref_override_1', 100.00, 'ref_admin_0000000000000000000001', '2026-01-01 00:00:00+00', true);
UPDATE settings SET markup_k18 = 1.50 WHERE id = 'singleton';
END $$;
