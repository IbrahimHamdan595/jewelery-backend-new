import { asc, eq } from 'drizzle-orm';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { seedChartOfAccounts } from '../../core/coa.js';
import { fieldDiff } from '../../core/field-diff.js';
import { HttpError } from '../../core/http-errors.js';
import { newId } from '../../core/ids.js';
import { INVENTORY_EVENT, appendInventoryEvent } from '../../core/inventory-ledger.js';
import type { Db, DbOrTx, Tx } from '../../db/client.js';
import { glAccounts } from '../../db/schema.js';
import { signedIn, type AuthHooks } from '../../plugins/auth.js';
import { accountCreateBody, accountOut, accountParams, accountUpdateBody, type AccountUpdate } from './schemas.js';

type Row = typeof glAccounts.$inferSelect;

async function assertParent(tx: DbOrTx, parentId: string | null | undefined): Promise<void> {
  if (parentId == null) return;
  const [p] = await tx.select({ id: glAccounts.id }).from(glAccounts).where(eq(glAccounts.id, parentId));
  if (!p) throw new HttpError(422, `Unknown parent account ${parentId}`);
}

/** What a PATCH changes: the diff for the ledger and the columns to write. Pure. */
function accountChange(row: Row, body: AccountUpdate) {
  const diff = fieldDiff(
    { name: row.name, parent_id: row.parentId, is_active: row.isActive },
    { name: body.name ?? row.name, parent_id: body.parent_id ?? row.parentId, is_active: body.is_active ?? row.isActive },
  );
  const set: Partial<Row> = {};
  if (diff.name) set.name = body.name as string;
  if (diff.parent_id) set.parentId = body.parent_id as string;
  if (diff.is_active) set.isActive = body.is_active as boolean;
  return { diff, set };
}

async function applyUpdate(tx: Tx, id: string, body: AccountUpdate, actor: { id: string; role: string }): Promise<Row> {
  // NO KEY UPDATE: journal lines and child accounts point at this row, and their KEY SHARE must not wait on us
  const [row] = await tx.select().from(glAccounts).where(eq(glAccounts.id, id)).for('no key update');
  if (!row) throw new HttpError(404, 'Account not found');
  if (body.is_active === false && row.systemKey && actor.role !== 'ADMIN') {
    throw new HttpError(403, 'Only ADMIN may deactivate a system account');
  }
  await assertParent(tx, body.parent_id);
  const { diff, set } = accountChange(row, body);
  if (Object.keys(diff).length === 0) return row;
  const [updated] = await tx.update(glAccounts).set(set).where(eq(glAccounts.id, id)).returning();
  await appendInventoryEvent(tx, { eventType: INVENTORY_EVENT.GL_ACCOUNT_UPDATED, actorUserId: actor.id, refType: 'gl_account', refId: id, payload: { code: row.code, diff } });
  return updated!;
}

export const accountRoutes: FastifyPluginAsyncZod<{ db: Db; auth: AuthHooks }> = async (app, { db, auth }) => {
  const accounting = { preValidation: auth.requireAccounting };

  app.get('/accounts', { ...accounting }, async () => ({
    items: (await db.select().from(glAccounts).orderBy(asc(glAccounts.code))).map(accountOut),
  }));

  app.post('/accounts', { ...accounting, schema: { body: accountCreateBody } }, async (req) => {
    const b = req.body;
    const created = await db.transaction(async (tx) => {
      await assertParent(tx, b.parent_id);
      // one race-safe statement: the unique code decides
      const [row] = await tx
        .insert(glAccounts)
        .values({ id: newId(), code: b.code, name: b.name, type: b.type, denomination: b.denomination, normalBalance: b.normal_balance, parentId: b.parent_id ?? null, currency: b.currency, isActive: true })
        .onConflictDoNothing({ target: glAccounts.code })
        .returning();
      if (!row) throw new HttpError(409, `Account code ${b.code} already exists`);
      await appendInventoryEvent(tx, { eventType: INVENTORY_EVENT.GL_ACCOUNT_CREATED, actorUserId: signedIn(req).id, refType: 'gl_account', refId: row.id, payload: { code: row.code, name: row.name } });
      return row;
    });
    return accountOut(created);
  });

  app.patch('/accounts/:id', { ...accounting, schema: { params: accountParams, body: accountUpdateBody } }, async (req) => {
    const actor = signedIn(req);
    return accountOut(await db.transaction((tx) => applyUpdate(tx, req.params.id, req.body, actor)));
  });

  app.post('/seed-coa', { preValidation: auth.requireAdmin }, async () => ({
    created: await db.transaction((tx) => seedChartOfAccounts(tx)),
  }));
};
