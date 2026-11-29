import { relations } from "drizzle-orm/relations";
import { goldLots, goldLotConsumptions, users, walkinBuybacks, coinTypes, ounceTypes, products, suppliers, supplierPurchases, supplierPayments, stockTakes, glJournalEntries, glPeriods, glAccounts, glJournalLines, arInvoices, arInvoiceLines, arReceipts, arReceiptAllocations, vendorBills, vendorBillLines, orders, customers, inventoryLedger, manualAdjustments, supplierPurchaseItems, zakatSnapshots, stockTakeLines, bankAccounts, reconciliations, bankStatementLines, vendorPayments, vendorPaymentAllocations, taxCodes, categories, orderItems, supplierBalances } from "./schema.js";

export const goldLotConsumptionsRelations = relations(goldLotConsumptions, ({one}) => ({
	goldLot: one(goldLots, {
		fields: [goldLotConsumptions.lotId],
		references: [goldLots.id]
	}),
	user: one(users, {
		fields: [goldLotConsumptions.createdByUserId],
		references: [users.id]
	}),
}));

export const goldLotsRelations = relations(goldLots, ({many}) => ({
	goldLotConsumptions: many(goldLotConsumptions),
	walkinBuybacks: many(walkinBuybacks),
	supplierPurchaseItems: many(supplierPurchaseItems),
}));

export const usersRelations = relations(users, ({many}) => ({
	goldLotConsumptions: many(goldLotConsumptions),
	walkinBuybacks: many(walkinBuybacks),
	supplierPurchases: many(supplierPurchases),
	supplierPayments: many(supplierPayments),
	stockTakes: many(stockTakes),
	glJournalEntries: many(glJournalEntries),
	orders: many(orders),
	inventoryLedgers: many(inventoryLedger),
	manualAdjustments: many(manualAdjustments),
	zakatSnapshots: many(zakatSnapshots),
	stockTakeLines: many(stockTakeLines),
	glPeriods: many(glPeriods),
	reconciliations: many(reconciliations),
}));

export const walkinBuybacksRelations = relations(walkinBuybacks, ({one}) => ({
	user: one(users, {
		fields: [walkinBuybacks.cashierId],
		references: [users.id]
	}),
	goldLot: one(goldLots, {
		fields: [walkinBuybacks.resultLotId],
		references: [goldLots.id]
	}),
	coinType: one(coinTypes, {
		fields: [walkinBuybacks.coinTypeId],
		references: [coinTypes.id]
	}),
	ounceType: one(ounceTypes, {
		fields: [walkinBuybacks.ounceTypeId],
		references: [ounceTypes.id]
	}),
	product: one(products, {
		fields: [walkinBuybacks.productId],
		references: [products.id]
	}),
}));

export const coinTypesRelations = relations(coinTypes, ({many}) => ({
	walkinBuybacks: many(walkinBuybacks),
	supplierPurchaseItems: many(supplierPurchaseItems),
	orderItems: many(orderItems),
}));

export const ounceTypesRelations = relations(ounceTypes, ({many}) => ({
	walkinBuybacks: many(walkinBuybacks),
	supplierPurchaseItems: many(supplierPurchaseItems),
	orderItems: many(orderItems),
}));

export const productsRelations = relations(products, ({one, many}) => ({
	walkinBuybacks: many(walkinBuybacks),
	supplierPurchaseItems: many(supplierPurchaseItems),
	category: one(categories, {
		fields: [products.categoryId],
		references: [categories.id]
	}),
	orderItems: many(orderItems),
}));

export const supplierPurchasesRelations = relations(supplierPurchases, ({one, many}) => ({
	supplier: one(suppliers, {
		fields: [supplierPurchases.supplierId],
		references: [suppliers.id]
	}),
	user: one(users, {
		fields: [supplierPurchases.createdByUserId],
		references: [users.id]
	}),
	supplierPurchaseItems: many(supplierPurchaseItems),
}));

export const suppliersRelations = relations(suppliers, ({many}) => ({
	supplierPurchases: many(supplierPurchases),
	supplierPayments: many(supplierPayments),
	vendorBills: many(vendorBills),
	supplierBalances: many(supplierBalances),
}));

export const supplierPaymentsRelations = relations(supplierPayments, ({one}) => ({
	supplier: one(suppliers, {
		fields: [supplierPayments.supplierId],
		references: [suppliers.id]
	}),
	user: one(users, {
		fields: [supplierPayments.paidByUserId],
		references: [users.id]
	}),
}));

export const stockTakesRelations = relations(stockTakes, ({one, many}) => ({
	user: one(users, {
		fields: [stockTakes.startedByUserId],
		references: [users.id]
	}),
	stockTakeLines: many(stockTakeLines),
}));

