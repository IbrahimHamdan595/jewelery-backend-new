import { and, count, desc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { textField } from '../../core/fields.js';
import { HttpError } from '../../core/http-errors.js';
import { newId } from '../../core/ids.js';
import { INVENTORY_EVENT, appendInventoryEvent } from '../../core/inventory-ledger.js';
import { parseKarat } from '../../core/karat.js';
import { Dec, roundHalfEven } from '../../core/money.js';
import { readSnapshot, type Db } from '../../db/client.js';
import { goldLots } from '../../db/schema.js';
import { signedIn, type AuthHooks } from '../../plugins/auth.js';
import { pageOffset, queryBool, queryInt } from '../query.js';
import { API_LOT_SOURCES, lotCreateBody, lotOut, lotParams, lotUpdateBody, parseLotSource } from './schemas.js';

const NOT_FOUND = 'Lot not found';

const listQuery = z.object({
  karat: textField.default(''),
  source: textField.default(''),
  include_depleted: queryBool(false),
  page: queryInt(1, 1),
  page_size: queryInt(20, 1, 200),
});

export const lotRoutes: FastifyPluginAsyncZod<{ db: Db; auth: AuthHooks }> = async (app, { db, auth }) => {
  const admin = { preValidation: auth.requireAdmin };

  app.get('/', { prefixTrailingSlash: 'no-slash', ...admin, schema: { querystring: listQuery } }, async (req) => {
    const { karat, source, include_depleted, page, page_size } = req.query;
    const where = and(
      include_depleted ? undefined : eq(goldLots.isDepleted, false),
      karat ? eq(goldLots.karat, parseKarat(karat)) : undefined,
      source ? eq(goldLots.source, parseLotSource(source)) : undefined,
    );
    const [total, rows] = await readSnapshot(db, async (tx) => [
      (await tx.select({ n: count() }).from(goldLots).where(where))[0]?.n ?? 0,
      await tx.select().from(goldLots).where(where).orderBy(desc(goldLots.acquiredAt), desc(goldLots.id)).limit(page_size).offset(pageOffset(page, page_size)),
    ] as const);
    return { items: rows.map(lotOut), total, page, page_size };
  });

  app.get('/totals', { ...admin }, async () => {
    const rows = await db
      .select({
        karat: goldLots.karat,
        remaining: sql<string>`sum(${goldLots.weightRemainingGrams})`,
        original: sql<string>`sum(${goldLots.weightGrams})`,
        n: count(),
        cost: sql<string | null>`sum(${goldLots.costBasisUsd} * ${goldLots.weightRemainingGrams} / NULLIF(${goldLots.weightGrams}, 0))`,
      })
      .from(goldLots)
      .where(eq(goldLots.isDepleted, false))
      .groupBy(goldLots.karat)
      .orderBy(goldLots.karat);
    const grand = rows.reduce((acc, r) => acc.plus(r.remaining), new Dec(0));
    return {
      by_karat: rows.map((r) => ({
        karat: r.karat,
        total_remaining_grams: r.remaining,
        total_original_grams: r.original,
        lot_count: r.n,
        cost_basis_remaining_usd: roundHalfEven(r.cost ?? '0', 2).toFixed(2),
      })),
      grand_total_remaining_grams: rows.length === 0 ? '0' : grand.toFixed(3),
    };
  });

  app.get('/:id', { ...admin, schema: { params: lotParams } }, async (req) => {
    const [row] = await db.select().from(goldLots).where(eq(goldLots.id, req.params.id));
    if (!row) throw new HttpError(404, NOT_FOUND);
    return lotOut(row);
  });

  app.post('/', { prefixTrailingSlash: 'no-slash', ...admin, schema: { body: lotCreateBody } }, async (req, reply) => {
    const b = req.body;
    const karat = parseKarat(b.karat);
    const source = parseLotSource(b.source);
    if (!API_LOT_SOURCES.includes(source)) {
      throw new HttpError(422, `Source '${source}' cannot be created via this endpoint; use the buyback / supplier purchase / melt endpoints (Phases 3–6).`);
    }
    const actorId = signedIn(req).id;
    const created = await db.transaction(async (tx) => {
      const [row] = await tx
        .insert(goldLots)
        .values({
          id: newId(),
          karat,
          weightGrams: b.weight_grams,
          weightRemainingGrams: b.weight_grams,
          source,
          costBasisUsd: b.cost_basis_usd,
          ...(b.acquired_at ? { acquiredAt: b.acquired_at } : {}),
          notes: b.notes ?? null,
          isDepleted: false,
        })
        .returning();
      if (!row) throw new Error('lot not inserted');
      await appendInventoryEvent(tx, {
        eventType: INVENTORY_EVENT.LOT_CREATED,
        actorUserId: actorId,
        refType: 'gold_lot',
        refId: row.id,
        payload: { karat: row.karat, weight_grams: row.weightGrams, source: row.source, cost_basis_usd: row.costBasisUsd },
      });
      return row;
    });
    return reply.code(201).send(lotOut(created));
  });

  app.patch('/:id', { ...admin, schema: { params: lotParams, body: lotUpdateBody } }, async (req) => {
    const { id } = req.params;
    const { notes } = req.body;
    return db.transaction(async (tx) => {
      // NO KEY UPDATE: an edit, not a delete; later ledger rows may reference this lot
      const q = tx.select().from(goldLots).where(eq(goldLots.id, id));
      const [row] = await (notes === undefined ? q : q.for('no key update'));
      if (!row) throw new HttpError(404, NOT_FOUND);
      if (notes === undefined || notes === row.notes) return lotOut(row);
      const [updated] = await tx.update(goldLots).set({ notes, updatedAt: sql`now()` }).where(eq(goldLots.id, id)).returning();
      return lotOut(updated ?? row);
    });
  });
};
