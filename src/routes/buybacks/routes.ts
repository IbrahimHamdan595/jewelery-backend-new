import { and, count, desc, eq, gte, isNull, lt } from 'drizzle-orm';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { Config } from '../../config.js';
import { assertRateDrift, buybackPrice } from '../../core/buyback-price.js';
import { createBuyback, type BuybackKind, type BuybackRow } from '../../core/buybacks.js';
import { parseCalendarFilter, type UtcRange } from '../../core/daterange.js';
import { HttpError } from '../../core/http-errors.js';
import { parseChoice } from '../../core/fields.js';
import { assertRateAcceptable } from '../../core/gold-guard.js';
import { currentRate, type RateCache } from '../../core/gold-rate.js';
import { parseKarat } from '../../core/karat.js';
import { money } from '../../core/money.js';
import { buybackReceipt, buybackReceiptRow } from '../../core/receipt.js';
import { getSettings, type SettingsRow } from '../../core/settings.js';
import { readSnapshot, type Db, type Tx } from '../../db/client.js';
import { buybackkindEnum, walkinBuybacks as t } from '../../db/schema.js';
import { seesCost, signedIn, type AuthHooks } from '../../plugins/auth.js';
import { pageOffset } from '../query.js';
import { buybackBody, buybackOut, buybackParams, listQuery, quoteQuery } from './schemas.js';

type Page = { kind: BuybackKind | null; pending?: boolean; cashier_id: string; range: UtcRange | null; page: number; page_size: number };

const filters = (q: Page) =>
  and(
    q.kind ? eq(t.kind, q.kind) : undefined,
    q.pending ? and(eq(t.kind, 'USED_PRODUCT'), isNull(t.productId), isNull(t.resultLotId)) : undefined,
    q.cashier_id ? eq(t.cashierId, q.cashier_id) : undefined,
    q.range ? and(gte(t.occurredAt, q.range.start), lt(t.occurredAt, q.range.end)) : undefined,
  );

/**
 * The page statement, before it is awaited (the scale test EXPLAINs this one).
 * Python orders by occurred_at alone; id DESC makes two rows at one instant page stably.
 */
// shortcut: OFFSET paging; the admin screen reads the newest 50 only. Switch to keyset if a client pages deep.
export const buybackPage = (tx: Tx | Db, q: Page) =>
  tx.select().from(t).where(filters(q)).orderBy(desc(t.occurredAt), desc(t.id)).limit(q.page_size).offset(pageOffset(q.page, q.page_size));

// The margin is confidential: the counter reads a buyback, and its quote, without it.
const outFor = (role: string) => (r: BuybackRow) =>
  seesCost(role) ? buybackOut(r) : { ...buybackOut(r), buyback_margin_mode: null, buyback_margin_value: null };

export const buybackRoutes: FastifyPluginAsyncZod<{ db: Db; auth: AuthHooks; rates: RateCache; gold: Config['gold'] }> = async (
  app,
  { db, auth, rates, gold },
) => {
  const settingsOf = async (): Promise<SettingsRow> => {
    const cfg = await getSettings(db);
    if (!cfg) throw new Error('settings row missing; run the seed'); // Python's 500
    return cfg;
  };

  // Python's order: settings, then the rate (no rate → 503), then the karat, then the price
  app.get('/quote', { preValidation: auth.denySales, schema: { querystring: quoteQuery } }, async (req) => {
    const q = req.query;
    const cfg = await settingsOf();
    const rate = currentRate(await rates.get(), gold);
    const karat = parseKarat(q.karat);
    const marginMode = q.margin_mode || cfg.defaultBuybackMarginMode;
    const marginValue = q.margin_value ?? cfg.defaultBuybackMarginValue;
    const shown = seesCost(signedIn(req).role);
    const priced = buybackPrice({ rate24k: rate.rate24k, karat, weightGrams: q.weight_grams, marginMode, marginValue });
    return {
      rate_24k: money(rate.rate24k),
      rate_source: rate.source,
      rate_is_stale: rate.isStale,
      karat,
      purity_rate: priced.purityRate,
      weight_grams: q.weight_grams,
      margin_mode: shown ? marginMode : null,
      margin_value: shown ? marginValue : null,
      effective_rate_per_gram: priced.effectiveRatePerGram,
      buy_price: priced.buyPrice,
    };
  });

  // Python's order: kind, then the calendar filter
  app.get('/', { prefixTrailingSlash: 'no-slash', preValidation: auth.denySales, schema: { querystring: listQuery } }, async (req) => {
    const { kind, status, cashier_id, granularity, date, page, page_size } = req.query;
    const q: Page = {
      kind: kind ? parseChoice(buybackkindEnum.enumValues, kind, `Invalid kind '${kind}'`) : null,
      pending: status ? parseChoice(['pending'], status, `Invalid status '${status}'`) === 'pending' : false,
      cashier_id,
      range: parseCalendarFilter(granularity, date),
      page,
      page_size,
    };
    return readSnapshot(db, async (tx) => {
      const [total] = await tx.select({ n: count() }).from(t).where(filters(q));
      const rows = await buybackPage(tx, q);
      return { items: rows.map(outFor(signedIn(req).role)), total: total?.n ?? 0, page, page_size };
    });
  });

  const notFound = () => new HttpError(404, 'Buyback not found');

  app.get('/:id', { preValidation: auth.denySales, schema: { params: buybackParams } }, async (req) => {
    const [row] = await db.select().from(t).where(eq(t.id, req.params.id));
    if (!row) throw notFound();
    return outFor(signedIn(req).role)(row);
  });

  // [SCALE] 3: two statements, the row with its names, then the settings
  app.get('/:id/receipt', { preValidation: auth.denySales, schema: { params: buybackParams } }, async (req) => {
    const row = await buybackReceiptRow(db, req.params.id);
    if (!row) throw notFound();
    return buybackReceipt(row, await settingsOf());
  });

  // Python's order: the kind, settings, the rate (none → 503), the stale-rate guard and the drift (409s before any write), then one transaction
  app.post('/', { prefixTrailingSlash: 'no-slash', preValidation: auth.denySales, schema: { body: buybackBody } }, async (req, reply) => {
    const b = req.body;
    const kind = parseChoice(buybackkindEnum.enumValues, b.kind, `Invalid kind '${b.kind}'`);
    const settings = await settingsOf();
    const rate = currentRate(await rates.get(), gold);
    assertRateAcceptable(rate, b.stale_rate_ack);
    if (b.expected_rate !== null) assertRateDrift(rate.rate24k, b.expected_rate, settings.buybackRateDriftPctMax);
    const row = await db.transaction((tx) => createBuyback(tx, { ...b, kind }, { actorId: signedIn(req).id, rate, settings }));
    return reply.code(201).send(outFor(signedIn(req).role)(row));
  });
};