export const glJournalEntriesRelations = relations(glJournalEntries, ({one, many}) => ({
	user: one(users, {
		fields: [glJournalEntries.actorUserId],
		references: [users.id]
	}),
	glPeriod: one(glPeriods, {
		fields: [glJournalEntries.periodId],
		references: [glPeriods.id]
	}),
	glJournalEntry: one(glJournalEntries, {
		fields: [glJournalEntries.reversesEntryId],
		references: [glJournalEntries.id],
		relationName: "glJournalEntries_reversesEntryId_glJournalEntries_id"
	}),
	glJournalEntries: many(glJournalEntries, {
		relationName: "glJournalEntries_reversesEntryId_glJournalEntries_id"
	}),
	glJournalLines: many(glJournalLines),
	arInvoices: many(arInvoices),
	vendorBills: many(vendorBills),
	arReceipts: many(arReceipts),
	vendorPayments: many(vendorPayments),
}));

export const glPeriodsRelations = relations(glPeriods, ({one, many}) => ({
	glJournalEntries: many(glJournalEntries),
	user: one(users, {
		fields: [glPeriods.closedByUserId],
		references: [users.id]
	}),
}));

export const glJournalLinesRelations = relations(glJournalLines, ({one, many}) => ({
	glAccount: one(glAccounts, {
		fields: [glJournalLines.accountId],
		references: [glAccounts.id]
	}),
	glJournalEntry: one(glJournalEntries, {
		fields: [glJournalLines.entryId],
		references: [glJournalEntries.id]
	}),
	bankStatementLines: many(bankStatementLines),
}));

export const glAccountsRelations = relations(glAccounts, ({one, many}) => ({
	glJournalLines: many(glJournalLines),
	vendorBillLines: many(vendorBillLines),
	glAccount: one(glAccounts, {
		fields: [glAccounts.parentId],
		references: [glAccounts.id],
		relationName: "glAccounts_parentId_glAccounts_id"
	}),
	glAccounts: many(glAccounts, {
		relationName: "glAccounts_parentId_glAccounts_id"
	}),
	bankAccounts: many(bankAccounts),
}));

export const arInvoiceLinesRelations = relations(arInvoiceLines, ({one}) => ({
	arInvoice: one(arInvoices, {
		fields: [arInvoiceLines.invoiceId],
		references: [arInvoices.id]
	}),
}));

export const arInvoicesRelations = relations(arInvoices, ({one, many}) => ({
	arInvoiceLines: many(arInvoiceLines),
	arReceiptAllocations: many(arReceiptAllocations),
	customer: one(customers, {
		fields: [arInvoices.customerId],
		references: [customers.id]
	}),
	order: one(orders, {
		fields: [arInvoices.orderId],
		references: [orders.id]
	}),
	glJournalEntry: one(glJournalEntries, {
		fields: [arInvoices.glEntryId],
		references: [glJournalEntries.id]
	}),
}));

export const arReceiptAllocationsRelations = relations(arReceiptAllocations, ({one}) => ({
	arReceipt: one(arReceipts, {
		fields: [arReceiptAllocations.receiptId],
		references: [arReceipts.id]
	}),
	arInvoice: one(arInvoices, {
		fields: [arReceiptAllocations.invoiceId],
		references: [arInvoices.id]
	}),
}));

export const arReceiptsRelations = relations(arReceipts, ({one, many}) => ({
	arReceiptAllocations: many(arReceiptAllocations),
	customer: one(customers, {
		fields: [arReceipts.customerId],
		references: [customers.id]
	}),
	glJournalEntry: one(glJournalEntries, {
		fields: [arReceipts.glEntryId],
		references: [glJournalEntries.id]
	}),
}));

export const vendorBillLinesRelations = relations(vendorBillLines, ({one}) => ({
	vendorBill: one(vendorBills, {
		fields: [vendorBillLines.billId],
		references: [vendorBills.id]
	}),
	glAccount: one(glAccounts, {
		fields: [vendorBillLines.expenseAccountId],
		references: [glAccounts.id]
	}),
}));

export const vendorBillsRelations = relations(vendorBills, ({one, many}) => ({
	vendorBillLines: many(vendorBillLines),
	vendorPaymentAllocations: many(vendorPaymentAllocations),
	supplier: one(suppliers, {
		fields: [vendorBills.supplierId],
		references: [suppliers.id]
	}),
	glJournalEntry: one(glJournalEntries, {
		fields: [vendorBills.glEntryId],
		references: [glJournalEntries.id]
	}),
	taxCode: one(taxCodes, {
		fields: [vendorBills.taxCodeId],
		references: [taxCodes.id]
	}),
}));

export const ordersRelations = relations(orders, ({one, many}) => ({
	user: one(users, {
		fields: [orders.cashierId],
		references: [users.id]
	}),
	customer: one(customers, {
		fields: [orders.customerId],
		references: [customers.id]
	}),
	arInvoices: many(arInvoices),
	orderItems: many(orderItems),
}));

export const customersRelations = relations(customers, ({many}) => ({
	orders: many(orders),
	arInvoices: many(arInvoices),
	arReceipts: many(arReceipts),
}));

