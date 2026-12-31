import { eq, getTableColumns, sql } from 'drizzle-orm';
import type { DbOrTx } from '../db/client.js';
import { coinTypes, ounceTypes, products, supplierPurchaseItems, supplierPurchases, suppliers, users, walkinBuybacks } from '../db/schema.js';
import type { BuybackRow } from './buybacks.js';
import { pydanticJson } from './datetime-out.js';
import { KARAT_LABEL } from './karat.js';
import { Dec, money, toScale } from './money.js';
import type { LoadedOrder } from './orders.js';
import type { SettingsRow } from './settings.js';
import type { PurchaseRow } from './supplier-purchases.js';

/** ReceiptOut (BUYBACK or SUPPLIER_PURCHASE), in Python's key order. */
export type ReceiptOut = {
  type: 'BUYBACK' | 'SUPPLIER_PURCHASE';
  reference: string;
  issued_at: string | null;
  store: ReturnType<typeof storeHeader>;
  cashier_name: string | null;
  party: { role: 'seller' | 'supplier'; name: string; phone: string | null };
  lines: {
    description: string;
    description_ar: null;
    code: null;
    karat: string | null;
    weight_grams: string | null;
    quantity: string;
    unit_price: string;
    stone_value: null;
    line_total: string;
  }[];
  totals: {
    subtotal: string;
    discount_percent: null;
    discount_amount: null;
    vat_percent: null;
    vat_amount: null;
    total_usd: string;
    total_lbp: null;
    lbp_exchange_rate: null;
  };
  payment_method: string | null;
  notes: string | null;
};

export const storeHeader = (s: SettingsRow) => ({
  name: s.storeName,
  name_ar: s.storeNameAr,
  logo_url: s.logoUrl,
  address: s.address || '',
  phone: s.phone || '',
  vat_number: s.vatNumber,
  footer: s.receiptFooter,
});

export type BuybackReceiptRow = BuybackRow & { description: string | null; cashierName: string | null };

/** The buyback with its item's name and the cashier's name, in one statement (the coin first, as Python's if/elif). */
export async function buybackReceiptRow(q: DbOrTx, id: string): Promise<BuybackReceiptRow | undefined> {
  const [row] = await q
    .select({
      ...getTableColumns(walkinBuybacks),
      description: sql<string | null>`coalesce(${coinTypes.nameEn}, ${ounceTypes.nameEn}, ${products.nameEn})`,
      cashierName: users.name,
    })
    .from(walkinBuybacks)
    .leftJoin(coinTypes, eq(coinTypes.id, walkinBuybacks.coinTypeId))
    .leftJoin(ounceTypes, eq(ounceTypes.id, walkinBuybacks.ounceTypeId))
    .leftJoin(products, eq(products.id, walkinBuybacks.productId))
    .leftJoin(users, eq(users.id, walkinBuybacks.cashierId))
    .where(eq(walkinBuybacks.id, id));
  return row;
}

/** Python's `kind.replace('_', ' ').title()`; the kinds are upper-case words. */
export const kindTitle = (kind: string): string =>
  kind
    .replaceAll('_', ' ')
    .split(' ')
    .map((w) => w.charAt(0) + w.slice(1).toLowerCase())
    .join(' ');

/** Python's build_buyback_receipt. unit_price goes through money() (a planned difference: Python prints 28 digits). */
export function buybackReceipt(r: BuybackReceiptRow, s: SettingsRow): ReceiptOut {
  const qty = r.quantity ?? 1;
  const price = r.buyPriceUsd;
  return {
    type: 'BUYBACK',
    reference: r.id,
    issued_at: r.occurredAt === null ? null : pydanticJson(r.occurredAt),
    store: storeHeader(s),
    cashier_name: r.cashierName,
    party: { role: 'seller', name: r.sellerName, phone: r.sellerPhone },
    lines: [
      {
        description: r.description || kindTitle(r.kind),
        description_ar: null,
        code: null,
        karat: r.karat === null ? null : KARAT_LABEL[r.karat],
        weight_grams: r.weightGrams,
        quantity: String(qty),
        // Python's `if qty`: a zero quantity prints the price itself
        unit_price: qty ? money(new Dec(price).div(qty)) : price,
        stone_value: null,
        line_total: price,
      },
    ],
    totals: {
      subtotal: price, discount_percent: null, discount_amount: null, vat_percent: null, vat_amount: null,
      total_usd: price, total_lbp: null, lbp_exchange_rate: null,
    },
    payment_method: null,
    notes: r.notes,
  };
}

type SaleLine = {
  description: string;
  description_ar: string | null;
  code: string;
  karat: string | null;
  weight_grams: string | null;
  quantity: string;
  unit_price: string;
  stone_value: string | null;
  line_total: string;
  refunded_qty: number;
};

/** SaleReceiptOut: ReceiptOut's keys with type SALE and a customer, then `status` and each line's `refunded_qty` (P6). */
export type SaleReceiptOut = Omit<ReceiptOut, 'type' | 'party' | 'lines' | 'totals' | 'payment_method'> & {
  type: 'SALE';
  party: { role: 'customer'; name: string | null; phone: null };
  lines: SaleLine[];
  totals: {
    subtotal: string;
    discount_percent: string | null;
    discount_amount: string | null;
    vat_percent: string;
    vat_amount: string;
    total_usd: string;
    total_lbp: string;
    lbp_exchange_rate: string;
  };
  payment_method: string | null;
  status: string;
};

