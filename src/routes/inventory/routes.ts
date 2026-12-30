import { sql } from 'drizzle-orm';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { Db } from '../../db/client.js';
import { z } from 'zod';
import type { Notify } from '../../core/notify.js';
import { ownedStock } from '../../core/pending-stock.js';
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

// Every piece the shop owns (on hand or held by a PENDING order), by karat: the item-level rows behind zakat's HOLDINGS_SQL
// (same filters, so the sums agree).
// k orders the sources as the screen shows them; a product's group is its category, or the saved category its free text
// names exactly (older products carry only the text; name_en is unique, so no row doubles), or the bare text.
const HOLDINGS_SQL = sql`
  SELECT 'products' AS source, p.karat, coalesce(c.name_en, nullif(p.category, '')) AS group_en, c.name_ar AS group_ar,
         p.id, p.code, p.name_en, p.name_ar, p.owned_qty AS qty, (p.weight_grams * p.owned_qty)::numeric(14, 3) AS grams, 1 AS k
    FROM ${ownedStock('products')} p
    LEFT JOIN categories c ON c.id = p.category_id OR (p.category_id IS NULL AND c.name_en = p.category)
   WHERE p.owned_qty > 0
  UNION ALL
  SELECT 'coins', karat, NULL, NULL, id, code, name_en, name_ar, owned_qty, (weight_grams * owned_qty)::numeric(14, 3), 2
    FROM ${ownedStock('coin_types')} t WHERE owned_qty > 0
  UNION ALL
  SELECT 'ounces', karat, NULL, NULL, id, code, name_en, name_ar, owned_qty, (weight_grams * owned_qty)::numeric(14, 3), 3
    FROM ${ownedStock('ounce_types')} t WHERE owned_qty > 0
  UNION ALL
  SELECT 'lots', karat, NULL, NULL, id, NULL, label, NULL, NULL, weight_remaining_grams::numeric(14, 3), 4
    FROM gold_lots WHERE NOT is_depleted
  UNION ALL
  SELECT 'used', karat, NULL, NULL, id, NULL, seller_name, NULL, coalesce(quantity, 1), weight_grams::numeric(14, 3), 5
    FROM walkin_buybacks
   WHERE kind = 'USED_PRODUCT' AND product_id IS NULL AND result_lot_id IS NULL AND weight_grams IS NOT NULL AND karat IS NOT NULL
  ORDER BY karat, k, group_en NULLS LAST, name_en NULLS LAST, code`;

type HoldingRow = {
  source: string; karat: string; group_en: string | null; group_ar: string | null; id: string; code: string | null;
  name_en: string | null; name_ar: string | null; qty: number | null; grams: string;
};

type AlertRow = { kind: string; id: string; code: string; name_en: string; on_hand_qty: number; min_stock_qty: number; k: number };

export const inventoryRoutes: FastifyPluginAsyncZod<{ db: Db; auth: AuthHooks; notify: Notify }> = async (app, { db, auth, notify }) => {
  app.get('/alerts', { preValidation: auth.requireAdmin }, async () => {
    const { rows } = await db.execute<AlertRow>(ALERTS_SQL);
    return { below_threshold: rows.map((r) => ({ kind: r.kind, id: r.id, code: r.code, name_en: r.name_en, on_hand_qty: r.on_hand_qty, min_stock_qty: r.min_stock_qty })), total: rows.length };
  });

  app.get('/holdings', { preValidation: auth.requireAdmin }, async () => {
    const { rows } = await db.execute<HoldingRow>(HOLDINGS_SQL);
    return { items: rows.map((r) => ({ source: r.source, karat: r.karat, group_en: r.group_en, group_ar: r.group_ar, id: r.id, code: r.code, name_en: r.name_en, name_ar: r.name_ar, qty: r.qty, grams: r.grams })) };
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
