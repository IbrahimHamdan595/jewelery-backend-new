import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { HttpError } from '../../core/http-errors.js';
import { meltBuyback, meltProduct, undoMelt } from '../../core/melts.js';
import type { Db } from '../../db/client.js';
import { signedIn, type AuthHooks } from '../../plugins/auth.js';
import { meltBody, meltOut, undoBody, undoOut, undoParams } from './schemas.js';

export const meltRoutes: FastifyPluginAsyncZod<{ db: Db; auth: AuthHooks }> = async (app, { db, auth }) => {
  // Python's order: exactly one id (its truthiness: '' is absent), then I3's quantity rule, before any lock
  app.post('/', { prefixTrailingSlash: 'no-slash', preValidation: auth.requireAdmin, schema: { body: meltBody } }, async (req, reply) => {
    const b = req.body;
    if (!b.product_id === !b.walkin_buyback_id) throw new HttpError(422, 'Provide exactly one of product_id or walkin_buyback_id');
    if (!b.product_id && b.quantity !== null && b.quantity !== 1) throw new HttpError(422, 'Only a product melt takes a quantity.');
    const m = {
      productId: b.product_id, buybackId: b.walkin_buyback_id, quantity: b.quantity ?? undefined,
      overrideWeightGrams: b.override_weight_grams, overrideKarat: b.override_karat, notes: b.notes, label: b.lot_label, actorId: signedIn(req).id,
    };
    const r = await db.transaction((tx) => (b.product_id ? meltProduct(tx, m) : meltBuyback(tx, m)));
    return reply.code(201).send(meltOut(r));
  });

  // owner decision 2a: 200, one transaction
  app.post('/:lotId/undo', { preValidation: auth.requireAdmin, schema: { params: undoParams, body: undoBody } }, async (req) => {
    const r = await db.transaction((tx) => undoMelt(tx, { lotId: req.params.lotId, reason: req.body.reason, actorId: signedIn(req).id }));
    return undoOut(r);
  });
};
