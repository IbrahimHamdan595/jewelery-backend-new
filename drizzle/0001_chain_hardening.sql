CREATE UNIQUE INDEX "uq_auth_audit_log_prev_hash" ON "auth_audit_log" USING btree ("prev_hash" text_ops);--> statement-breakpoint
CREATE UNIQUE INDEX "uq_gl_entries_prev_hash" ON "gl_journal_entries" USING btree ("prev_hash" text_ops);--> statement-breakpoint
CREATE UNIQUE INDEX "uq_inventory_ledger_prev_hash" ON "inventory_ledger" USING btree ("prev_hash" text_ops);--> statement-breakpoint
-- audit_block_mutation() also serves statement-level TRUNCATE triggers: NEW/OLD are NULL there, the maintenance flag still lets it through
CREATE TRIGGER trg_inventory_ledger_block_truncate BEFORE TRUNCATE ON "inventory_ledger" FOR EACH STATEMENT EXECUTE FUNCTION public.audit_block_mutation();
--> statement-breakpoint
CREATE TRIGGER trg_auth_audit_log_block_truncate BEFORE TRUNCATE ON "auth_audit_log" FOR EACH STATEMENT EXECUTE FUNCTION public.audit_block_mutation();
--> statement-breakpoint
CREATE TRIGGER trg_gl_journal_entries_block_truncate BEFORE TRUNCATE ON "gl_journal_entries" FOR EACH STATEMENT EXECUTE FUNCTION public.audit_block_mutation();
--> statement-breakpoint
CREATE TRIGGER trg_gl_journal_lines_block_truncate BEFORE TRUNCATE ON "gl_journal_lines" FOR EACH STATEMENT EXECUTE FUNCTION public.audit_block_mutation();
--> statement-breakpoint
CREATE TRIGGER trg_zakat_snapshots_block_truncate BEFORE TRUNCATE ON "zakat_snapshots" FOR EACH STATEMENT EXECUTE FUNCTION public.audit_block_mutation();
--> statement-breakpoint
CREATE TRIGGER trg_inventory_ledger_chain_head_block_truncate BEFORE TRUNCATE ON "inventory_ledger_chain_head" FOR EACH STATEMENT EXECUTE FUNCTION public.audit_block_mutation();
--> statement-breakpoint
CREATE TRIGGER trg_auth_audit_chain_head_block_truncate BEFORE TRUNCATE ON "auth_audit_chain_head" FOR EACH STATEMENT EXECUTE FUNCTION public.audit_block_mutation();
--> statement-breakpoint
CREATE TRIGGER trg_gl_journal_chain_head_block_truncate BEFORE TRUNCATE ON "gl_journal_chain_head" FOR EACH STATEMENT EXECUTE FUNCTION public.audit_block_mutation();
