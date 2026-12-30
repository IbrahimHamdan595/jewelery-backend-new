import { sql } from 'drizzle-orm';
import { z } from 'zod';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { Config } from '../../config.js';
import { shortTextField } from '../../core/fields.js';
import { currentRate, type RateCache } from '../../core/gold-rate.js';
import { HttpError } from '../../core/http-errors.js';
import { money } from '../../core/money.js';
import { priceProduct, type KaratMarkups, type PricedProduct } from '../../core/pricing.js';
import type { Db } from '../../db/client.js';
import { seesCost, signedIn, type AuthHooks } from '../../plugins/auth.js';

/** The hero photo's url, else the first photo's, else null (Python: `next(isHero) or photos[0]`). */
export function heroPhotoUrl(photos: unknown): string | null {
  if (!Array.isArray(photos)) return null;
  const list = photos as { url?: unknown; isHero?: unknown }[];
  const hero = list.find((p) => p?.isHero) ?? list[0];
  return typeof hero?.url === 'string' ? hero.url : null;
}

// [SCALE] one statement, one probe of products_code_key; the settings join is the singleton's primary key.
// Aliased in camelCase so a row is a PricedProduct and KaratMarkups as it stands (ruling 10).
export const LOOKUP_SQL = (code: string) => sql`
  SELECT p.id, p.code, p.name_en AS "nameEn", p.name_ar AS "nameAr", p.karat, p.weight_grams AS "weightGrams",
         p.margin_percent AS "marginPercent", p.making_charge AS "makingCharge", p.stone_value_usd AS "stoneValueUsd",
         p.on_hand_qty AS "onHandQty", p.photos,
         COALESCE(s.markup_k18, 0) AS "markupK18", COALESCE(s.markup_k21, 0) AS "markupK21", COALESCE(s.markup_k24, 0) AS "markupK24"
    FROM products p LEFT JOIN settings s ON s.id = 'singleton'
   WHERE p.code = ${code} AND p.is_active AND p.status = 'AVAILABLE'`;

type LookupRow = PricedProduct &
  KaratMarkups & { id: string; code: string; nameEn: string; nameAr: string; onHandQty: number; photos: unknown };

export const productLookupRoutes: FastifyPluginAsyncZod<{ db: Db; auth: AuthHooks; rates: RateCache; gold: Config['gold'] }> = async (
  app,
  { db, auth, rates, gold },
) => {
  app.get(
    '/lookup/:code',
    { preValidation: auth.requireUser, schema: { params: z.object({ code: shortTextField }) } },
    async (req) => {
      const { code } = req.params;
      const [{ rows }, rateRow] = await Promise.all([db.execute<LookupRow>(LOOKUP_SQL(code)), rates.get()]);
      const row = rows[0];
      if (!row) throw new HttpError(404, `Product '${code}' not available`);
      const rate = currentRate(rateRow, gold);
      const price = priceProduct(row, rate.rate24k, row);
      return {
        id: row.id,
        code: row.code,
        name_en: row.nameEn,
        name_ar: row.nameAr,
        karat: row.karat,
        weight_grams: row.weightGrams,
        margin_percent: seesCost(signedIn(req).role) ? row.marginPercent : null,
        making_charge: row.makingCharge,
        gold_rate_24k: money(rate.rate24k),
        purity_rate: price.purityRate,
        final_price: price.finalPrice,
        on_hand_qty: row.onHandQty,
        photo_url: heroPhotoUrl(row.photos),
      };
    },
  );
};
