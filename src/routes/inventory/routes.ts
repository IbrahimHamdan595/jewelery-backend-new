import { sql } from 'drizzle-orm';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { Db } from '../../db/client.js';
import { z } from 'zod';
import type { Notify } from '../../core/notify.js';
import { supplierDriftAlert, supplierDrifts, unitDriftAlert, unitDrifts } from '../../core/reconcile.js';
import type { AuthHooks } from '../../plugins/auth.js';
import { queryBool } from '../query.js';

// Coins, then bars, then products, each by code; k only orders the groups
const ALERTS_SQL = sql`
  SELECT 'COIN' AS kind, id, code, name_en, on_hand_qty, min_stock_qty, 1 AS k FROM coin_types
   WHERE is_active AND min_stock_qty IS NOT NULL AND on_hand_qty <= min_stock_qty
  UNION ALL
  SELECT 'OUNCE', id, code, name_en, on_hand_qty, min_stock_qty, 2 FROM ounce_types
   WHERE is_active AND min_stock_qty IS NOT NULL AND on_hand_qty <= min_stock_qty
  UNION ALL
  SELECT 'PRODUCT', id, code, name_en, on_hand_qty, min_stock_qty, 3 FROM products
   WHERE is_active AND min_stock_qty IS NOT NULL AND on_hand_qty <= min_stock_qty AND status NOT IN ('MELTED', 'INACTIVE')
  ORDER BY k, code`;

type AlertRow = { kind: string; id: string; code: string; name_en: string; on_hand_qty: number; min_stock_qty: number; k: number };

export const inventoryRoutes: FastifyPluginAsyncZod<{ db: Db; auth: AuthHooks; notify: Notify }> = async (app, { db, auth, notify }) => {
  app.get('/alerts', { preValidation: auth.requireAdmin }, async () => {
    const { rows } = await db.execute<AlertRow>(ALERTS_SQL);
    return { below_threshold: rows.map((r) => ({ kind: r.kind, id: r.id, code: r.code, name_en: r.name_en, on_hand_qty: r.on_hand_qty, min_stock_qty: r.min_stock_qty })), total: rows.length };
  });

  // both reports are one statement (one snapshot); like Python, alert=true with a blank webhook still reads discord_alerted true
  const reconcile = { preValidation: auth.requireAdmin, schema: { querystring: z.object({ alert: queryBool(false) }) } };
  app.get('/reconcile', reconcile, async (req) => {
    const drifts = await supplierDrifts(db);
    const alerted = req.query.alert && drifts.length > 0;
    if (alerted) notify.alert(supplierDriftAlert(drifts));
    return { supplier_balance_drifts: drifts, drift_count: drifts.length, discord_alerted: alerted };
  });
  app.get('/reconcile-units', reconcile, async (req) => {
    const drifts = await unitDrifts(db);
    const alerted = req.query.alert && drifts.length > 0;
    if (alerted) notify.alert(unitDriftAlert(drifts));
    return { unit_drifts: drifts, drift_count: drifts.length, discord_alerted: alerted };
  });
};
