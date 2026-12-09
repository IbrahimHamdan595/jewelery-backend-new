import { eq, getTableColumns, sql } from 'drizzle-orm';
import type { DbOrTx } from '../db/client.js';
import { coinTypes, ounceTypes, products, users, walkinBuybacks } from '../db/schema.js';
import type { BuybackRow } from './buybacks.js';
import { pydanticJson } from './datetime-out.js';
import { KARAT_LABEL } from './karat.js';
import { Dec, money } from './money.js';
import type { SettingsRow } from './settings.js';

/** ReceiptOut (BUYBACK), in Python's key order. */
export type ReceiptOut = {
  type: 'BUYBACK';
  reference: string;
  issued_at: string | null;
  store: ReturnType<typeof storeHeader>;
  cashier_name: string | null;
  party: { role: 'seller'; name: string; phone: string };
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
  payment_method: null;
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
const kindTitle = (kind: string): string =>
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
