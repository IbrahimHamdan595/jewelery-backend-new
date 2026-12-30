ALTER TYPE "public"."orderstatus_enum" ADD VALUE 'PENDING' BEFORE 'COMPLETED';--> statement-breakpoint
ALTER TYPE "public"."orderstatus_enum" ADD VALUE 'CANCELLED';--> statement-breakpoint
ALTER TYPE "public"."role_enum" ADD VALUE 'SALES';--> statement-breakpoint
ALTER TABLE "orders" ALTER COLUMN "payment_method" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "customers" ADD COLUMN "phone_key" varchar;--> statement-breakpoint
ALTER TABLE "customers" ADD COLUMN "created_by" varchar;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "paid_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "paid_by" varchar;--> statement-breakpoint
ALTER TABLE "customers" ADD CONSTRAINT "fk_customers_created_by_users" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "fk_orders_paid_by_users" FOREIGN KEY ("paid_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ix_customers_phone_key" ON "customers" USING btree ("phone_key" text_ops);--> statement-breakpoint
-- Every existing order was paid at the till when it was created: paid_at/paid_by follow from created_at/cashier_id.
UPDATE "orders" SET "paid_at" = "created_at", "paid_by" = "cashier_id" WHERE "paid_at" IS NULL;--> statement-breakpoint
UPDATE "customers" SET "phone_key" = NULLIF(regexp_replace("phone", '[^0-9]', '', 'g'), '') WHERE "phone" IS NOT NULL;
