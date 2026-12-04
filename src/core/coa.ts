import { inArray } from 'drizzle-orm';
import type { Db, Tx } from '../db/client.js';
import { glAccounts, taxCodes } from '../db/schema.js';
import { HttpError } from './http-errors.js';
import { newId } from './ids.js';

// Python's coa_seed.SYSTEM_ACCOUNTS, in file order. Codes are the Lebanese standard 6-digit posting codes;
// accounts are resolved by system_key everywhere, the code is for display and reports.
// Python's "currency None for METAL" branch never fires (no METAL row), so the currency is copied as is.
export const SYSTEM_ACCOUNTS = [
  { code: '530001', name: 'Cash (USD)', type: 'ASSET', denomination: 'MONEY', normalBalance: 'DEBIT', currency: 'USD', systemKey: 'CASH' },
  { code: '530011', name: 'Cash (LBP)', type: 'ASSET', denomination: 'MONEY', normalBalance: 'DEBIT', currency: 'LBP', systemKey: 'CASH_LBP' },
  { code: '512201', name: 'Bank', type: 'ASSET', denomination: 'MONEY', normalBalance: 'DEBIT', currency: 'USD', systemKey: 'BANK' },
  { code: '411111', name: 'Accounts Receivable', type: 'ASSET', denomination: 'MONEY', normalBalance: 'DEBIT', currency: 'USD', systemKey: 'AR' },
  { code: '370011', name: 'Metal Inventory', type: 'ASSET', denomination: 'DUAL', normalBalance: 'DEBIT', currency: 'USD', systemKey: 'METAL_INVENTORY' },
  { code: '370012', name: 'Product Inventory', type: 'ASSET', denomination: 'MONEY', normalBalance: 'DEBIT', currency: 'USD', systemKey: 'PRODUCT_INVENTORY' },
  { code: '442611', name: 'VAT Receivable (input)', type: 'ASSET', denomination: 'MONEY', normalBalance: 'DEBIT', currency: 'USD', systemKey: 'VAT_RECEIVABLE' },
  { code: '401101', name: 'Accounts Payable', type: 'LIABILITY', denomination: 'MONEY', normalBalance: 'CREDIT', currency: 'USD', systemKey: 'AP' },
  { code: '401102', name: 'Metal AP', type: 'LIABILITY', denomination: 'DUAL', normalBalance: 'CREDIT', currency: 'USD', systemKey: 'METAL_AP' },
  { code: '442701', name: 'VAT Payable (output)', type: 'LIABILITY', denomination: 'MONEY', normalBalance: 'CREDIT', currency: 'USD', systemKey: 'VAT_PAYABLE' },
  { code: '419101', name: 'Customer Deposits', type: 'LIABILITY', denomination: 'MONEY', normalBalance: 'CREDIT', currency: 'USD', systemKey: 'CUSTOMER_DEPOSITS' },
  { code: '101901', name: 'Opening Balance Equity', type: 'EQUITY', denomination: 'DUAL', normalBalance: 'CREDIT', currency: 'USD', systemKey: 'OPENING_BALANCE_EQUITY' },
  { code: '101401', name: 'Retained Earnings', type: 'EQUITY', denomination: 'MONEY', normalBalance: 'CREDIT', currency: 'USD', systemKey: 'RETAINED_EARNINGS' },
  { code: '701000', name: 'Sales Revenue', type: 'INCOME', denomination: 'MONEY', normalBalance: 'CREDIT', currency: 'USD', systemKey: 'SALES_REVENUE' },
  { code: '713000', name: 'Making-Charge Revenue', type: 'INCOME', denomination: 'MONEY', normalBalance: 'CREDIT', currency: 'USD', systemKey: 'MAKING_CHARGE_REVENUE' },
  { code: '775100', name: 'FX Gain', type: 'INCOME', denomination: 'MONEY', normalBalance: 'CREDIT', currency: 'USD', systemKey: 'FX_GAIN' },
  { code: '611701', name: 'Metal COGS', type: 'EXPENSE', denomination: 'DUAL', normalBalance: 'DEBIT', currency: 'USD', systemKey: 'METAL_COGS' },
  { code: '611702', name: 'Making COGS', type: 'EXPENSE', denomination: 'MONEY', normalBalance: 'DEBIT', currency: 'USD', systemKey: 'MAKING_COGS' },
  { code: '611703', name: 'Stone COGS', type: 'EXPENSE', denomination: 'MONEY', normalBalance: 'DEBIT', currency: 'USD', systemKey: 'STONE_COGS' },
  { code: '370013', name: 'Stone Inventory', type: 'ASSET', denomination: 'MONEY', normalBalance: 'DEBIT', currency: 'USD', systemKey: 'STONE_INVENTORY' },
  { code: '675100', name: 'FX Loss', type: 'EXPENSE', denomination: 'MONEY', normalBalance: 'DEBIT', currency: 'USD', systemKey: 'FX_LOSS' },
  { code: '370019', name: 'Metal Clearing', type: 'ASSET', denomination: 'DUAL', normalBalance: 'DEBIT', currency: 'USD', systemKey: 'METAL_CLEARING' },
  { code: '655300', name: 'Inventory Adjustment Expense', type: 'EXPENSE', denomination: 'MONEY', normalBalance: 'DEBIT', currency: 'USD', systemKey: 'ADJUSTMENT_EXPENSE' },
  { code: '461901', name: 'Vendor Payables', type: 'LIABILITY', denomination: 'MONEY', normalBalance: 'CREDIT', currency: 'USD', systemKey: 'VENDOR_AP' },
  { code: '626310', name: 'Rent Expense', type: 'EXPENSE', denomination: 'MONEY', normalBalance: 'DEBIT', currency: 'USD', systemKey: 'RENT_EXPENSE' },
  { code: '626340', name: 'Utilities Expense', type: 'EXPENSE', denomination: 'MONEY', normalBalance: 'DEBIT', currency: 'USD', systemKey: 'UTILITIES_EXPENSE' },
  { code: '631100', name: 'Salaries Expense', type: 'EXPENSE', denomination: 'MONEY', normalBalance: 'DEBIT', currency: 'USD', systemKey: 'SALARIES_EXPENSE' },
  { code: '626930', name: 'Marketing Expense', type: 'EXPENSE', denomination: 'MONEY', normalBalance: 'DEBIT', currency: 'USD', systemKey: 'MARKETING_EXPENSE' },
  { code: '673900', name: 'Bank Charges', type: 'EXPENSE', denomination: 'MONEY', normalBalance: 'DEBIT', currency: 'USD', systemKey: 'BANK_CHARGES_EXPENSE' },
  { code: '626940', name: 'Office Supplies', type: 'EXPENSE', denomination: 'MONEY', normalBalance: 'DEBIT', currency: 'USD', systemKey: 'OFFICE_EXPENSE' },
  { code: '626991', name: 'Miscellaneous Expense', type: 'EXPENSE', denomination: 'MONEY', normalBalance: 'DEBIT', currency: 'USD', systemKey: 'MISC_EXPENSE' },
  { code: '626151', name: 'Telephone & Telecom', type: 'EXPENSE', denomination: 'MONEY', normalBalance: 'DEBIT', currency: 'USD', systemKey: 'TELECOM_EXPENSE' },
  { code: '626800', name: 'Insurance', type: 'EXPENSE', denomination: 'MONEY', normalBalance: 'DEBIT', currency: 'USD', systemKey: 'INSURANCE_EXPENSE' },
  { code: '626530', name: 'Professional Fees', type: 'EXPENSE', denomination: 'MONEY', normalBalance: 'DEBIT', currency: 'USD', systemKey: 'PROFESSIONAL_FEES_EXPENSE' },
  { code: '626330', name: 'Water', type: 'EXPENSE', denomination: 'MONEY', normalBalance: 'DEBIT', currency: 'USD', systemKey: 'WATER_EXPENSE' },
  { code: '626111', name: 'Delivery/Transport on Sales', type: 'EXPENSE', denomination: 'MONEY', normalBalance: 'DEBIT', currency: 'USD', systemKey: 'FREIGHT_OUT_EXPENSE' },
  { code: '642000', name: 'Municipality Taxes', type: 'EXPENSE', denomination: 'MONEY', normalBalance: 'DEBIT', currency: 'USD', systemKey: 'MUNICIPALITY_TAX_EXPENSE' },
  { code: '644000', name: 'Registration Fees', type: 'EXPENSE', denomination: 'MONEY', normalBalance: 'DEBIT', currency: 'USD', systemKey: 'REGISTRATION_FEES_EXPENSE' },
  { code: '645801', name: 'Tax Penalties & Interest', type: 'EXPENSE', denomination: 'MONEY', normalBalance: 'DEBIT', currency: 'USD', systemKey: 'TAX_PENALTIES_EXPENSE' },
  { code: '643000', name: 'VAT Non-Recoverable', type: 'EXPENSE', denomination: 'MONEY', normalBalance: 'DEBIT', currency: 'USD', systemKey: 'VAT_NONRECOVERABLE_EXPENSE' },
  { code: '626910', name: 'Medical Care', type: 'EXPENSE', denomination: 'MONEY', normalBalance: 'DEBIT', currency: 'USD', systemKey: 'MEDICAL_EXPENSE' },
  { code: '685110', name: 'Donations', type: 'EXPENSE', denomination: 'MONEY', normalBalance: 'DEBIT', currency: 'USD', systemKey: 'DONATIONS_EXPENSE' },
  { code: '673100', name: 'Interest on Loans', type: 'EXPENSE', denomination: 'MONEY', normalBalance: 'DEBIT', currency: 'USD', systemKey: 'INTEREST_EXPENSE' },
  { code: '530002', name: 'Petty Cash', type: 'ASSET', denomination: 'MONEY', normalBalance: 'DEBIT', currency: 'USD', systemKey: 'CASH_PETTY' },
  { code: '709000', name: 'Discounts Allowed', type: 'INCOME', denomination: 'MONEY', normalBalance: 'DEBIT', currency: 'USD', systemKey: 'SALES_DISCOUNTS' },
  { code: '540005', name: 'Credit Cards (clearing)', type: 'ASSET', denomination: 'MONEY', normalBalance: 'DEBIT', currency: 'USD', systemKey: 'CREDIT_CARD_CLEARING' },
  { code: '101301', name: 'Subscribed Capital', type: 'EQUITY', denomination: 'MONEY', normalBalance: 'CREDIT', currency: 'USD', systemKey: 'CAPITAL' },
  { code: '111001', name: 'Legal Reserve', type: 'EQUITY', denomination: 'MONEY', normalBalance: 'CREDIT', currency: 'USD', systemKey: 'LEGAL_RESERVE' },
  { code: '259001', name: 'Deposits Paid', type: 'ASSET', denomination: 'MONEY', normalBalance: 'DEBIT', currency: 'USD', systemKey: 'DEPOSITS_PAID' },
  { code: '121001', name: 'Profit Brought Forward', type: 'EQUITY', denomination: 'MONEY', normalBalance: 'CREDIT', currency: 'USD', systemKey: 'PROFIT_BROUGHT_FORWARD' },
  { code: '125001', name: 'Losses Brought Forward', type: 'EQUITY', denomination: 'MONEY', normalBalance: 'DEBIT', currency: 'USD', systemKey: 'LOSS_BROUGHT_FORWARD' },
  { code: '226211', name: 'Office & Computer Equipment', type: 'ASSET', denomination: 'MONEY', normalBalance: 'DEBIT', currency: 'USD', systemKey: 'FA_OFFICE_EQUIPMENT' },
  { code: '226221', name: 'Computer Equipment & Programs', type: 'ASSET', denomination: 'MONEY', normalBalance: 'DEBIT', currency: 'USD', systemKey: 'FA_COMPUTER' },
  { code: '226311', name: 'Furniture & Fixtures', type: 'ASSET', denomination: 'MONEY', normalBalance: 'DEBIT', currency: 'USD', systemKey: 'FA_FURNITURE' },
  { code: '226101', name: 'General Installations', type: 'ASSET', denomination: 'MONEY', normalBalance: 'DEBIT', currency: 'USD', systemKey: 'FA_INSTALLATIONS' },
  { code: '225101', name: 'Transportation Equipment', type: 'ASSET', denomination: 'MONEY', normalBalance: 'DEBIT', currency: 'USD', systemKey: 'FA_VEHICLES' },
  { code: '282621', name: 'Accum. Dep - Office Equipment', type: 'ASSET', denomination: 'MONEY', normalBalance: 'CREDIT', currency: 'USD', systemKey: 'FA_ACCUM_DEP_OFFICE' },
  { code: '282622', name: 'Accum. Dep - Computer', type: 'ASSET', denomination: 'MONEY', normalBalance: 'CREDIT', currency: 'USD', systemKey: 'FA_ACCUM_DEP_COMPUTER' },
  { code: '282631', name: 'Accum. Dep - Furniture', type: 'ASSET', denomination: 'MONEY', normalBalance: 'CREDIT', currency: 'USD', systemKey: 'FA_ACCUM_DEP_FURNITURE' },
  { code: '282611', name: 'Accum. Dep - Installations', type: 'ASSET', denomination: 'MONEY', normalBalance: 'CREDIT', currency: 'USD', systemKey: 'FA_ACCUM_DEP_INSTALLATIONS' },
  { code: '282521', name: 'Accum. Dep - Vehicles', type: 'ASSET', denomination: 'MONEY', normalBalance: 'CREDIT', currency: 'USD', systemKey: 'FA_ACCUM_DEP_VEHICLES' },
  { code: '651262', name: 'Depreciation - Office&Computer', type: 'EXPENSE', denomination: 'MONEY', normalBalance: 'DEBIT', currency: 'USD', systemKey: 'DEP_EXPENSE_OFFICE' },
  { code: '651263', name: 'Depreciation - Furniture', type: 'EXPENSE', denomination: 'MONEY', normalBalance: 'DEBIT', currency: 'USD', systemKey: 'DEP_EXPENSE_FURNITURE' },
  { code: '651261', name: 'Depreciation - Installations', type: 'EXPENSE', denomination: 'MONEY', normalBalance: 'DEBIT', currency: 'USD', systemKey: 'DEP_EXPENSE_INSTALLATIONS' },
  { code: '651251', name: 'Depreciation - Vehicles', type: 'EXPENSE', denomination: 'MONEY', normalBalance: 'DEBIT', currency: 'USD', systemKey: 'DEP_EXPENSE_VEHICLES' },
  { code: '781200', name: 'Gain on Asset Disposal', type: 'INCOME', denomination: 'MONEY', normalBalance: 'CREDIT', currency: 'USD', systemKey: 'FA_DISPOSAL_GAIN' },
  { code: '681200', name: 'Net Book Value of Disposed Assets', type: 'EXPENSE', denomination: 'MONEY', normalBalance: 'DEBIT', currency: 'USD', systemKey: 'FA_DISPOSAL_NBV' },
] as const;

