import { pgTable, index, varchar, numeric, timestamp, boolean, unique, integer, foreignKey, json, serial, uniqueIndex, date, primaryKey, pgEnum, check, smallint, pgSequence } from "drizzle-orm/pg-core"
import { sql } from "drizzle-orm"

export const adjustmentreasonEnum = pgEnum("adjustmentreason_enum", ['LOSS', 'THEFT', 'GIFT', 'SAMPLE', 'CORRECTION'])
export const adjustmenttargetEnum = pgEnum("adjustmenttarget_enum", ['LOT', 'PRODUCT', 'COIN_STOCK', 'OUNCE_STOCK'])
export const arInvoiceStatusEnum = pgEnum("ar_invoice_status_enum", ['OPEN', 'PARTIAL', 'PAID', 'VOID'])
export const bankAccountTypeEnum = pgEnum("bank_account_type_enum", ['CASH', 'BANK', 'PETTY_CASH'])
export const bankStmtLineStatusEnum = pgEnum("bank_stmt_line_status_enum", ['UNMATCHED', 'MATCHED'])
export const buybackkindEnum = pgEnum("buybackkind_enum", ['PURE_GOLD', 'COIN', 'OUNCE', 'USED_PRODUCT'])
export const buybackmarginmodeEnum = pgEnum("buybackmarginmode_enum", ['USD_PER_GRAM', 'PERCENT'])
export const buybackpricemodeEnum = pgEnum("buybackpricemode_enum", ['FORMULA', 'MANUAL'])
export const debtunitEnum = pgEnum("debtunit_enum", ['CASH', 'GOLD'])
export const glAccountTypeEnum = pgEnum("gl_account_type_enum", ['ASSET', 'LIABILITY', 'EQUITY', 'INCOME', 'EXPENSE'])
export const glDenominationEnum = pgEnum("gl_denomination_enum", ['MONEY', 'METAL', 'DUAL'])
export const glNormalBalanceEnum = pgEnum("gl_normal_balance_enum", ['DEBIT', 'CREDIT'])
export const glPeriodStatusEnum = pgEnum("gl_period_status_enum", ['OPEN', 'CLOSED'])
export const karatEnum = pgEnum("karat_enum", ['K18', 'K21', 'K22', 'K24'])
export const lotsourceEnum = pgEnum("lotsource_enum", ['BUYBACK', 'MELT', 'SUPPLIER', 'SEED', 'ADJUSTMENT'])
export const marginmodeEnum = pgEnum("marginmode_enum", ['USD', 'PERCENT'])
export const orderitemkindEnum = pgEnum("orderitemkind_enum", ['PRODUCT', 'COIN', 'OUNCE'])
export const orderstatusEnum = pgEnum("orderstatus_enum", ['PENDING', 'COMPLETED', 'REFUNDED', 'PARTIALLY_REFUNDED', 'VOIDED', 'CANCELLED'])
export const paymentmethodEnum = pgEnum("paymentmethod_enum", ['CASH', 'CARD', 'MIXED', 'CREDIT'])
export const productstatusEnum = pgEnum("productstatus_enum", ['AVAILABLE', 'SOLD', 'MELTED', 'RESERVED', 'INACTIVE'])
export const reconciliationStatusEnum = pgEnum("reconciliation_status_enum", ['OPEN', 'COMPLETED'])
export const roleEnum = pgEnum("role_enum", ['ADMIN', 'CASHIER', 'ACCOUNTANT', 'MANAGER', 'SALES'])
export const stocktakelineresolutionEnum = pgEnum("stocktakelineresolution_enum", ['PENDING', 'APPROVED', 'REJECTED', 'NO_VARIANCE'])
export const stocktakereftypeEnum = pgEnum("stocktakereftype_enum", ['COIN_STOCK', 'OUNCE_STOCK', 'PRODUCT'])
export const stocktakestatusEnum = pgEnum("stocktakestatus_enum", ['DRAFT', 'SUBMITTED', 'CLOSED'])
export const supplieritemkindEnum = pgEnum("supplieritemkind_enum", ['PRODUCT', 'COIN', 'OUNCE', 'PURE_GOLD'])
export const supplierpurchasemodeEnum = pgEnum("supplierpurchasemode_enum", ['CASH', 'GOLD', 'MIXED'])
export const vendorBillStatusEnum = pgEnum("vendor_bill_status_enum", ['OPEN', 'PARTIAL', 'PAID', 'VOID'])


