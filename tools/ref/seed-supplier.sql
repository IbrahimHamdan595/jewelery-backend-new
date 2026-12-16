-- Fixed supplier rows for jewelry_ref (after reset-ref.sql and seed-catalog.sql) or a jewelry_test_* database only, never real
-- data. One DO block, so psql and runSqlFile run it alike; the guard and every write share the block, so a failed guard writes
-- nothing. Node's phase-11 contract test loads it on a throwaway test database with runSqlFile.
-- Every instant is fixed at 10:00 UTC. The creator is the reference admin. Cash supplier: owes 1000.00 for five Liras, paid
-- 300.00 at the purchase and 100.00 later, so 600.000 stands. Metal supplier: owes 30.000 g K21 for a pure-gold lot. Idle
-- supplier: no purchases, no balances. Both balances are clean in Phase 7's reconcile.
DO $$
BEGIN
  IF NOT (current_database() = 'jewelry_ref' OR current_database() LIKE 'jewelry\_test\_%') THEN
    RAISE EXCEPTION 'refusing: seed-supplier.sql is for jewelry_ref or a jewelry_test_* database, not %', current_database();
  END IF;
INSERT INTO suppliers (id, name, default_currency, is_active, created_at, updated_at) VALUES
  ('ref_sup_cash', 'Contract Cash Supplier', 'USD', true, '2026-03-01 10:00:00+00', '2026-03-01 10:00:00+00'),
  ('ref_sup_metal', 'Contract Metal Supplier', 'USD', true, '2026-03-01 10:00:01+00', '2026-03-01 10:00:01+00'),
  ('ref_sup_idle', 'Contract Idle Supplier', 'USD', true, '2026-03-01 10:00:02+00', '2026-03-01 10:00:02+00');
INSERT INTO gold_lots (id, karat, weight_grams, weight_remaining_grams, source, source_ref_type, source_ref_id, cost_basis_usd,
  acquired_at, notes, is_depleted, created_at, updated_at) VALUES
  ('ref_lot_draw', 'K21', 20.000, 20.000, 'SEED', NULL, NULL, 1700.00, '2026-02-20 10:00:00+00', NULL, false,
   '2026-02-20 10:00:00+00', '2026-02-20 10:00:00+00'),
  ('ref_lot_k18', 'K18', 5.000, 5.000, 'SEED', NULL, NULL, 400.00, '2026-02-21 10:00:00+00', NULL, false,
   '2026-02-21 10:00:00+00', '2026-02-21 10:00:00+00'),
  ('ref_lot_sup_empty', 'K21', 3.000, 0.000, 'SEED', NULL, NULL, 255.00, '2026-02-22 10:00:00+00', NULL, true,
   '2026-02-22 10:00:00+00', '2026-02-22 10:00:00+00'),
  ('ref_lot_bought', 'K21', 30.000, 30.000, 'SUPPLIER', 'supplier_purchase', 'ref_pur_metal', 2550.00, '2026-03-03 10:00:00+00',
   'From supplier purchase ref_pur_metal', false, '2026-03-03 10:00:00+00', '2026-03-03 10:00:00+00');
INSERT INTO supplier_purchases (id, supplier_id, occurred_at, payment_mode, total_cash_due, total_grams_due_by_karat,
  cash_paid_at_creation, grams_paid_at_creation_by_karat, notes, created_by_user_id, created_at) VALUES
  ('ref_pur_sup_cash', 'ref_sup_cash', '2026-03-02 10:00:00+00', 'CASH', 1000.00, '{}', 300.00, '{}', NULL,
   'ref_admin_0000000000000000000001', '2026-03-02 10:00:00+00'),
  ('ref_pur_metal', 'ref_sup_metal', '2026-03-03 10:00:00+00', 'GOLD', 0.00, '{"K21": "30.000"}', 0.00, '{}', NULL,
   'ref_admin_0000000000000000000001', '2026-03-03 10:00:00+00');
INSERT INTO supplier_purchase_items (id, purchase_id, item_kind, coin_type_id, ounce_type_id, lot_id, quantity, weight_grams, karat,
  unit_cost_usd) VALUES
  ('ref_pit_lira', 'ref_pur_sup_cash', 'COIN', 'ref_coin_lira', NULL, NULL, 5, 40.000, 'K22', 200.00),
  ('ref_pit_pure', 'ref_pur_metal', 'PURE_GOLD', NULL, NULL, 'ref_lot_bought', NULL, 30.000, 'K21', 2550.00);
INSERT INTO supplier_payments (id, supplier_id, paid_at, unit, karat, amount, paid_by_user_id, notes) VALUES
  ('ref_pay_sup_cash', 'ref_sup_cash', '2026-03-05 10:00:00+00', 'CASH', NULL, 100.000, 'ref_admin_0000000000000000000001', NULL);
INSERT INTO supplier_balances (supplier_id, unit, karat, balance, updated_at) VALUES
  ('ref_sup_cash', 'CASH', '', 600.000, '2026-03-05 10:00:00+00'),
  ('ref_sup_metal', 'GOLD', 'K21', 30.000, '2026-03-03 10:00:00+00');
END $$;
