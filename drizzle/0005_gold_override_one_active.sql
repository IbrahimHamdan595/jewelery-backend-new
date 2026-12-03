DROP INDEX "ix_gold_override_active";--> statement-breakpoint
-- hand-added: Python could leave two active overrides; keep the newest so the unique index can build
UPDATE gold_rate_overrides SET is_active = false, cleared_at = now()
WHERE is_active AND id <> (
  SELECT id FROM gold_rate_overrides WHERE is_active ORDER BY set_at DESC, id DESC LIMIT 1
);--> statement-breakpoint
CREATE UNIQUE INDEX "uq_gold_rate_overrides_one_active" ON "gold_rate_overrides" USING btree ("is_active") WHERE "gold_rate_overrides"."is_active";
