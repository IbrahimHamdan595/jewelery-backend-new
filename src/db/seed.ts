import { eq } from 'drizzle-orm';
import { newId } from '../core/ids.js';
import { hashPassword } from '../core/password.js';
import type { Db } from './client.js';
import { authAuditChainHead, glJournalChainHead, inventoryLedgerChainHead, settings, users } from './schema.js';

const head = { id: 1, latestEntryHash: 'GENESIS', rowCount: 0 };

export async function seedDatabase(
  db: Db,
  admin: { email: string; password: string },
): Promise<{ adminCreated: boolean }> {
  const email = admin.email.trim().toLowerCase();
  const passwordHash = await hashPassword(admin.password);
  return db.transaction(async (tx) => {
    for (const table of [inventoryLedgerChainHead, authAuditChainHead, glJournalChainHead]) {
      await tx.insert(table).values(head).onConflictDoNothing();
    }
    await tx
      .insert(settings)
      .values({
        id: 'singleton',
        storeName: 'Fawaz El Namel',
        address: '',
        phone: '',
        defaultMarginPct: '15',
        defaultMakingCharge: '25',
        markupK18: '0',
        markupK21: '0',
        markupK24: '0',
        vatPercent: '11',
        lbpExchangeRate: '89500',
        maxDiscountPercent: '0',
        goldRefreshMinutes: 15,
        nisabGrams: '85.000',
        defaultBuybackMarginMode: 'USD_PER_GRAM',
        defaultBuybackMarginValue: '2',
        buybackRateDriftPctMax: '2',
        accountingAutoPostEnabled: false,
      })
      .onConflictDoNothing();
    const [existing] = await tx.select({ id: users.id }).from(users).where(eq(users.email, email));
    if (existing) return { adminCreated: false };
    await tx.insert(users).values({
      id: newId(),
      email,
      name: 'Store Owner',
      passwordHash,
      role: 'ADMIN',
      isActive: true,
      tokenVersion: 0,
    });
    return { adminCreated: true };
  });
}
