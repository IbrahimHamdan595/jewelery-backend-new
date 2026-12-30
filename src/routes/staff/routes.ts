import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { who } from '../../core/auth-audit.js';
import { fieldDiff, type FieldChange } from '../../core/field-diff.js';
import { HttpError } from '../../core/http-errors.js';
import { newId } from '../../core/ids.js';
import { INVENTORY_EVENT, appendInventoryEvent } from '../../core/inventory-ledger.js';
import { recordUnlock } from '../../core/login-lockout.js';
import { hashPassword } from '../../core/password.js';
import type { Db, Tx } from '../../db/client.js';
import { users } from '../../db/schema.js';
import { signedIn, type AuthHooks } from '../../plugins/auth.js';
import { STAFF_ROLES, staffCreateBody, staffOut, staffParams, staffUpdateBody, type StaffUpdate } from './schemas.js';

const NOT_FOUND = 'Staff not found';
// the hash never leaves the database layer
const SAFE = { id: users.id, email: users.email, name: users.name, role: users.role, isActive: users.isActive, createdAt: users.createdAt };
const staffRow = (id: string) => and(eq(users.id, id), inArray(users.role, [...STAFF_ROLES]));

type StaffRow = typeof users.$inferSelect;
type Change = { diff: Record<string, FieldChange>; set: Partial<StaffRow>; revoke: boolean };

/** What a PATCH does to a row: the diff for the ledger, the columns to write, and whether every session ends. Pure. */
function staffChange(row: Pick<StaffRow, 'name' | 'isActive' | 'role'>, body: StaffUpdate, hash: string | null): Change {
  const diff = fieldDiff(
    { name: row.name, is_active: row.isActive, role: row.role },
    { name: body.name ?? row.name, is_active: body.is_active ?? row.isActive, role: body.role ?? row.role },
  );
  const set: Partial<StaffRow> = {};
  if (diff.name) set.name = body.name as string;
  if (diff.is_active) set.isActive = body.is_active as boolean;
  if (diff.role) set.role = body.role!;
  if (hash !== null) {
    set.passwordHash = hash;
    diff.password_hash = { from: '***', to: '***' };
  }
  return { diff, set, revoke: endsSessions(row, body, hash, diff) };
}

/** A new password, switching the account off, or a new role (it rides in the session; the frontend routes on it) signs the person out. */
const endsSessions = (row: Pick<StaffRow, 'isActive'>, body: StaffUpdate, hash: string | null, diff: Record<string, FieldChange>): boolean =>
  hash !== null || (row.isActive && body.is_active === false) || 'role' in diff;

async function applyUpdate(db: Db, id: string, body: StaffUpdate, hash: string | null, actorId: string) {
  return db.transaction(async (tx: Tx) => {
    // [SCALE] NO KEY UPDATE: two edits queue here, so every `from` is what the other wrote; FOR UPDATE would deadlock with a ledger append's KEY SHARE
    const [row] = await tx.select().from(users).where(staffRow(id)).for('no key update');
    if (!row) throw new HttpError(404, NOT_FOUND);
    const { diff, set, revoke } = staffChange(row, body, hash);
    if (Object.keys(diff).length === 0) return row;
    const [updated] = await tx
      .update(users)
      .set({ ...set, ...(revoke ? { tokenVersion: sql`${users.tokenVersion} + 1` } : {}), updatedAt: sql`now()` })
      .where(eq(users.id, id))
      .returning();
    if (!updated) throw new HttpError(404, NOT_FOUND);
    await appendInventoryEvent(tx, { eventType: INVENTORY_EVENT.STAFF_UPDATED, actorUserId: actorId, refType: 'user', refId: id, payload: { diff } });
    return updated;
  });
}

