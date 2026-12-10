ALTER TABLE "order_items" ADD COLUMN "line_no" integer;--> statement-breakpoint
CREATE INDEX "ix_ar_invoices_order_id" ON "ar_invoices" USING btree ("order_id" text_ops);--> statement-breakpoint
CREATE INDEX "ix_order_items_order_line" ON "order_items" USING btree ("order_id" text_ops,"line_no" int4_ops);