import { asc, eq, sql } from 'drizzle-orm';
import type { PgUpdateSetSource } from 'drizzle-orm/pg-core';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { fiscalYearClosed, lockGlChain } from '../../core/gl.js';
import { HttpError } from '../../core/http-errors.js';
import { newId } from '../../core/ids.js';
import { INVENTORY_EVENT, appendInventoryEvent } from '../../core/inventory-ledger.js';
import { closeReadiness, closeYear, yearClosePreview } from '../../core/period-close.js';
import { readSnapshot, type Db, type Tx } from '../../db/client.js';
import { glPeriods } from '../../db/schema.js';
import { signedIn, type AuthHooks } from '../../plugins/auth.js';
import { closeYearBody, periodOpenBody, periodOut, periodParams, readinessQuery, yearQuery } from './schemas.js';

type Period = typeof glPeriods.$inferSelect;

/** G4: the GL lock first, then the period. No row lock of its own: every period writer takes lockGlChain. */
async function periodUnderLock(tx: Tx, id: string): Promise<Period> {
  await lockGlChain(tx);
  const [p] = await tx.select().from(glPeriods).where(eq(glPeriods.id, id));
  if (!p) throw new HttpError(404, 'Period not found');
  return p;
}

// an UPDATE of non-key columns takes NO KEY UPDATE, so postings' FK checks on this row (KEY SHARE) never wait on it
async function setStatus(tx: Tx, p: Period, set: PgUpdateSetSource<typeof glPeriods>, eventType: string, actorId: string): Promise<Period> {
  const [row] = await tx.update(glPeriods).set(set).where(eq(glPeriods.id, p.id)).returning();
  await appendInventoryEvent(tx, { eventType, actorUserId: actorId, refType: 'gl_period', refId: p.id, payload: { year: p.year, period_no: p.periodNo } });
  return row!;
}

export const periodRoutes: FastifyPluginAsyncZod<{ db: Db; auth: AuthHooks }> = async (app, { db, auth }) => {
  const accounting = { preValidation: auth.requireAccounting };
  const admin = { preValidation: auth.requireAdmin };

  app.get('/periods', { ...accounting }, async () => ({
    items: (await db.select().from(glPeriods).orderBy(asc(glPeriods.year), asc(glPeriods.periodNo))).map(periodOut),
  }));

  app.post('/periods', { ...admin, schema: { body: periodOpenBody } }, async (req) => {
    const { year, period_no } = req.body;
    const row = await db.transaction(async (tx) => {
      await lockGlChain(tx);
      if (await fiscalYearClosed(tx, year)) throw new HttpError(409, `Fiscal year ${year} is closed.`);
      // [SCALE] one race-safe statement: the unique (year, period_no) decides
      const [created] = await tx
        .insert(glPeriods)
        .values({ id: newId(), year, periodNo: period_no, status: 'OPEN' })
        .onConflictDoNothing({ target: [glPeriods.year, glPeriods.periodNo] })
        .returning();
      if (!created) throw new HttpError(409, 'Period already exists');
      return created;
    });
    return periodOut(row);
  });

  // closing a CLOSED period closes it again (Python): closed_at moves, a second GL_PERIOD_CLOSED
  app.post('/periods/:id/close', { ...admin, schema: { params: periodParams } }, async (req) => {
    const actorId = signedIn(req).id;
    const row = await db.transaction(async (tx) => {
      const p = await periodUnderLock(tx, req.params.id);
      const r = await closeReadiness(tx, p.year, p.periodNo);
      if (!r.can_close) throw new HttpError(422, `Cannot close: ${r.hard.filter((h) => !h.ok).map((h) => h.detail).join('; ')}`);
      // clock_timestamp(), not now(): a close that waited behind a posting is stamped after it
      return setStatus(tx, p, { status: 'CLOSED', closedByUserId: actorId, closedAt: sql`clock_timestamp()` }, INVENTORY_EVENT.GL_PERIOD_CLOSED, actorId);
    });
    return periodOut(row);
  });

  // closed_by_user_id is kept, as in Python
  app.post('/periods/:id/reopen', { ...admin, schema: { params: periodParams } }, async (req) => {
    const actorId = signedIn(req).id;
    const row = await db.transaction(async (tx) => {
      const p = await periodUnderLock(tx, req.params.id);
      if (await fiscalYearClosed(tx, p.year)) throw new HttpError(409, `Fiscal year ${p.year} is closed.`);
      return setStatus(tx, p, { status: 'OPEN', closedAt: null }, INVENTORY_EVENT.GL_PERIOD_REOPENED, actorId);
    });
    return periodOut(row);
  });

  app.get('/periods/close-readiness', { ...accounting, schema: { querystring: readinessQuery } }, async (req) =>
    readSnapshot(db, (tx) => closeReadiness(tx, req.query.year, req.query.period_no)),
  );

  app.get('/periods/year-close-preview', { ...accounting, schema: { querystring: yearQuery } }, async (req) =>
    readSnapshot(db, (tx) => yearClosePreview(tx, req.query.year)),
  );

  app.post('/periods/close-year', { ...admin, schema: { body: closeYearBody } }, async (req) => {
    const actorId = signedIn(req).id;
    const { entry, openedPeriods } = await db.transaction((tx) => closeYear(tx, req.body.year, actorId));
    return { entry_id: entry.entry.id, entry_no: entry.entry.entryNo, opened_periods: openedPeriods };
  });
};