const orNull = (v: string): string | null => (new Dec(v).isZero() ? null : v);

/** Python's build_sale_receipt. unit_price goes through money() (a planned difference: Python prints 28 digits). */
export function saleReceipt(o: LoadedOrder, s: SettingsRow): SaleReceiptOut {
  return {
    type: 'SALE',
    reference: o.orderNumber,
    // issued when the money is taken, by whoever took it; orders from before the showroom flow fall back to creation
    issued_at: pydanticJson(o.paidAt ?? o.createdAt),
    store: storeHeader(s),
    cashier_name: (o.paidByUser ?? o.cashier).name,
    party: { role: 'customer', name: o.customerName, phone: null },
    lines: o.items.map((i) => ({
      description: i.productName,
      description_ar: i.productNameAr,
      code: i.productCode,
      karat: KARAT_LABEL[i.karat],
      weight_grams: i.weightGrams,
      quantity: String(i.quantity),
      // Python's `if item.quantity`: a zero quantity prints the price itself
      unit_price: i.quantity ? money(new Dec(i.finalPrice).div(i.quantity)) : i.finalPrice,
      stone_value: i.stoneValueAtSale,
      line_total: i.finalPrice,
      refunded_qty: i.refundedQty,
    })),
    totals: {
      subtotal: o.subtotal,
      discount_percent: orNull(o.discountPercent),
      discount_amount: orNull(o.discountAmount),
      vat_percent: o.vatPercent,
      vat_amount: o.vatAmount,
      total_usd: o.totalUsd,
      total_lbp: o.totalLbp,
      lbp_exchange_rate: o.lbpExchangeRate,
    },
    payment_method: o.paymentMethod,
    notes: null,
    status: o.status,
  };
}

type ItemRow = typeof supplierPurchaseItems.$inferSelect;
export type SupplierReceiptRow = {
  purchase: PurchaseRow;
  supplierName: string;
  cashierName: string | null;
  items: (ItemRow & { description: string | null })[];
};

/** The purchase with its supplier's and creator's names, then its items left-joined to their names: two statements. */
export async function supplierReceiptRow(q: DbOrTx, id: string): Promise<SupplierReceiptRow | undefined> {
  const [head] = await q
    .select({ purchase: supplierPurchases, supplierName: suppliers.name, cashierName: users.name })
    .from(supplierPurchases)
    .innerJoin(suppliers, eq(suppliers.id, supplierPurchases.supplierId))
    .leftJoin(users, eq(users.id, supplierPurchases.createdByUserId))
    .where(eq(supplierPurchases.id, id));
  if (!head) return undefined;
  const items = await q
    .select({
      ...getTableColumns(supplierPurchaseItems),
      description: sql<string | null>`coalesce(${coinTypes.nameEn}, ${ounceTypes.nameEn}, ${products.nameEn})`,
    })
    .from(supplierPurchaseItems)
    .leftJoin(coinTypes, eq(coinTypes.id, supplierPurchaseItems.coinTypeId))
    .leftJoin(ounceTypes, eq(ounceTypes.id, supplierPurchaseItems.ounceTypeId))
    .leftJoin(products, eq(products.id, supplierPurchaseItems.productId))
    .where(eq(supplierPurchaseItems.purchaseId, id))
    // shortcut: ctid order; rolled-back purchases plus VACUUM can reorder items; add a line_no column if the order must hold
    .orderBy(sql`${supplierPurchaseItems}.ctid`);
  return { ...head, items };
}

/** Python's build_supplier_receipt: a line is unit cost × quantity (1 when none); subtotal = total_usd = their sum, '0' with no items. */
export function supplierReceipt(r: SupplierReceiptRow, s: SettingsRow): ReceiptOut {
  const lines = r.items.map((i) => ({
    description: i.description || kindTitle(i.itemKind),
    description_ar: null,
    code: null,
    karat: i.karat === null ? null : KARAT_LABEL[i.karat],
    weight_grams: i.weightGrams,
    quantity: String(i.quantity ?? 1),
    unit_price: i.unitCostUsd,
    stone_value: null,
    line_total: toScale(new Dec(i.unitCostUsd).times(i.quantity ?? 1), 2),
  }));
  const subtotal = lines.length === 0 ? '0' : toScale(lines.reduce((a, l) => a.plus(l.line_total), new Dec(0)), 2);
  return {
    type: 'SUPPLIER_PURCHASE',
    reference: r.purchase.id,
    issued_at: r.purchase.occurredAt === null ? null : pydanticJson(r.purchase.occurredAt),
    store: storeHeader(s),
    cashier_name: r.cashierName,
    party: { role: 'supplier', name: r.supplierName, phone: null },
    lines,
    totals: {
      subtotal, discount_percent: null, discount_amount: null, vat_percent: null, vat_amount: null,
      total_usd: subtotal, total_lbp: null, lbp_exchange_rate: null,
    },
    payment_method: r.purchase.paymentMode,
    notes: r.purchase.notes,
  };
}
