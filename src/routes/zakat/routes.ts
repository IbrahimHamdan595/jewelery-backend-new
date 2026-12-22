import { and, count, desc, eq, gte, lte } from 'drizzle-orm';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { Config } from '../../config.js';
import { currentRate, readRateRow } from '../../core/gold-rate.js';
import { HttpError } from '../../core/http-errors.js';
import { newId } from '../../core/ids.js';
import { INVENTORY_EVENT, appendInventoryEvent } from '../../core/inventory-ledger.js';
import { getSettings } from '../../core/settings.js';
import {
  ZAKAT_NO_RATE_DETAIL, assertSnapshotFits, holdingRows, snapshotOut, snapshotValues, zakatHash, zakatHoldings, zakatSummary, type ZakatSummary,
} from '../../core/zakat.js';
import { readSnapshot, type Db, type Tx } from '../../db/client.js';
import { zakatSnapshots as zs } from '../../db/schema.js';
import { signedIn, type AuthHooks } from '../../plugins/auth.js';
import { pageOffset } from '../query.js';
import { snapshotCreateBody, snapshotListQuery, snapshotParams } from './schemas.js';

/** Python's compute_zakat_summary: the rate first (no rate → 503 before anything else), then the nisab, then the holdings. */
async function liveSummary(tx: Tx, gold: Config['gold']): Promise<ZakatSummary> {
  const row = await readRateRow(tx);
  if (!row) throw new HttpError(503, ZAKAT_NO_RATE_DETAIL);
  const rate = currentRate(row, gold);
  const settings = await getSettings(tx);
  if (!settings) throw new Error('settings row missing; run the seed'); // Python's scalar_one: a 500
  return zakatSummary(zakatHoldings(await holdingRows(tx)), rate, settings.nisabGrams);
}

export const zakatRoutes: FastifyPluginAsyncZod<{ db: Db; auth: AuthHooks; gold: Config['gold'] }> = async (app, { db, auth, gold }) => {
  const admin = { preValidation: auth.requireAdmin };

  // FastAPI serves "/api/zakat" only, not the form with a trailing slash
  app.get('/', { prefixTrailingSlash: 'no-slash', ...admin }, async () => readSnapshot(db, (tx) => liveSummary(tx, gold)));

  // Read committed, not a snapshot: appendInventoryEvent re-reads the chain head under its lock, which a repeatable-read
  // transaction cannot do after a concurrent append (40001). Duplicates per assessment_date are allowed, as Python.
  app.post('/snapshots', { ...admin, schema: { body: snapshotCreateBody } }, async (req, reply) => {
    const actor = signedIn(req).id;
    const row = await db.transaction(async (tx) => {
      const values = snapshotValues(req.body.assessment_date, await liveSummary(tx, gold));
      assertSnapshotFits(values);
      const integrityHash = zakatHash(values);
      const [inserted] = await tx.insert(zs).values({ id: newId(), takenByUserId: actor, notes: req.body.notes, ...values, integrityHash }).returning();
      if (!inserted) throw new Error('zakat snapshot not inserted');
      await appendInventoryEvent(tx, {
        eventType: INVENTORY_EVENT.ZAKAT_SNAPSHOT_CREATED,
        actorUserId: actor,
        refType: 'zakat_snapshot',
        refId: inserted.id,
        payload: {
          assessment_date: values.assessmentDate,
          total_au_grams: values.totalAuGrams,
          zakat_au_grams: values.zakatAuGrams,
          zakat_value_usd: values.zakatValueUsd,
          gold_rate_24k: values.goldRate24KUsdPerGram,
          gold_rate_source: values.goldRateSource,
          integrity_hash: integrityHash,
        },
      });
      return inserted;
    });
    return reply.code(201).send(snapshotOut(row));
  });

  app.get('/snapshots', { ...admin, schema: { querystring: snapshotListQuery } }, async (req) => {
    const q = req.query;
    const where = and(q.from_date ? gte(zs.assessmentDate, q.from_date) : undefined, q.to_date ? lte(zs.assessmentDate, q.to_date) : undefined);
    return readSnapshot(db, async (tx) => {
      const [total] = await tx.select({ n: count() }).from(zs).where(where);
      const rows = await tx
        .select()
        .from(zs)
        .where(where)
        .orderBy(desc(zs.takenAt), desc(zs.id))
        .limit(q.page_size)
        .offset(pageOffset(q.page, q.page_size));
      return { items: rows.map(snapshotOut), total: total?.n ?? 0 };
    });
  });

  app.get('/snapshots/:id', { ...admin, schema: { params: snapshotParams } }, async (req) => {
    const [row] = await db.select().from(zs).where(eq(zs.id, req.params.id));
    if (!row) throw new HttpError(404, 'Snapshot not found');
    return snapshotOut(row);
  });
};
