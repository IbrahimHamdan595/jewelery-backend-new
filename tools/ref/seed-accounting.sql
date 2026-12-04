-- Fixed accounting rows for jewelry_ref (after reset-ref.sql) or a jewelry_test_* database only, never real data.
-- One DO block, so psql and runSqlFile run it alike; the guard and every write share the block, so a failed guard writes nothing.
-- Node's phase-06 contract test loads it on a throwaway test database with runSqlFile, as seed-catalog.sql.
-- Every created_at is fixed. The accounts use 9000xx codes, which the 67-account chart (seed-coa) never takes;
-- the accountant has reset-ref.sql's hash of the reference password.
DO $$
BEGIN
  IF NOT (current_database() = 'jewelry_ref' OR current_database() LIKE 'jewelry\_test\_%') THEN
    RAISE EXCEPTION 'refusing: seed-accounting.sql is for jewelry_ref or a jewelry_test_* database, not %', current_database();
  END IF;
INSERT INTO users (id, email, name, password_hash, role, is_active, token_version, created_at, updated_at) VALUES
  ('ref_accountant_00000000000000001', 'accountant@example.com', 'Accountant',
   '$2b$12$0Xsw9JM9ESwwG7FUbvw0zuq7tB3Ghsekbq.54yAjtIRFw20zxRSE6', 'ACCOUNTANT', true, 0, '2026-01-01 00:00:03+00', '2026-01-01 00:00:03+00');
INSERT INTO gl_accounts (id, code, name, type, denomination, normal_balance, currency, parent_id, system_key, is_active, created_at) VALUES
  ('ref_acct_till', '900001', 'Contract Till', 'ASSET', 'MONEY', 'DEBIT', 'USD', NULL, NULL, true, '2026-01-01 00:00:01+00'),
  ('ref_acct_sales', '900002', 'Contract Sales', 'INCOME', 'MONEY', 'CREDIT', 'USD', NULL, NULL, true, '2026-01-01 00:00:02+00'),
  ('ref_acct_rent', '900003', 'Contract Rent', 'EXPENSE', 'MONEY', 'DEBIT', 'USD', NULL, NULL, true, '2026-01-01 00:00:03+00'),
  ('ref_acct_gold', '900004', 'Contract Gold', 'ASSET', 'DUAL', 'DEBIT', 'USD', NULL, NULL, true, '2026-01-01 00:00:04+00'),
  ('ref_acct_gold_eq', '900005', 'Contract Gold Equity', 'EQUITY', 'DUAL', 'CREDIT', 'USD', NULL, NULL, true, '2026-01-01 00:00:05+00'),
  ('ref_acct_bar', '900006', 'Contract Bars', 'ASSET', 'METAL', 'DEBIT', NULL, NULL, NULL, true, '2026-01-01 00:00:06+00'),
  ('ref_acct_old', '900007', 'Contract Closed Account', 'ASSET', 'MONEY', 'DEBIT', 'USD', NULL, NULL, false, '2026-01-01 00:00:07+00');
INSERT INTO gl_periods (id, year, period_no, status, closed_by_user_id, closed_at, created_at) VALUES
  ('ref_period_202512', 2025, 12, 'OPEN', NULL, NULL, '2026-01-01 00:00:01+00'),
  ('ref_period_202611', 2026, 11, 'OPEN', NULL, NULL, '2026-01-01 00:00:02+00'),
  ('ref_period_202612', 2026, 12, 'OPEN', NULL, NULL, '2026-01-01 00:00:03+00');
INSERT INTO tax_codes (id, code, name, rate, is_active, created_at) VALUES
  ('ref_tax_custom', 'CUSTOM5', 'Custom 5%', 5.00, true, '2026-01-01 00:00:01+00');
END $$;