export const inventoryLedgerRelations = relations(inventoryLedger, ({one}) => ({
	user: one(users, {
		fields: [inventoryLedger.actorUserId],
		references: [users.id]
	}),
}));

export const manualAdjustmentsRelations = relations(manualAdjustments, ({one, many}) => ({
	user: one(users, {
		fields: [manualAdjustments.actorUserId],
		references: [users.id]
	}),
	stockTakeLines: many(stockTakeLines),
}));

export const supplierPurchaseItemsRelations = relations(supplierPurchaseItems, ({one}) => ({
	supplierPurchase: one(supplierPurchases, {
		fields: [supplierPurchaseItems.purchaseId],
		references: [supplierPurchases.id]
	}),
	product: one(products, {
		fields: [supplierPurchaseItems.productId],
		references: [products.id]
	}),
	coinType: one(coinTypes, {
		fields: [supplierPurchaseItems.coinTypeId],
		references: [coinTypes.id]
	}),
	ounceType: one(ounceTypes, {
		fields: [supplierPurchaseItems.ounceTypeId],
		references: [ounceTypes.id]
	}),
	goldLot: one(goldLots, {
		fields: [supplierPurchaseItems.lotId],
		references: [goldLots.id]
	}),
}));

export const zakatSnapshotsRelations = relations(zakatSnapshots, ({one}) => ({
	user: one(users, {
		fields: [zakatSnapshots.takenByUserId],
		references: [users.id]
	}),
}));

export const stockTakeLinesRelations = relations(stockTakeLines, ({one}) => ({
	stockTake: one(stockTakes, {
		fields: [stockTakeLines.stockTakeId],
		references: [stockTakes.id]
	}),
	manualAdjustment: one(manualAdjustments, {
		fields: [stockTakeLines.adjustmentId],
		references: [manualAdjustments.id]
	}),
	user: one(users, {
		fields: [stockTakeLines.resolvedByUserId],
		references: [users.id]
	}),
}));

export const bankAccountsRelations = relations(bankAccounts, ({one, many}) => ({
	glAccount: one(glAccounts, {
		fields: [bankAccounts.glAccountId],
		references: [glAccounts.id]
	}),
	reconciliations: many(reconciliations),
	bankStatementLines: many(bankStatementLines),
}));

export const reconciliationsRelations = relations(reconciliations, ({one, many}) => ({
	bankAccount: one(bankAccounts, {
		fields: [reconciliations.bankAccountId],
		references: [bankAccounts.id]
	}),
	user: one(users, {
		fields: [reconciliations.startedByUserId],
		references: [users.id]
	}),
	bankStatementLines: many(bankStatementLines),
}));

export const bankStatementLinesRelations = relations(bankStatementLines, ({one}) => ({
	bankAccount: one(bankAccounts, {
		fields: [bankStatementLines.bankAccountId],
		references: [bankAccounts.id]
	}),
	glJournalLine: one(glJournalLines, {
		fields: [bankStatementLines.matchedGlLineId],
		references: [glJournalLines.id]
	}),
	reconciliation: one(reconciliations, {
		fields: [bankStatementLines.reconciliationId],
		references: [reconciliations.id]
	}),
}));

export const vendorPaymentAllocationsRelations = relations(vendorPaymentAllocations, ({one}) => ({
	vendorPayment: one(vendorPayments, {
		fields: [vendorPaymentAllocations.paymentId],
		references: [vendorPayments.id]
	}),
	vendorBill: one(vendorBills, {
		fields: [vendorPaymentAllocations.billId],
		references: [vendorBills.id]
	}),
}));

export const vendorPaymentsRelations = relations(vendorPayments, ({one, many}) => ({
	vendorPaymentAllocations: many(vendorPaymentAllocations),
	glJournalEntry: one(glJournalEntries, {
		fields: [vendorPayments.glEntryId],
		references: [glJournalEntries.id]
	}),
}));

export const taxCodesRelations = relations(taxCodes, ({many}) => ({
	vendorBills: many(vendorBills),
}));

export const categoriesRelations = relations(categories, ({many}) => ({
	products: many(products),
}));

export const orderItemsRelations = relations(orderItems, ({one}) => ({
	order: one(orders, {
		fields: [orderItems.orderId],
		references: [orders.id]
	}),
	product: one(products, {
		fields: [orderItems.productId],
		references: [products.id]
	}),
	coinType: one(coinTypes, {
		fields: [orderItems.coinTypeId],
		references: [coinTypes.id]
	}),
	ounceType: one(ounceTypes, {
		fields: [orderItems.ounceTypeId],
		references: [ounceTypes.id]
	}),
}));

export const supplierBalancesRelations = relations(supplierBalances, ({one}) => ({
	supplier: one(suppliers, {
		fields: [supplierBalances.supplierId],
		references: [suppliers.id]
	}),
}));