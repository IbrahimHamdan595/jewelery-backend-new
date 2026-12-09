import { and, desc, eq } from 'drizzle-orm';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { adjustLot, adjustProductStock, adjustUnitStock, adjustmentOut, type AdjustmentReason } from '../../core/adjustments.js';
import { parseChoice } from '../../core/fields.js';
import { HttpError } from '../../core/http-errors.js';
import { Dec } from '../../core/money.js';
import type { Db } from '../../db/client.js';
import { adjustmentreasonEnum, adjustmenttargetEnum, manualAdjustments as t } from '../../db/schema.js';
import { signedIn, type AuthHooks } from '../../plugins/auth.js';
import { pageOffset } from '../query.js';
import { adjustmentBody, adjustmentListQuery } from './schemas.js';

const parseTarget = (raw: string) => parseChoice(adjustmenttargetEnum.enumValues, raw, `Invalid target_type '${raw}'`);
const parseReason = (raw: string): AdjustmentReason => parseChoice(adjustmentreasonEnum.enumValues, raw, `Invalid reason '${raw}'`);

export const adjustmentRoutes: FastifyPluginAsyncZod<{ db: Db; auth: AuthHooks }> = async (app, { db, auth }) => {
  const admin = { preValidation: auth.requireAdmin };

  app.post('/', { prefixTrailingSlash: 'no-slash', ...admin, schema: { body: adjustmentBody } }, async (req, reply) => {
    const b = req.body;
    // Python's order: target, reason, then the zero check
    const target = parseTarget(b.target_type);
    const reason = parseReason(b.reason);
    if (new Dec(b.delta).isZero()) throw new HttpError(422, 'delta must be non-zero');
    const a = { targetId: b.target_id, delta: b.delta, reason, notes: b.notes, actorId: signedIn(req).id };
    const adj = await db.transaction(async (tx) => {
      if (target === 'LOT') return (await adjustLot(tx, a)).adj;
      if (target === 'PRODUCT') return adjustProductStock(tx, a);
      return adjustUnitStock(tx, target, a);
    });
    return reply.code(201).send(adjustmentOut(adj));
  });

  app.get('/', { prefixTrailingSlash: 'no-slash', ...admin, schema: { querystring: adjustmentListQuery } }, async (req) => {
    const q = req.query;
    const where = and(q.target_type ? eq(t.targetType, parseTarget(q.target_type)) : undefined, q.target_id ? eq(t.targetId, q.target_id) : undefined);
    // shortcut: unfiltered list sorts the whole table; manual adjustments are a few hundred a year
    const rows = await db.select().from(t).where(where).orderBy(desc(t.occurredAt), desc(t.id)).limit(q.page_size).offset(pageOffset(q.page, q.page_size));
    return rows.map(adjustmentOut);
  });
};