export const staffRoutes: FastifyPluginAsyncZod<{ db: Db; auth: AuthHooks }> = async (app, { db, auth }) => {
  const admin = { preValidation: auth.requireAdmin };

  app.get('/', { prefixTrailingSlash: 'no-slash', ...admin }, async () => {
    const rows = await db.select(SAFE).from(users).where(inArray(users.role, [...STAFF_ROLES])).orderBy(desc(users.createdAt), desc(users.id));
    return rows.map(staffOut);
  });

  app.post('/', { prefixTrailingSlash: 'no-slash', ...admin, schema: { body: staffCreateBody } }, async (req, reply) => {
    const { email, name, password, role } = req.body;
    const passwordHash = await hashPassword(password); // before the transaction: no connection waits on bcrypt
    const created = await db.transaction(async (tx) => {
      // [SCALE] one race-safe statement: the unique email decides, whatever the case it was typed in
      const [row] = await tx
        .insert(users)
        .values({ id: newId(), email, name, passwordHash, role, isActive: true, tokenVersion: 0 })
        .onConflictDoNothing({ target: users.email })
        .returning(SAFE);
      if (!row) throw new HttpError(400, 'Email already in use');
      await appendInventoryEvent(tx, {
        eventType: INVENTORY_EVENT.STAFF_CREATED,
        actorUserId: signedIn(req).id,
        refType: 'user',
        refId: row.id,
        payload: { email: row.email, name: row.name, role: row.role, is_active: row.isActive },
      });
      return row;
    });
    return reply.code(201).send(staffOut(created));
  });

  app.patch('/:id', { ...admin, schema: { params: staffParams, body: staffUpdateBody } }, async (req) => {
    const { password } = req.body;
    const hash = password ? await hashPassword(password) : null;
    return staffOut(await applyUpdate(db, req.params.id, req.body, hash, signedIn(req).id));
  });

  app.delete('/:id', { ...admin, schema: { params: staffParams } }, async (req, reply) => {
    const { id } = req.params;
    await db.transaction(async (tx) => {
      // [SCALE] one conditional statement: a second concurrent delete re-checks is_active after the first one's lock and writes nothing
      const [done] = await tx
        .update(users)
        .set({ isActive: false, tokenVersion: sql`${users.tokenVersion} + 1`, updatedAt: sql`now()` })
        .where(and(staffRow(id), eq(users.isActive, true)))
        .returning({ id: users.id });
      if (done) {
        await appendInventoryEvent(tx, {
          eventType: INVENTORY_EVENT.STAFF_UPDATED,
          actorUserId: signedIn(req).id,
          refType: 'user',
          refId: id,
          payload: { diff: { is_active: { from: true, to: false } } },
        });
        return;
      }
      const [exists] = await tx.select({ id: users.id }).from(users).where(staffRow(id));
      if (!exists) throw new HttpError(404, NOT_FOUND);
    });
    return reply.code(204).send();
  });

  app.post('/:id/unlock', { ...admin, schema: { params: staffParams } }, async (req, reply) => {
    await db.transaction(async (tx) => {
      const [user] = await tx.select({ id: users.id, email: users.email }).from(users).where(eq(users.id, req.params.id));
      if (!user) throw new HttpError(404, NOT_FOUND);
      await recordUnlock(tx, user, signedIn(req).id, who(req, null));
    });
    return reply.code(204).send();
  });

  app.post('/:id/force-logout', { ...admin, schema: { params: staffParams } }, async (req, reply) => {
    const { id } = req.params;
    await db.transaction(async (tx) => {
      // [SCALE] one statement: from and to come from the row it bumped, so two at once record 0→1 and 1→2
      const [row] = await tx
        .update(users)
        .set({ tokenVersion: sql`${users.tokenVersion} + 1`, updatedAt: sql`now()` })
        .where(eq(users.id, id))
        .returning({ email: users.email, tokenVersion: users.tokenVersion });
      if (!row) throw new HttpError(404, NOT_FOUND);
      await appendInventoryEvent(tx, {
        eventType: INVENTORY_EVENT.STAFF_FORCE_LOGOUT,
        actorUserId: signedIn(req).id,
        refType: 'user',
        refId: id,
        payload: { email: row.email, token_version: { from: row.tokenVersion - 1, to: row.tokenVersion } },
      });
    });
    return reply.code(204).send();
  });
};
