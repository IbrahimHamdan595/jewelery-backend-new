-- Phase 13's report rows for jewelry_ref (after reset-ref.sql and seed-accounting.sql) or a jewelry_test_* database only, never real data.
-- One DO block, so psql and runSqlFile run it alike; the guard and every write share the block, so a failed guard writes nothing.
-- The twelve system accounts carry the chart's codes and names (src/core/coa.ts) under fixed ref_sys_* ids, so the recorded journal
-- entries can name them; the recorded seed-coa then adds the other 55 on both sides. Every created_at is fixed.
DO $$
BEGIN
  IF NOT (current_database() = 'jewelry_ref' OR current_database() LIKE 'jewelry\_test\_%') THEN
    RAISE EXCEPTION 'refusing: seed-reports.sql is for jewelry_ref or a jewelry_test_* database, not %', current_database();
  END IF;
INSERT INTO gl_accounts (id, code, name, type, denomination, normal_balance, currency, parent_id, system_key, is_active, created_at) VALUES
  ('ref_sys_cash', '530001', 'Cash (USD)', 'ASSET', 'MONEY', 'DEBIT', 'USD', NULL, 'CASH', true, '2026-01-01 00:01:01+00'),
  ('ref_sys_cash_lbp', '530011', 'Cash (LBP)', 'ASSET', 'MONEY', 'DEBIT', 'LBP', NULL, 'CASH_LBP', true, '2026-01-01 00:01:02+00'),
  ('ref_sys_bank', '512201', 'Bank', 'ASSET', 'MONEY', 'DEBIT', 'USD', NULL, 'BANK', true, '2026-01-01 00:01:03+00'),
  ('ref_sys_metal_inv', '370011', 'Metal Inventory', 'ASSET', 'DUAL', 'DEBIT', 'USD', NULL, 'METAL_INVENTORY', true, '2026-01-01 00:01:04+00'),
  ('ref_sys_stone_inv', '370013', 'Stone Inventory', 'ASSET', 'MONEY', 'DEBIT', 'USD', NULL, 'STONE_INVENTORY', true, '2026-01-01 00:01:05+00'),
  ('ref_sys_clearing', '370019', 'Metal Clearing', 'ASSET', 'DUAL', 'DEBIT', 'USD', NULL, 'METAL_CLEARING', true, '2026-01-01 00:01:06+00'),
  ('ref_sys_vat_out', '442701', 'VAT Payable (output)', 'LIABILITY', 'MONEY', 'CREDIT', 'USD', NULL, 'VAT_PAYABLE', true, '2026-01-01 00:01:07+00'),
  ('ref_sys_obe', '101901', 'Opening Balance Equity', 'EQUITY', 'DUAL', 'CREDIT', 'USD', NULL, 'OPENING_BALANCE_EQUITY', true, '2026-01-01 00:01:08+00'),
  ('ref_sys_sales', '701000', 'Sales Revenue', 'INCOME', 'MONEY', 'CREDIT', 'USD', NULL, 'SALES_REVENUE', true, '2026-01-01 00:01:09+00'),
  ('ref_sys_metal_cogs', '611701', 'Metal COGS', 'EXPENSE', 'DUAL', 'DEBIT', 'USD', NULL, 'METAL_COGS', true, '2026-01-01 00:01:10+00'),
  ('ref_sys_stone_cogs', '611703', 'Stone COGS', 'EXPENSE', 'MONEY', 'DEBIT', 'USD', NULL, 'STONE_COGS', true, '2026-01-01 00:01:11+00'),
  ('ref_sys_rent', '626310', 'Rent Expense', 'EXPENSE', 'MONEY', 'DEBIT', 'USD', NULL, 'RENT_EXPENSE', true, '2026-01-01 00:01:12+00');
INSERT INTO bank_accounts (id, name, gl_account_id, account_type, currency, is_active, created_at) VALUES
  ('ref_bank_cash', 'Contract Cash', 'ref_sys_cash', 'CASH', 'USD', true, '2026-01-01 00:01:01+00'),
  ('ref_bank_lbp', 'Contract Cash LBP', 'ref_sys_cash_lbp', 'CASH', 'LBP', true, '2026-01-01 00:01:02+00'),
  ('ref_bank_bank', 'Contract Bank', 'ref_sys_bank', 'BANK', 'USD', true, '2026-01-01 00:01:03+00');
INSERT INTO gl_periods (id, year, period_no, status, closed_by_user_id, closed_at, created_at) VALUES
  ('ref_period_202601', 2026, 1, 'OPEN', NULL, NULL, '2026-01-01 00:01:01+00'),
  ('ref_period_202602', 2026, 2, 'OPEN', NULL, NULL, '2026-01-01 00:01:02+00'),
  ('ref_period_202603', 2026, 3, 'OPEN', NULL, NULL, '2026-01-01 00:01:03+00');
END $$;
