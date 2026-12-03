CREATE TABLE "gold_poller_state" (
	"id" smallint PRIMARY KEY DEFAULT 1 NOT NULL,
	"last_attempt_at" timestamp with time zone,
	"consecutive_failures" integer DEFAULT 0 NOT NULL,
	"alerted" boolean DEFAULT false NOT NULL,
	CONSTRAINT "gold_poller_state_id_check" CHECK ("gold_poller_state"."id" = 1)
);
