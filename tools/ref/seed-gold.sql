-- FAKE gold rates for jewelry_ref or a jewelry_test_* database only. One statement, so psql and runSqlFile (test/helpers/contract.ts) run it alike;
-- the guard and the INSERT share the block, so a failed guard cannot be followed by the INSERT.
-- Karats are 24K x 0.917 / 0.875 / 0.750, half-even (Python's quantize), except r2, a legacy row with none.
DO $$
BEGIN
  IF NOT (current_database() = 'jewelry_ref' OR current_database() LIKE 'jewelry\_test\_%') THEN
    RAISE EXCEPTION 'refusing: seed-gold.sql is for jewelry_ref or a jewelry_test_* database, not %', current_database();
  END IF;
  INSERT INTO gold_rate_history (id, rate_24k, rate_22k, rate_21k, rate_18k, per_karat_backfilled, source, fetched_at) VALUES
    ('ref_gold_r1', 84.31, 77.31, 73.77, 63.23, false, 'goldapi', now() - interval '50 minutes'),
    ('ref_gold_r2', 85.18, NULL, NULL, NULL, false, 'goldapi', now() - interval '2 hours'),
    ('ref_gold_r3', 80.10, 73.45, 70.09, 60.08, true, 'goldapi', now() - interval '3 days'),
    ('ref_gold_r4', 82.50, 75.65, 72.19, 61.88, false, 'lbma', now() - interval '10 days'),
    ('ref_gold_r5', 81.00, 74.28, 70.88, 60.75, false, 'goldapi', now() - interval '40 days'),
    ('ref_gold_a1', 70.00, 64.19, 61.25, 52.50, false, 'goldapi', '2024-12-31 22:30:00+00'),
    ('ref_gold_a2', 71.00, 65.11, 62.12, 53.25, false, 'goldapi', '2025-03-15 08:00:00+00'),
    ('ref_gold_a3', 71.50, 65.57, 62.56, 53.62, false, 'goldapi', '2025-03-15 18:00:00+00'),
    ('ref_gold_a4', 72.00, 66.02, 63.00, 54.00, false, 'goldapi', '2025-03-29 21:30:00+00'),
    ('ref_gold_a5', 72.40, 66.39, 63.35, 54.30, false, 'goldapi', '2025-03-29 22:30:00+00'),
    ('ref_gold_a6', 73.00, 66.94, 63.88, 54.75, false, 'goldapi', '2025-12-31 21:30:00+00'),
    ('ref_gold_a7', 73.50, 67.40, 64.31, 55.12, false, 'goldapi', '2025-12-31 22:30:00+00');
END $$;
