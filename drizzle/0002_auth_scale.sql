CREATE INDEX "auth_audit_log_claimed_email_occurred_at_idx" ON "auth_audit_log" USING btree ("claimed_email","occurred_at" DESC NULLS FIRST);--> statement-breakpoint
CREATE INDEX "auth_audit_log_occurred_at_id_idx" ON "auth_audit_log" USING btree ("occurred_at" DESC NULLS FIRST,"id" DESC NULLS FIRST);
--> statement-breakpoint
-- Drizzle cannot express UNLOGGED: shared rate-limit counters, fast to write, fine to lose on a crash. Not declared in schema.ts, so the next generate does not try to recreate it as a logged table.
CREATE UNLOGGED TABLE "rate_limit_hits" (
	"key" text NOT NULL,
	"window_start" timestamp with time zone NOT NULL,
	"count" integer NOT NULL,
	CONSTRAINT "rate_limit_hits_pkey" PRIMARY KEY ("key", "window_start")
);
