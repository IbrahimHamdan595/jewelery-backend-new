-- Resets jewelry_ref to the same starting state as Node's seed. Run while the server is up.
\set ON_ERROR_STOP on
DO $$ BEGIN
  IF current_database() <> 'jewelry_ref' THEN RAISE EXCEPTION 'refusing: not jewelry_ref'; END IF;
END $$;

DO $$
DECLARE t text;
BEGIN
  SELECT string_agg(format('%I', tablename), ', ') INTO t
  FROM pg_tables WHERE schemaname = 'public' AND tablename <> 'alembic_version';
  EXECUTE 'TRUNCATE ' || t || ' RESTART IDENTITY CASCADE';
END $$;

INSERT INTO inventory_ledger_chain_head (id, latest_entry_hash, row_count) VALUES (1, 'GENESIS', 0);
INSERT INTO gl_journal_chain_head (id, latest_entry_hash, row_count) VALUES (1, 'GENESIS', 0);
INSERT INTO auth_audit_chain_head (id, latest_entry_hash, row_count) VALUES (1, 'GENESIS', 0);

INSERT INTO settings (
  id, store_name, address, phone, default_margin_pct, default_making_charge,
  markup_k18, markup_k21, markup_k24, vat_percent, lbp_exchange_rate, max_discount_percent,
  gold_refresh_minutes, nisab_grams, default_buyback_margin_mode, default_buyback_margin_value,
  buyback_rate_drift_pct_max, accounting_auto_post_enabled
) VALUES (
  'singleton', 'Fawaz El Namel', '', '', 15, 25,
  0, 0, 0, 11, 89500, 0,
  15, 85.000, 'USD_PER_GRAM', 2,
  2, false
);

INSERT INTO users (id, email, name, password_hash, role, is_active, token_version, created_at) VALUES
  ('ref_admin_0000000000000000000001', 'owner@example.com', 'Store Owner',
   '$2b$12$0Xsw9JM9ESwwG7FUbvw0zuq7tB3Ghsekbq.54yAjtIRFw20zxRSE6', 'ADMIN', true, 0, '2026-01-01 00:00:00+00'),
  ('ref_cashier_000000000000000000001', 'cashier@example.com', 'Cashier',
   '$2b$12$0Xsw9JM9ESwwG7FUbvw0zuq7tB3Ghsekbq.54yAjtIRFw20zxRSE6', 'CASHIER', true, 0, '2026-01-01 00:00:01+00'),
  ('ref_cashier_000000000000000000002', 'disabled@example.com', 'Disabled Cashier',
   '$2b$12$0Xsw9JM9ESwwG7FUbvw0zuq7tB3Ghsekbq.54yAjtIRFw20zxRSE6', 'CASHIER', false, 0, '2026-01-01 00:00:02+00');