export const goldRateOverrides = pgTable("gold_rate_overrides", {
	id: varchar().primaryKey().notNull(),
	rate24K: numeric("rate_24k", { precision: 10, scale:  2 }).notNull(),
	setBy: varchar("set_by").notNull(),
	setAt: timestamp("set_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	clearedAt: timestamp("cleared_at", { withTimezone: true, mode: 'string' }),
	isActive: boolean("is_active").notNull(),
}, (table) => [
	uniqueIndex("uq_gold_rate_overrides_one_active").using("btree", table.isActive).where(sql`${table.isActive}`),
]);

export const goldRateHistory = pgTable("gold_rate_history", {
	id: varchar().primaryKey().notNull(),
	rate24K: numeric("rate_24k", { precision: 10, scale:  2 }).notNull(),
	source: varchar().notNull(),
	fetchedAt: timestamp("fetched_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	rate22K: numeric("rate_22k", { precision: 10, scale:  2 }),
	rate21K: numeric("rate_21k", { precision: 10, scale:  2 }),
	rate18K: numeric("rate_18k", { precision: 10, scale:  2 }),
	perKaratBackfilled: boolean("per_karat_backfilled").default(false).notNull(),
}, (table) => [
	index("ix_gold_history_fetched_at").using("btree", table.fetchedAt.asc().nullsLast().op("timestamptz_ops")),
]);

export const categories = pgTable("categories", {
	id: varchar().primaryKey().notNull(),
	nameEn: varchar("name_en").notNull(),
	nameAr: varchar("name_ar").default("").notNull(),
	slug: varchar().notNull(),
	isActive: boolean("is_active").default(true).notNull(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow(),
}, (table) => [
	unique("categories_name_en_key").on(table.nameEn),
	unique("categories_slug_key").on(table.slug),
]);

export const goldLots = pgTable("gold_lots", {
	id: varchar().primaryKey().notNull(),
	karat: karatEnum().notNull(),
	weightGrams: numeric("weight_grams", { precision: 10, scale:  3 }).notNull(),
	weightRemainingGrams: numeric("weight_remaining_grams", { precision: 10, scale:  3 }).notNull(),
	source: lotsourceEnum().notNull(),
	sourceRefType: varchar("source_ref_type"),
	sourceRefId: varchar("source_ref_id"),
	costBasisUsd: numeric("cost_basis_usd", { precision: 12, scale:  2 }).default('0').notNull(),
	acquiredAt: timestamp("acquired_at", { withTimezone: true, mode: 'string' }).defaultNow(),
	notes: varchar(),
	label: varchar(),
	isDepleted: boolean("is_depleted").default(false).notNull(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow(),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: 'string' }).defaultNow(),
}, (table) => [
	index("ix_gold_lots_is_depleted").using("btree", table.isDepleted.asc().nullsLast().op("bool_ops")),
	index("ix_gold_lots_karat").using("btree", table.karat.asc().nullsLast().op("enum_ops")),
]);

export const coinTypes = pgTable("coin_types", {
	id: varchar().primaryKey().notNull(),
	code: varchar().notNull(),
	nameEn: varchar("name_en").notNull(),
	nameAr: varchar("name_ar").default("").notNull(),
	karat: karatEnum().notNull(),
	weightGrams: numeric("weight_grams", { precision: 10, scale:  3 }).notNull(),
	markupPerGram: numeric("markup_per_gram", { precision: 10, scale:  4 }).default('0').notNull(),
	marginMode: marginmodeEnum("margin_mode").notNull(),
	marginValue: numeric("margin_value", { precision: 12, scale:  2 }).default('0').notNull(),
	onHandQty: integer("on_hand_qty").default(0).notNull(),
	minStockQty: integer("min_stock_qty"),
	photoUrl: varchar("photo_url"),
	isActive: boolean("is_active").default(true).notNull(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow(),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: 'string' }).defaultNow(),
}, (table) => [
	index("ix_coin_types_code").using("btree", table.code.asc().nullsLast().op("text_ops")),
	index("ix_coin_types_is_active").using("btree", table.isActive.asc().nullsLast().op("bool_ops")),
	unique("coin_types_code_key").on(table.code),
]);

export const goldLotConsumptions = pgTable("gold_lot_consumptions", {
	id: varchar().primaryKey().notNull(),
	lotId: varchar("lot_id").notNull(),
	grams: numeric({ precision: 10, scale:  3 }).notNull(),
	costBasisConsumedUsd: numeric("cost_basis_consumed_usd", { precision: 12, scale:  2 }).default('0').notNull(),
	refType: varchar("ref_type").notNull(),
	refId: varchar("ref_id").notNull(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow(),
	createdByUserId: varchar("created_by_user_id").notNull(),
}, (table) => [
	index("ix_lot_consumptions_lot").using("btree", table.lotId.asc().nullsLast().op("text_ops")),
	index("ix_lot_consumptions_ref").using("btree", table.refType.asc().nullsLast().op("text_ops"), table.refId.asc().nullsLast().op("text_ops")),
	foreignKey({
			columns: [table.lotId],
			foreignColumns: [goldLots.id],
			name: "gold_lot_consumptions_lot_id_fkey"
		}),
	foreignKey({
			columns: [table.createdByUserId],
			foreignColumns: [users.id],
			name: "gold_lot_consumptions_created_by_user_id_fkey"
		}),
]);

export const walkinBuybacks = pgTable("walkin_buybacks", {
	id: varchar().primaryKey().notNull(),
	occurredAt: timestamp("occurred_at", { withTimezone: true, mode: 'string' }).defaultNow(),
	sellerName: varchar("seller_name").notNull(),
	sellerPhone: varchar("seller_phone").notNull(),
	cashierId: varchar("cashier_id").notNull(),
	kind: buybackkindEnum().notNull(),
	resultLotId: varchar("result_lot_id"),
	coinTypeId: varchar("coin_type_id"),
	ounceTypeId: varchar("ounce_type_id"),
	productId: varchar("product_id"),
	quantity: integer(),
	weightGrams: numeric("weight_grams", { precision: 10, scale:  3 }),
	karat: karatEnum(),
	buyPriceUsd: numeric("buy_price_usd", { precision: 12, scale:  2 }).notNull(),
	goldRateAtBuy: numeric("gold_rate_at_buy", { precision: 10, scale:  2 }).notNull(),
	buybackMarginMode: buybackmarginmodeEnum("buyback_margin_mode"),
	buybackMarginValue: numeric("buyback_margin_value", { precision: 12, scale:  4 }),
	priceMode: buybackpricemodeEnum("price_mode").notNull(),
	notes: varchar(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow(),
}, (table) => [
	index("ix_walkin_buybacks_cashier").using("btree", table.cashierId.asc().nullsLast().op("text_ops")),
	index("ix_walkin_buybacks_kind").using("btree", table.kind.asc().nullsLast().op("enum_ops")),
	index("ix_walkin_buybacks_occurred_at").using("btree", table.occurredAt.asc().nullsLast().op("timestamptz_ops")),
	foreignKey({
			columns: [table.cashierId],
			foreignColumns: [users.id],
			name: "walkin_buybacks_cashier_id_fkey"
		}),
	foreignKey({
			columns: [table.resultLotId],
			foreignColumns: [goldLots.id],
			name: "walkin_buybacks_result_lot_id_fkey"
		}),
	foreignKey({
			columns: [table.coinTypeId],
			foreignColumns: [coinTypes.id],
			name: "walkin_buybacks_coin_type_id_fkey"
		}),
	foreignKey({
			columns: [table.ounceTypeId],
			foreignColumns: [ounceTypes.id],
			name: "walkin_buybacks_ounce_type_id_fkey"
		}),
	foreignKey({
			columns: [table.productId],
			foreignColumns: [products.id],
			name: "walkin_buybacks_product_id_fkey"
		}),
]);

export const suppliers = pgTable("suppliers", {
	id: varchar().primaryKey().notNull(),
	name: varchar().notNull(),
	contactName: varchar("contact_name"),
	phone: varchar(),
	email: varchar(),
	address: varchar(),
	defaultCurrency: varchar("default_currency").default('USD').notNull(),
	paymentTerms: varchar("payment_terms"),
	notes: varchar(),
	isActive: boolean("is_active").default(true).notNull(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow(),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: 'string' }).defaultNow(),
}, (table) => [
	index("ix_suppliers_is_active").using("btree", table.isActive.asc().nullsLast().op("bool_ops")),
]);

export const supplierPurchases = pgTable("supplier_purchases", {
	id: varchar().primaryKey().notNull(),
	supplierId: varchar("supplier_id").notNull(),
	occurredAt: timestamp("occurred_at", { withTimezone: true, mode: 'string' }).defaultNow(),
	paymentMode: supplierpurchasemodeEnum("payment_mode").notNull(),
	tradeMarkupPerGram: numeric("trade_markup_per_gram", { precision: 10, scale:  4 }),
	totalCashDue: numeric("total_cash_due", { precision: 12, scale:  2 }).default('0').notNull(),
	totalGramsDueByKarat: json("total_grams_due_by_karat").default({}).notNull(),
	cashPaidAtCreation: numeric("cash_paid_at_creation", { precision: 12, scale:  2 }).default('0').notNull(),
	gramsPaidAtCreationByKarat: json("grams_paid_at_creation_by_karat").default({}).notNull(),
	notes: varchar(),
	createdByUserId: varchar("created_by_user_id").notNull(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow(),
}, (table) => [
	index("ix_supplier_purchases_occurred_at").using("btree", table.occurredAt.asc().nullsLast().op("timestamptz_ops")),
	index("ix_supplier_purchases_supplier").using("btree", table.supplierId.asc().nullsLast().op("text_ops")),
	foreignKey({
			columns: [table.supplierId],
			foreignColumns: [suppliers.id],
			name: "supplier_purchases_supplier_id_fkey"
		}),
	foreignKey({
			columns: [table.createdByUserId],
			foreignColumns: [users.id],
			name: "supplier_purchases_created_by_user_id_fkey"
		}),
]);

export const supplierPayments = pgTable("supplier_payments", {
	id: varchar().primaryKey().notNull(),
	supplierId: varchar("supplier_id").notNull(),
	paidAt: timestamp("paid_at", { withTimezone: true, mode: 'string' }).defaultNow(),
	unit: debtunitEnum().notNull(),
	karat: karatEnum(),
	amount: numeric({ precision: 12, scale:  3 }).notNull(),
	sourceLotIds: json("source_lot_ids"),
	paidByUserId: varchar("paid_by_user_id").notNull(),
	notes: varchar(),
}, (table) => [
	index("ix_supplier_payments_paid_at").using("btree", table.paidAt.asc().nullsLast().op("timestamptz_ops")),
	index("ix_supplier_payments_supplier").using("btree", table.supplierId.asc().nullsLast().op("text_ops")),
	foreignKey({
			columns: [table.supplierId],
			foreignColumns: [suppliers.id],
			name: "supplier_payments_supplier_id_fkey"
		}),
	foreignKey({
			columns: [table.paidByUserId],
			foreignColumns: [users.id],
			name: "supplier_payments_paid_by_user_id_fkey"
		}),
]);

export const settings = pgTable("settings", {
	id: varchar().primaryKey().notNull(),
	storeName: varchar("store_name").notNull(),
	storeNameAr: varchar("store_name_ar"),
	logoUrl: varchar("logo_url"),
	address: varchar().notNull(),
	phone: varchar().notNull(),
	vatNumber: varchar("vat_number"),
	defaultMarginPct: numeric("default_margin_pct", { precision: 5, scale:  2 }).notNull(),
	defaultMakingCharge: numeric("default_making_charge", { precision: 10, scale:  2 }).notNull(),
	vatPercent: numeric("vat_percent", { precision: 5, scale:  2 }).notNull(),
	lbpExchangeRate: numeric("lbp_exchange_rate", { precision: 18, scale:  2 }).notNull(),
	receiptFooter: varchar("receipt_footer"),
	goldRefreshMinutes: integer("gold_refresh_minutes").notNull(),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	markupK18: numeric("markup_k18", { precision: 10, scale:  2 }).default('0').notNull(),
	markupK21: numeric("markup_k21", { precision: 10, scale:  2 }).default('0').notNull(),
	markupK24: numeric("markup_k24", { precision: 10, scale:  2 }).default('0').notNull(),
	defaultBuybackMarginMode: buybackmarginmodeEnum("default_buyback_margin_mode").default('USD_PER_GRAM').notNull(),
	defaultBuybackMarginValue: numeric("default_buyback_margin_value", { precision: 12, scale:  4 }).default('2').notNull(),
	buybackRateDriftPctMax: numeric("buyback_rate_drift_pct_max", { precision: 5, scale:  2 }).default('2').notNull(),
	nisabGrams: numeric("nisab_grams", { precision: 10, scale:  3 }).default('85.000').notNull(),
	maxDiscountPercent: numeric("max_discount_percent", { precision: 5, scale:  2 }).default('0').notNull(),
	accountingAutoPostEnabled: boolean("accounting_auto_post_enabled").default(false).notNull(),
});

export const authAuditLog = pgTable("auth_audit_log", {
	id: varchar().primaryKey().notNull(),
	eventType: varchar("event_type").notNull(),
	occurredAt: timestamp("occurred_at", { withTimezone: true, mode: 'string' }).notNull(),
	userId: varchar("user_id"),
	claimedEmail: varchar("claimed_email"),
	clientIp: varchar("client_ip"),
	userAgent: varchar("user_agent"),
	detail: varchar(),
	retentionUntilAt: timestamp("retention_until_at", { withTimezone: true, mode: 'string' }).notNull(),
	prevHash: varchar("prev_hash").notNull(),
	entryHash: varchar("entry_hash").notNull(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
}, (table) => [
	index("ix_auth_audit_log_event_type").using("btree", table.eventType.asc().nullsLast().op("text_ops")),
	index("ix_auth_audit_log_occurred_at").using("btree", table.occurredAt.asc().nullsLast().op("timestamptz_ops")),
	index("ix_auth_audit_log_retention_until_at").using("btree", table.retentionUntilAt.asc().nullsLast().op("timestamptz_ops")),
	index("ix_auth_audit_log_user_id").using("btree", table.userId.asc().nullsLast().op("text_ops")),
	// lockout query (claimed_email = $1 AND occurred_at > $2 ORDER BY occurred_at DESC) and the newest-first list
	index("auth_audit_log_claimed_email_occurred_at_idx").using("btree", table.claimedEmail.asc().nullsLast(), table.occurredAt.desc().nullsFirst()),
	index("auth_audit_log_occurred_at_id_idx").using("btree", table.occurredAt.desc().nullsFirst(), table.id.desc().nullsFirst()),
	unique("uq_auth_audit_log_entry_hash").on(table.entryHash),
	uniqueIndex("uq_auth_audit_log_prev_hash").using("btree", table.prevHash.asc().nullsLast().op("text_ops")),
]);

export const authAuditChainHead = pgTable("auth_audit_chain_head", {
	id: serial().primaryKey().notNull(),
	latestEntryHash: varchar("latest_entry_hash").notNull(),
	rowCount: integer("row_count").notNull(),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
});

export const stockTakes = pgTable("stock_takes", {
	id: varchar().primaryKey().notNull(),
	startedAt: timestamp("started_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	startedByUserId: varchar("started_by_user_id").notNull(),
	submittedAt: timestamp("submitted_at", { withTimezone: true, mode: 'string' }),
	closedAt: timestamp("closed_at", { withTimezone: true, mode: 'string' }),
	status: stocktakestatusEnum().default('DRAFT').notNull(),
	notes: varchar(),
}, (table) => [
	index("ix_stock_takes_started_at").using("btree", table.startedAt.asc().nullsLast().op("timestamptz_ops")),
	index("ix_stock_takes_status").using("btree", table.status.asc().nullsLast().op("enum_ops")),
	foreignKey({
			columns: [table.startedByUserId],
			foreignColumns: [users.id],
			name: "stock_takes_started_by_user_id_fkey"
		}),
]);

export const glJournalEntries = pgTable("gl_journal_entries", {
	id: varchar().primaryKey().notNull(),
	entryNo: varchar("entry_no").notNull(),
	entryDate: date("entry_date").notNull(),
	periodId: varchar("period_id").notNull(),
	memo: varchar().notNull(),
	sourceType: varchar("source_type").notNull(),
	sourceId: varchar("source_id"),
	reversesEntryId: varchar("reverses_entry_id"),
	actorUserId: varchar("actor_user_id").notNull(),
	occurredAt: timestamp("occurred_at", { withTimezone: true, mode: 'string' }).notNull(),
	prevHash: varchar("prev_hash").notNull(),
	entryHash: varchar("entry_hash").notNull(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
}, (table) => [
	index("ix_gl_entries_entry_date").using("btree", table.entryDate.asc().nullsLast().op("date_ops")),
	index("ix_gl_entries_period").using("btree", table.periodId.asc().nullsLast().op("text_ops")),
	index("ix_gl_entries_occurred_at").using("btree", table.occurredAt.asc().nullsLast().op("timestamptz_ops"), table.id.asc().nullsLast().op("text_ops")),
	index("ix_gl_entries_source").using("btree", table.sourceType.asc().nullsLast().op("text_ops"), table.sourceId.asc().nullsLast().op("text_ops")),
	uniqueIndex("uq_gl_entries_live_source").using("btree", table.sourceType.asc().nullsLast().op("text_ops"), table.sourceId.asc().nullsLast().op("text_ops")).where(sql`((reverses_entry_id IS NULL) AND ((source_type)::text = ANY ((ARRAY['ORDER'::character varying, 'ORDER_REFUND'::character varying, 'SUPPLIER_PURCHASE'::character varying, 'SUPPLIER_PAYMENT'::character varying, 'BUYBACK'::character varying, 'MELT'::character varying, 'ADJUSTMENT'::character varying])::text[])))`),
	uniqueIndex("uq_gl_entries_reverses_entry_id").using("btree", table.reversesEntryId.asc().nullsLast().op("text_ops")).where(sql`(reverses_entry_id IS NOT NULL)`),
	uniqueIndex("uq_gl_entries_prev_hash").using("btree", table.prevHash.asc().nullsLast().op("text_ops")),
	foreignKey({
			columns: [table.actorUserId],
			foreignColumns: [users.id],
			name: "gl_journal_entries_actor_user_id_fkey"
		}),
	foreignKey({
			columns: [table.periodId],
			foreignColumns: [glPeriods.id],
			name: "gl_journal_entries_period_id_fkey"
		}),
	foreignKey({
			columns: [table.reversesEntryId],
			foreignColumns: [table.id],
			name: "gl_journal_entries_reverses_entry_id_fkey"
		}),
	unique("gl_journal_entries_entry_no_key").on(table.entryNo),
	unique("gl_journal_entries_entry_hash_key").on(table.entryHash),
]);

export const glJournalLines = pgTable("gl_journal_lines", {
	id: varchar().primaryKey().notNull(),
	entryId: varchar("entry_id").notNull(),
	lineNo: integer("line_no").notNull(),
	accountId: varchar("account_id").notNull(),
	moneyDebit: numeric("money_debit", { precision: 18, scale:  2 }).notNull(),
	moneyCredit: numeric("money_credit", { precision: 18, scale:  2 }).notNull(),
	currency: varchar().notNull(),
	fxRate: numeric("fx_rate", { precision: 18, scale:  6 }).notNull(),
	baseDebit: numeric("base_debit", { precision: 18, scale:  2 }).notNull(),
	baseCredit: numeric("base_credit", { precision: 18, scale:  2 }).notNull(),
	metalDebitGrams: numeric("metal_debit_grams", { precision: 14, scale:  3 }).notNull(),
	metalCreditGrams: numeric("metal_credit_grams", { precision: 14, scale:  3 }).notNull(),
	karat: varchar(),
	memo: varchar().notNull(),
}, (table) => [
	index("ix_gl_lines_account").using("btree", table.accountId.asc().nullsLast().op("text_ops")),
	index("ix_gl_lines_entry").using("btree", table.entryId.asc().nullsLast().op("text_ops")),
	foreignKey({
			columns: [table.accountId],
			foreignColumns: [glAccounts.id],
			name: "gl_journal_lines_account_id_fkey"
		}),
	foreignKey({
			columns: [table.entryId],
			foreignColumns: [glJournalEntries.id],
			name: "gl_journal_lines_entry_id_fkey"
		}).onDelete("cascade"),
]);

export const arInvoiceLines = pgTable("ar_invoice_lines", {
	id: varchar().primaryKey().notNull(),
	invoiceId: varchar("invoice_id").notNull(),
	description: varchar().notNull(),
	quantity: integer().notNull(),
	unitPrice: numeric("unit_price", { precision: 18, scale:  2 }).notNull(),
	lineTotal: numeric("line_total", { precision: 18, scale:  2 }).notNull(),
}, (table) => [
	foreignKey({
			columns: [table.invoiceId],
			foreignColumns: [arInvoices.id],
			name: "ar_invoice_lines_invoice_id_fkey"
		}).onDelete("cascade"),
]);

export const arReceiptAllocations = pgTable("ar_receipt_allocations", {
	id: varchar().primaryKey().notNull(),
	receiptId: varchar("receipt_id").notNull(),
	invoiceId: varchar("invoice_id").notNull(),
	amount: numeric({ precision: 18, scale:  2 }).notNull(),
}, (table) => [
	foreignKey({
			columns: [table.receiptId],
			foreignColumns: [arReceipts.id],
			name: "ar_receipt_allocations_receipt_id_fkey"
		}).onDelete("cascade"),
	foreignKey({
			columns: [table.invoiceId],
			foreignColumns: [arInvoices.id],
			name: "ar_receipt_allocations_invoice_id_fkey"
		}),
]);

export const vendorBillLines = pgTable("vendor_bill_lines", {
	id: varchar().primaryKey().notNull(),
	billId: varchar("bill_id").notNull(),
	description: varchar().notNull(),
	expenseAccountId: varchar("expense_account_id").notNull(),
	amount: numeric({ precision: 18, scale:  2 }).notNull(),
}, (table) => [
	foreignKey({
			columns: [table.billId],
			foreignColumns: [vendorBills.id],
			name: "vendor_bill_lines_bill_id_fkey"
		}).onDelete("cascade"),
	foreignKey({
			columns: [table.expenseAccountId],
			foreignColumns: [glAccounts.id],
			name: "vendor_bill_lines_expense_account_id_fkey"
		}),
]);

export const orders = pgTable("orders", {
	id: varchar().primaryKey().notNull(),
	orderNumber: varchar("order_number").notNull(),
	status: orderstatusEnum().notNull(),
	// NULL while PENDING (or CANCELLED before payment): the cashier picks the method at payment
	paymentMethod: paymentmethodEnum("payment_method"),
	customerName: varchar("customer_name"),
	// whoever CREATED the order (the showroom user); paid_by is who took the money
	cashierId: varchar("cashier_id").notNull(),
	subtotal: numeric({ precision: 12, scale:  2 }).notNull(),
	vatPercent: numeric("vat_percent", { precision: 5, scale:  2 }).notNull(),
	vatAmount: numeric("vat_amount", { precision: 12, scale:  2 }).notNull(),
	totalUsd: numeric("total_usd", { precision: 12, scale:  2 }).notNull(),
	totalLbp: numeric("total_lbp", { precision: 18, scale:  2 }).notNull(),
	lbpExchangeRate: numeric("lbp_exchange_rate", { precision: 18, scale:  2 }).notNull(),
	voidedAt: timestamp("voided_at", { withTimezone: true, mode: 'string' }),
	voidedBy: varchar("voided_by"),
	voidReason: varchar("void_reason"),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	discountPercent: numeric("discount_percent", { precision: 5, scale:  2 }).default('0').notNull(),
	discountAmount: numeric("discount_amount", { precision: 12, scale:  2 }).default('0').notNull(),
	customerId: varchar("customer_id"),
	paidAt: timestamp("paid_at", { withTimezone: true, mode: 'string' }),
	paidBy: varchar("paid_by"),
}, (table) => [
	index("ix_orders_cashier").using("btree", table.cashierId.asc().nullsLast().op("text_ops")),
	index("ix_orders_created_at").using("btree", table.createdAt.asc().nullsLast().op("timestamptz_ops")),
	index("ix_orders_status").using("btree", table.status.asc().nullsLast().op("enum_ops")),
	index("ix_orders_customer").using("btree", table.customerId.asc().nullsLast().op("text_ops")),
	foreignKey({
			columns: [table.cashierId],
			foreignColumns: [users.id],
			name: "orders_cashier_id_fkey"
		}),
	foreignKey({
			columns: [table.customerId],
			foreignColumns: [customers.id],
			name: "fk_orders_customer"
		}),
	foreignKey({
			columns: [table.paidBy],
			foreignColumns: [users.id],
			name: "fk_orders_paid_by_users"
		}),
	unique("orders_order_number_key").on(table.orderNumber),
]);

export const users = pgTable("users", {
	id: varchar().primaryKey().notNull(),
	email: varchar().notNull(),
	name: varchar().notNull(),
	passwordHash: varchar("password_hash").notNull(),
	role: roleEnum().notNull(),
	isActive: boolean("is_active").notNull(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	tokenVersion: integer("token_version").default(0).notNull(),
}, (table) => [
	unique("users_email_key").on(table.email),
	check("users_email_lower", sql`${table.email} = lower(btrim(${table.email}))`),
]);

export const inventoryLedger = pgTable("inventory_ledger", {
	id: varchar().primaryKey().notNull(),
	eventType: varchar("event_type").notNull(),
	actorUserId: varchar("actor_user_id").notNull(),
	occurredAt: timestamp("occurred_at", { withTimezone: true, mode: 'string' }).defaultNow(),
	refType: varchar("ref_type").notNull(),
	refId: varchar("ref_id").notNull(),
	payload: json().default({}).notNull(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow(),
	prevHash: varchar("prev_hash").notNull(),
	entryHash: varchar("entry_hash").notNull(),
}, (table) => [
	index("ix_inventory_ledger_event_type").using("btree", table.eventType.asc().nullsLast().op("text_ops")),
	uniqueIndex("uq_inventory_ledger_prev_hash").using("btree", table.prevHash.asc().nullsLast().op("text_ops")),
	index("ix_inventory_ledger_occurred_at").using("btree", table.occurredAt.asc().nullsLast().op("timestamptz_ops")),
	index("ix_inventory_ledger_ref").using("btree", table.refType.asc().nullsLast().op("text_ops"), table.refId.asc().nullsLast().op("text_ops")),
	foreignKey({
			columns: [table.actorUserId],
			foreignColumns: [users.id],
			name: "inventory_ledger_actor_user_id_fkey"
		}),
	unique("uq_inventory_ledger_entry_hash").on(table.entryHash),
]);

export const manualAdjustments = pgTable("manual_adjustments", {
	id: varchar().primaryKey().notNull(),
	targetType: adjustmenttargetEnum("target_type").notNull(),
	targetId: varchar("target_id").notNull(),
	delta: numeric({ precision: 12, scale:  3 }).notNull(),
	reason: adjustmentreasonEnum().notNull(),
	notes: varchar().notNull(),
	occurredAt: timestamp("occurred_at", { withTimezone: true, mode: 'string' }).defaultNow(),
	actorUserId: varchar("actor_user_id").notNull(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow(),
}, (table) => [
	index("ix_manual_adjustments_target").using("btree", table.targetType.asc().nullsLast().op("text_ops"), table.targetId.asc().nullsLast().op("text_ops")),
	foreignKey({
			columns: [table.actorUserId],
			foreignColumns: [users.id],
			name: "manual_adjustments_actor_user_id_fkey"
		}),
]);

export const ounceTypes = pgTable("ounce_types", {
	id: varchar().primaryKey().notNull(),
	code: varchar().notNull(),
	nameEn: varchar("name_en").notNull(),
	nameAr: varchar("name_ar").default("").notNull(),
	karat: karatEnum().notNull(),
	weightGrams: numeric("weight_grams", { precision: 10, scale:  3 }).notNull(),
	markupPerGram: numeric("markup_per_gram", { precision: 10, scale:  4 }).default('0').notNull(),
	marginMode: marginmodeEnum("margin_mode").notNull(),
	marginValue: numeric("margin_value", { precision: 12, scale:  2 }).default('0').notNull(),
	onHandQty: integer("on_hand_qty").default(0).notNull(),
	minStockQty: integer("min_stock_qty"),
	photoUrl: varchar("photo_url"),
	isActive: boolean("is_active").default(true).notNull(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow(),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: 'string' }).defaultNow(),
}, (table) => [
	index("ix_ounce_types_code").using("btree", table.code.asc().nullsLast().op("text_ops")),
	index("ix_ounce_types_is_active").using("btree", table.isActive.asc().nullsLast().op("bool_ops")),
	unique("ounce_types_code_key").on(table.code),
]);

export const supplierPurchaseItems = pgTable("supplier_purchase_items", {
	id: varchar().primaryKey().notNull(),
	purchaseId: varchar("purchase_id").notNull(),
	itemKind: supplieritemkindEnum("item_kind").notNull(),
	productId: varchar("product_id"),
	coinTypeId: varchar("coin_type_id"),
	ounceTypeId: varchar("ounce_type_id"),
	lotId: varchar("lot_id"),
	quantity: integer(),
	weightGrams: numeric("weight_grams", { precision: 10, scale:  3 }),
	karat: karatEnum(),
	unitCostUsd: numeric("unit_cost_usd", { precision: 12, scale:  2 }).default('0').notNull(),
	notes: varchar(),
}, (table) => [
	index("ix_supplier_purchase_items_purchase_id").using("btree", table.purchaseId.asc().nullsLast().op("text_ops")),
	foreignKey({
			columns: [table.purchaseId],
			foreignColumns: [supplierPurchases.id],
			name: "supplier_purchase_items_purchase_id_fkey"
		}).onDelete("cascade"),
	foreignKey({
			columns: [table.productId],
			foreignColumns: [products.id],
			name: "supplier_purchase_items_product_id_fkey"
		}),
	foreignKey({
			columns: [table.coinTypeId],
			foreignColumns: [coinTypes.id],
			name: "supplier_purchase_items_coin_type_id_fkey"
		}),
	foreignKey({
			columns: [table.ounceTypeId],
			foreignColumns: [ounceTypes.id],
			name: "supplier_purchase_items_ounce_type_id_fkey"
		}),
	foreignKey({
			columns: [table.lotId],
			foreignColumns: [goldLots.id],
			name: "supplier_purchase_items_lot_id_fkey"
		}),
]);

export const zakatSnapshots = pgTable("zakat_snapshots", {
	id: varchar().primaryKey().notNull(),
	takenAt: timestamp("taken_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	assessmentDate: date("assessment_date").notNull(),
	takenByUserId: varchar("taken_by_user_id").notNull(),
	notes: varchar(),
	goldRate24KUsdPerGram: numeric("gold_rate_24k_usd_per_gram", { precision: 10, scale:  2 }).notNull(),
	goldRateSource: varchar("gold_rate_source").notNull(),
	nisabGramsUsed: numeric("nisab_grams_used", { precision: 10, scale:  3 }).notNull(),
	totalAuGrams: numeric("total_au_grams", { precision: 14, scale:  3 }).notNull(),
	totalAuValueUsd: numeric("total_au_value_usd", { precision: 14, scale:  2 }).notNull(),
	zakatAuGrams: numeric("zakat_au_grams", { precision: 14, scale:  3 }).notNull(),
	zakatValueUsd: numeric("zakat_value_usd", { precision: 14, scale:  2 }).notNull(),
	meetsNisab: boolean("meets_nisab").notNull(),
	breakdownByKarat: json("breakdown_by_karat").notNull(),
	integrityHash: varchar("integrity_hash").notNull(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
}, (table) => [
	index("ix_zakat_snapshots_assessment_date").using("btree", table.assessmentDate.asc().nullsLast().op("date_ops")),
	index("ix_zakat_snapshots_taken_at").using("btree", table.takenAt.asc().nullsLast().op("timestamptz_ops")),
	foreignKey({
			columns: [table.takenByUserId],
			foreignColumns: [users.id],
			name: "zakat_snapshots_taken_by_user_id_fkey"
		}),
]);

export const inventoryLedgerChainHead = pgTable("inventory_ledger_chain_head", {
	id: serial().primaryKey().notNull(),
	latestEntryHash: varchar("latest_entry_hash").notNull(),
	rowCount: integer("row_count").notNull(),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
});

export const stockTakeLines = pgTable("stock_take_lines", {
	id: varchar().primaryKey().notNull(),
	stockTakeId: varchar("stock_take_id").notNull(),
	refType: stocktakereftypeEnum("ref_type").notNull(),
	refId: varchar("ref_id").notNull(),
	countedQty: integer("counted_qty").notNull(),
	expectedQtyAtSubmit: integer("expected_qty_at_submit"),
	// the system quantity when the line was added or its count edited (I6); null on rows older than the migration
	expectedQtyAtCount: integer("expected_qty_at_count"),
	variance: integer(),
	resolution: stocktakelineresolutionEnum().default('PENDING').notNull(),
	rejectionReason: varchar("rejection_reason"),
	adjustmentId: varchar("adjustment_id"),
	resolvedAt: timestamp("resolved_at", { withTimezone: true, mode: 'string' }),
	resolvedByUserId: varchar("resolved_by_user_id"),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
}, (table) => [
	index("ix_stock_take_lines_parent").using("btree", table.stockTakeId.asc().nullsLast().op("text_ops")),
	index("ix_stock_take_lines_resolution").using("btree", table.resolution.asc().nullsLast().op("enum_ops")),
	uniqueIndex("uq_stock_take_lines_unique_per_take").using("btree", table.stockTakeId.asc().nullsLast().op("enum_ops"), table.refType.asc().nullsLast().op("text_ops"), table.refId.asc().nullsLast().op("text_ops")),
	foreignKey({
			columns: [table.stockTakeId],
			foreignColumns: [stockTakes.id],
			name: "stock_take_lines_stock_take_id_fkey"
		}).onDelete("cascade"),
	foreignKey({
			columns: [table.adjustmentId],
			foreignColumns: [manualAdjustments.id],
			name: "stock_take_lines_adjustment_id_fkey"
		}),
	foreignKey({
			columns: [table.resolvedByUserId],
			foreignColumns: [users.id],
			name: "stock_take_lines_resolved_by_user_id_fkey"
		}),
]);

export const glAccounts = pgTable("gl_accounts", {
	id: varchar().primaryKey().notNull(),
	code: varchar().notNull(),
	name: varchar().notNull(),
	type: glAccountTypeEnum().notNull(),
	parentId: varchar("parent_id"),
	denomination: glDenominationEnum().notNull(),
	currency: varchar(),
	karat: varchar(),
	systemKey: varchar("system_key"),
	normalBalance: glNormalBalanceEnum("normal_balance").notNull(),
	isActive: boolean("is_active").notNull(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
}, (table) => [
	index("ix_gl_accounts_parent").using("btree", table.parentId.asc().nullsLast().op("text_ops")),
	index("ix_gl_accounts_type").using("btree", table.type.asc().nullsLast().op("enum_ops")),
	foreignKey({
			columns: [table.parentId],
			foreignColumns: [table.id],
			name: "gl_accounts_parent_id_fkey"
		}),
	unique("gl_accounts_code_key").on(table.code),
	unique("gl_accounts_system_key_key").on(table.systemKey),
]);

export const glEntrySequence = pgTable("gl_entry_sequence", {
	dayKey: varchar("day_key").primaryKey().notNull(),
	lastSeq: integer("last_seq").notNull(),
});

export const glPeriods = pgTable("gl_periods", {
	id: varchar().primaryKey().notNull(),
	year: integer().notNull(),
	periodNo: integer("period_no").notNull(),
	status: glPeriodStatusEnum().notNull(),
	closedByUserId: varchar("closed_by_user_id"),
	closedAt: timestamp("closed_at", { withTimezone: true, mode: 'string' }),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
}, (table) => [
	uniqueIndex("uq_gl_periods_year_period").using("btree", table.year.asc().nullsLast().op("int4_ops"), table.periodNo.asc().nullsLast().op("int4_ops")),
	foreignKey({
			columns: [table.closedByUserId],
			foreignColumns: [users.id],
			name: "gl_periods_closed_by_user_id_fkey"
		}),
]);

export const glJournalChainHead = pgTable("gl_journal_chain_head", {
	id: serial().primaryKey().notNull(),
	latestEntryHash: varchar("latest_entry_hash").notNull(),
	rowCount: integer("row_count").notNull(),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
});

export const bankAccounts = pgTable("bank_accounts", {
	id: varchar().primaryKey().notNull(),
	name: varchar().notNull(),
	glAccountId: varchar("gl_account_id").notNull(),
	accountType: bankAccountTypeEnum("account_type").notNull(),
	currency: varchar().notNull(),
	bankName: varchar("bank_name"),
	accountNumber: varchar("account_number"),
	openingBalance: numeric("opening_balance", { precision: 18, scale:  2 }),
	lastReconciledAt: timestamp("last_reconciled_at", { withTimezone: true, mode: 'string' }),
	isActive: boolean("is_active").notNull(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
}, (table) => [
	foreignKey({
			columns: [table.glAccountId],
			foreignColumns: [glAccounts.id],
			name: "bank_accounts_gl_account_id_fkey"
		}),
	unique("bank_accounts_gl_account_id_key").on(table.glAccountId),
]);

export const reconciliations = pgTable("reconciliations", {
	id: varchar().primaryKey().notNull(),
	bankAccountId: varchar("bank_account_id").notNull(),
	statementDate: date("statement_date").notNull(),
	statementBalance: numeric("statement_balance", { precision: 18, scale:  2 }).notNull(),
	glBalance: numeric("gl_balance", { precision: 18, scale:  2 }).notNull(),
	clearedAmount: numeric("cleared_amount", { precision: 18, scale:  2 }).notNull(),
	difference: numeric({ precision: 18, scale:  2 }).notNull(),
	status: reconciliationStatusEnum().notNull(),
	startedByUserId: varchar("started_by_user_id").notNull(),
	startedAt: timestamp("started_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	completedAt: timestamp("completed_at", { withTimezone: true, mode: 'string' }),
}, (table) => [
	foreignKey({
			columns: [table.bankAccountId],
			foreignColumns: [bankAccounts.id],
			name: "reconciliations_bank_account_id_fkey"
		}),
	foreignKey({
			columns: [table.startedByUserId],
			foreignColumns: [users.id],
			name: "reconciliations_started_by_user_id_fkey"
		}),
]);

export const bankStatementLines = pgTable("bank_statement_lines", {
	id: varchar().primaryKey().notNull(),
	bankAccountId: varchar("bank_account_id").notNull(),
	stmtDate: date("stmt_date").notNull(),
	description: varchar().notNull(),
	amount: numeric({ precision: 18, scale:  2 }).notNull(),
	reference: varchar(),
	matchedGlLineId: varchar("matched_gl_line_id"),
	reconciliationId: varchar("reconciliation_id"),
	status: bankStmtLineStatusEnum().notNull(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
}, (table) => [
	index("ix_bank_stmt_lines_acct_status").using("btree", table.bankAccountId.asc().nullsLast().op("text_ops"), table.status.asc().nullsLast().op("text_ops")),
	// S4: one statement line per GL line
	uniqueIndex("uq_bank_stmt_lines_matched_gl_line").on(table.matchedGlLineId).where(sql`matched_gl_line_id IS NOT NULL`),
	foreignKey({
			columns: [table.bankAccountId],
			foreignColumns: [bankAccounts.id],
			name: "bank_statement_lines_bank_account_id_fkey"
		}),
	foreignKey({
			columns: [table.matchedGlLineId],
			foreignColumns: [glJournalLines.id],
			name: "bank_statement_lines_matched_gl_line_id_fkey"
		}),
	foreignKey({
			columns: [table.reconciliationId],
			foreignColumns: [reconciliations.id],
			name: "bank_statement_lines_reconciliation_id_fkey"
		}),
]);

export const customers = pgTable("customers", {
	id: varchar().primaryKey().notNull(),
	name: varchar().notNull(),
	phone: varchar(),
	email: varchar(),
	currency: varchar().notNull(),
	creditLimit: numeric("credit_limit", { precision: 18, scale:  2 }),
	notes: varchar(),
	isActive: boolean("is_active").notNull(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	// digits of `phone` only: how the POS recognises a returning customer however the number is typed
	phoneKey: varchar("phone_key"),
	createdBy: varchar("created_by"),
}, (table) => [
	index("ix_customers_phone_key").using("btree", table.phoneKey.asc().nullsLast().op("text_ops")),
	foreignKey({
			columns: [table.createdBy],
			foreignColumns: [users.id],
			name: "fk_customers_created_by_users"
		}),
]);

export const vendorPaymentAllocations = pgTable("vendor_payment_allocations", {
	id: varchar().primaryKey().notNull(),
	paymentId: varchar("payment_id").notNull(),
	billId: varchar("bill_id").notNull(),
	amount: numeric({ precision: 18, scale:  2 }).notNull(),
}, (table) => [
	foreignKey({
			columns: [table.paymentId],
			foreignColumns: [vendorPayments.id],
			name: "vendor_payment_allocations_payment_id_fkey"
		}).onDelete("cascade"),
	foreignKey({
			columns: [table.billId],
			foreignColumns: [vendorBills.id],
			name: "vendor_payment_allocations_bill_id_fkey"
		}),
]);

export const taxCodes = pgTable("tax_codes", {
	id: varchar().primaryKey().notNull(),
	code: varchar().notNull(),
	name: varchar().notNull(),
	rate: numeric({ precision: 5, scale:  2 }).notNull(),
	isActive: boolean("is_active").notNull(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
}, (table) => [
	unique("tax_codes_code_key").on(table.code),
]);

export const arInvoices = pgTable("ar_invoices", {
	id: varchar().primaryKey().notNull(),
	invoiceNo: varchar("invoice_no").notNull(),
	customerId: varchar("customer_id").notNull(),
	orderId: varchar("order_id"),
	invoiceDate: date("invoice_date").notNull(),
	dueDate: date("due_date"),
	currency: varchar().notNull(),
	subtotal: numeric({ precision: 18, scale:  2 }).notNull(),
	vatAmount: numeric("vat_amount", { precision: 18, scale:  2 }).notNull(),
	total: numeric({ precision: 18, scale:  2 }).notNull(),
	amountPaid: numeric("amount_paid", { precision: 18, scale:  2 }).notNull(),
	status: arInvoiceStatusEnum().notNull(),
	glEntryId: varchar("gl_entry_id"),
	memo: varchar(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	fxRate: numeric("fx_rate", { precision: 18, scale:  6 }).default('1').notNull(),
}, (table) => [
	index("ix_ar_invoices_customer_status").using("btree", table.customerId.asc().nullsLast().op("text_ops"), table.status.asc().nullsLast().op("text_ops")),
	index("ix_ar_invoices_order_id").using("btree", table.orderId.asc().nullsLast().op("text_ops")),
	foreignKey({
			columns: [table.customerId],
			foreignColumns: [customers.id],
			name: "ar_invoices_customer_id_fkey"
		}),
	foreignKey({
			columns: [table.orderId],
			foreignColumns: [orders.id],
			name: "ar_invoices_order_id_fkey"
		}),
	foreignKey({
			columns: [table.glEntryId],
			foreignColumns: [glJournalEntries.id],
			name: "ar_invoices_gl_entry_id_fkey"
		}),
	unique("ar_invoices_invoice_no_key").on(table.invoiceNo),
]);

export const vendorBills = pgTable("vendor_bills", {
	id: varchar().primaryKey().notNull(),
	billNo: varchar("bill_no").notNull(),
	vendorName: varchar("vendor_name").notNull(),
	supplierId: varchar("supplier_id"),
	billDate: date("bill_date").notNull(),
	dueDate: date("due_date"),
	currency: varchar().notNull(),
	total: numeric({ precision: 18, scale:  2 }).notNull(),
	amountPaid: numeric("amount_paid", { precision: 18, scale:  2 }).notNull(),
	status: vendorBillStatusEnum().notNull(),
	paymentSystemKey: varchar("payment_system_key"),
	glEntryId: varchar("gl_entry_id"),
	memo: varchar(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	subtotal: numeric({ precision: 18, scale:  2 }).default('0').notNull(),
	vatAmount: numeric("vat_amount", { precision: 18, scale:  2 }).default('0').notNull(),
	taxCodeId: varchar("tax_code_id"),
	fxRate: numeric("fx_rate", { precision: 18, scale:  6 }).default('1').notNull(),
}, (table) => [
	index("ix_vendor_bills_vendor_status").using("btree", table.vendorName.asc().nullsLast().op("text_ops"), table.status.asc().nullsLast().op("text_ops")),
	foreignKey({
			columns: [table.supplierId],
			foreignColumns: [suppliers.id],
			name: "vendor_bills_supplier_id_fkey"
		}),
	foreignKey({
			columns: [table.glEntryId],
			foreignColumns: [glJournalEntries.id],
			name: "vendor_bills_gl_entry_id_fkey"
		}),
	foreignKey({
			columns: [table.taxCodeId],
			foreignColumns: [taxCodes.id],
			name: "fk_vendor_bills_tax_code"
		}),
	unique("vendor_bills_bill_no_key").on(table.billNo),
]);

export const arReceipts = pgTable("ar_receipts", {
	id: varchar().primaryKey().notNull(),
	receiptNo: varchar("receipt_no").notNull(),
	customerId: varchar("customer_id").notNull(),
	receiptDate: date("receipt_date").notNull(),
	currency: varchar().notNull(),
	amount: numeric({ precision: 18, scale:  2 }).notNull(),
	paymentSystemKey: varchar("payment_system_key").notNull(),
	unappliedAmount: numeric("unapplied_amount", { precision: 18, scale:  2 }).notNull(),
	glEntryId: varchar("gl_entry_id"),
	memo: varchar(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	fxRate: numeric("fx_rate", { precision: 18, scale:  6 }).default('1').notNull(),
}, (table) => [
	foreignKey({
			columns: [table.customerId],
			foreignColumns: [customers.id],
			name: "ar_receipts_customer_id_fkey"
		}),
	foreignKey({
			columns: [table.glEntryId],
			foreignColumns: [glJournalEntries.id],
			name: "ar_receipts_gl_entry_id_fkey"
		}),
	unique("ar_receipts_receipt_no_key").on(table.receiptNo),
]);

export const vendorPayments = pgTable("vendor_payments", {
	id: varchar().primaryKey().notNull(),
	paymentNo: varchar("payment_no").notNull(),
	vendorName: varchar("vendor_name").notNull(),
	paymentDate: date("payment_date").notNull(),
	amount: numeric({ precision: 18, scale:  2 }).notNull(),
	paymentSystemKey: varchar("payment_system_key").notNull(),
	unappliedAmount: numeric("unapplied_amount", { precision: 18, scale:  2 }).notNull(),
	glEntryId: varchar("gl_entry_id"),
	memo: varchar(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	currency: varchar().default('USD').notNull(),
	fxRate: numeric("fx_rate", { precision: 18, scale:  6 }).default('1').notNull(),
}, (table) => [
	foreignKey({
			columns: [table.glEntryId],
			foreignColumns: [glJournalEntries.id],
			name: "vendor_payments_gl_entry_id_fkey"
		}),
	unique("vendor_payments_payment_no_key").on(table.paymentNo),
]);

export const products = pgTable("products", {
	id: varchar().primaryKey().notNull(),
	code: varchar().notNull(),
	nameEn: varchar("name_en").notNull(),
	nameAr: varchar("name_ar").notNull(),
	category: varchar().notNull(),
	karat: karatEnum().notNull(),
	weightGrams: numeric("weight_grams", { precision: 10, scale:  3 }).notNull(),
	marginPercent: numeric("margin_percent", { precision: 5, scale:  2 }).notNull(),
	makingCharge: numeric("making_charge", { precision: 10, scale:  2 }).notNull(),
	photos: json().notNull(),
	isActive: boolean("is_active").notNull(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	categoryId: varchar("category_id"),
	isUsed: boolean("is_used").default(false).notNull(),
	costBasisUsd: numeric("cost_basis_usd", { precision: 12, scale:  2 }),
	status: productstatusEnum().default('AVAILABLE').notNull(),
	sourceRefType: varchar("source_ref_type"),
	sourceRefId: varchar("source_ref_id"),
	onHandQty: integer("on_hand_qty").default(1).notNull(),
	minStockQty: integer("min_stock_qty"),
	stoneValueUsd: numeric("stone_value_usd", { precision: 12, scale:  2 }),
	stoneCostUsd: numeric("stone_cost_usd", { precision: 12, scale:  2 }),
	stoneCarats: numeric("stone_carats", { precision: 8, scale:  3 }),
	stoneCount: integer("stone_count"),
	stoneCert: varchar("stone_cert"),
	stoneNote: varchar("stone_note"),
}, (table) => [
	index("ix_products_category_karat").using("btree", table.category.asc().nullsLast().op("enum_ops"), table.karat.asc().nullsLast().op("text_ops")),
	index("ix_products_created_at_id").using("btree", table.createdAt.desc().nullsFirst(), table.id.desc().nullsFirst()),
	index("ix_products_category_id").using("btree", table.categoryId),
	index("ix_products_name_trgm").using("gin", table.nameEn.op("gin_trgm_ops")),
	index("ix_products_code_trgm").using("gin", table.code.op("gin_trgm_ops")),
	foreignKey({
			columns: [table.categoryId],
			foreignColumns: [categories.id],
			name: "fk_products_category_id"
		}),
	unique("products_code_key").on(table.code),
]);

export const orderItems = pgTable("order_items", {
	id: varchar().primaryKey().notNull(),
	orderId: varchar("order_id").notNull(),
	productId: varchar("product_id"),
	productCode: varchar("product_code").notNull(),
	productName: varchar("product_name").notNull(),
	karat: karatEnum().notNull(),
	weightGrams: numeric("weight_grams", { precision: 10, scale:  3 }).notNull(),
	goldRateAtSale: numeric("gold_rate_at_sale", { precision: 10, scale:  2 }).notNull(),
	marginPercent: numeric("margin_percent", { precision: 5, scale:  2 }).notNull(),
	makingCharge: numeric("making_charge", { precision: 10, scale:  2 }).notNull(),
	finalPrice: numeric("final_price", { precision: 12, scale:  2 }).notNull(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	itemKind: orderitemkindEnum("item_kind").default('PRODUCT').notNull(),
	coinTypeId: varchar("coin_type_id"),
	ounceTypeId: varchar("ounce_type_id"),
	quantity: integer().default(1).notNull(),
	refundedQty: integer("refunded_qty").default(0).notNull(),
	refundedAmount: numeric("refunded_amount", { precision: 12, scale:  2 }).default('0').notNull(),
	refundedAt: timestamp("refunded_at", { withTimezone: true, mode: 'string' }),
	costBasisUsd: numeric("cost_basis_usd", { precision: 12, scale:  2 }),
	stoneValueAtSale: numeric("stone_value_at_sale", { precision: 12, scale:  2 }),
	stoneCostAtSale: numeric("stone_cost_at_sale", { precision: 12, scale:  2 }),
	lineNo: integer("line_no"),
}, (table) => [
	index("ix_order_items_order_line").using("btree", table.orderId.asc().nullsLast().op("text_ops"), table.lineNo.asc().nullsLast().op("int4_ops")),
	foreignKey({
			columns: [table.orderId],
			foreignColumns: [orders.id],
			name: "order_items_order_id_fkey"
		}).onDelete("cascade"),
	foreignKey({
			columns: [table.productId],
			foreignColumns: [products.id],
			name: "order_items_product_id_fkey"
		}),
	foreignKey({
			columns: [table.coinTypeId],
			foreignColumns: [coinTypes.id],
			name: "fk_order_items_coin_type_id"
		}),
	foreignKey({
			columns: [table.ounceTypeId],
			foreignColumns: [ounceTypes.id],
			name: "fk_order_items_ounce_type_id"
		}),
]);

export const supplierBalances = pgTable("supplier_balances", {
	supplierId: varchar("supplier_id").notNull(),
	unit: debtunitEnum().notNull(),
	karat: varchar().default("").notNull(),
	balance: numeric({ precision: 12, scale:  3 }).default('0').notNull(),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: 'string' }).defaultNow(),
}, (table) => [
	foreignKey({
			columns: [table.supplierId],
			foreignColumns: [suppliers.id],
			name: "supplier_balances_supplier_id_fkey"
		}),
	primaryKey({ columns: [table.supplierId, table.unit, table.karat], name: "supplier_balances_pkey"}),
	check("supplier_balances_karat_check", sql`(${table.unit} = 'CASH' AND ${table.karat} = '') OR (${table.unit} = 'GOLD' AND ${table.karat} IN ('K18', 'K21', 'K22', 'K24'))`),
]);

export const goldPollerState = pgTable("gold_poller_state", {
	id: smallint().default(1).primaryKey().notNull(),
	lastAttemptAt: timestamp("last_attempt_at", { withTimezone: true, mode: 'string' }),
	consecutiveFailures: integer("consecutive_failures").default(0).notNull(),
	alerted: boolean().default(false).notNull(),
}, (table) => [
	check("gold_poller_state_id_check", sql`${table.id} = 1`),
]);

// item codes (P2): one sequence per kind and karat, used by src/core/item-code.ts
export const itemCodeProductK18 = pgSequence("item_code_product_k18", { startWith: 1 })
export const itemCodeProductK21 = pgSequence("item_code_product_k21", { startWith: 1 })
export const itemCodeProductK22 = pgSequence("item_code_product_k22", { startWith: 1 })
export const itemCodeProductK24 = pgSequence("item_code_product_k24", { startWith: 1 })
export const itemCodeCoinK18 = pgSequence("item_code_coin_k18", { startWith: 1 })
export const itemCodeCoinK21 = pgSequence("item_code_coin_k21", { startWith: 1 })
export const itemCodeCoinK22 = pgSequence("item_code_coin_k22", { startWith: 1 })
export const itemCodeCoinK24 = pgSequence("item_code_coin_k24", { startWith: 1 })
export const itemCodeOunceK18 = pgSequence("item_code_ounce_k18", { startWith: 1 })
export const itemCodeOunceK21 = pgSequence("item_code_ounce_k21", { startWith: 1 })
export const itemCodeOunceK22 = pgSequence("item_code_ounce_k22", { startWith: 1 })
export const itemCodeOunceK24 = pgSequence("item_code_ounce_k24", { startWith: 1 })