export type SystemKey = (typeof SYSTEM_ACCOUNTS)[number]['systemKey'];

export const TAX_CODE_SEED = [
  { code: 'STANDARD', name: 'Standard 11%', rate: '11.00' },
  { code: 'ZERO', name: 'Zero-rated (exports)', rate: '0.00' },
  { code: 'EXEMPT', name: 'Exempt', rate: '0.00' },
] as const;

/**
 * Inserts the system accounts that are missing and returns how many it created.
 * One statement, so two seeds at once never answer 500 (the loser's rows conflict and are skipped).
 * A system code held by another account leaves its key missing: 409, and the caller's transaction rolls back.
 */
export async function seedChartOfAccounts(tx: Tx): Promise<number> {
  const created = await tx
    .insert(glAccounts)
    .values(SYSTEM_ACCOUNTS.map((a) => ({ id: newId(), ...a, isActive: true })))
    .onConflictDoNothing()
    .returning({ id: glAccounts.id });
  // not unusableSystemAccounts: auto-post.ts imports this file
  const have = new Set(
    (await tx.select({ key: glAccounts.systemKey }).from(glAccounts).where(inArray(glAccounts.systemKey, SYSTEM_ACCOUNTS.map((a) => a.systemKey)))).map((r) => r.key),
  );
  const missing = SYSTEM_ACCOUNTS.find((a) => !have.has(a.systemKey));
  if (missing) {
    throw new HttpError(409, `The chart seed cannot add ${missing.systemKey}: account code ${missing.code} is already used by another account.`);
  }
  return created.length;
}

/** Inserts the tax codes that are missing and returns how many it created. */
export async function seedTaxCodes(tx: Tx): Promise<number> {
  const created = await tx
    .insert(taxCodes)
    .values(TAX_CODE_SEED.map((t) => ({ id: newId(), ...t, isActive: true })))
    .onConflictDoNothing({ target: taxCodes.code })
    .returning({ id: taxCodes.id });
  return created.length;
}

/** The chart and the tax codes in one transaction (npm run db:seed). */
export function seedAccounting(db: Db): Promise<{ accounts: number; taxCodes: number }> {
  return db.transaction(async (tx) => ({ accounts: await seedChartOfAccounts(tx), taxCodes: await seedTaxCodes(tx) }));
}
