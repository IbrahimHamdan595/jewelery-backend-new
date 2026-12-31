import { and, count, desc, eq, gte, lte, type SQL } from 'drizzle-orm';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { pydanticJsonOrNull } from '../../core/datetime-out.js';
import { textField } from '../../core/fields.js';
import { inventoryChainReport } from '../../core/inventory-ledger.js';
import { ledgerLabels } from '../../core/ledger-labels.js';
import { readSnapshot, type Db, type Tx } from '../../db/client.js';
import { inventoryLedger as t } from '../../db/schema.js';
import type { AuthHooks } from '../../plugins/auth.js';
import { pageOffset, queryDatetime, queryInt } from '../query.js';

/** Python's list_ledger parameters, in its order (which is the order of the 422 items). */
const listQuery = z.object({
  event_type: textField.default(''),
  ref_type: textField.default(''),
  ref_id: textField.default(''),
  since: queryDatetime,
  until: queryDatetime,
  page: queryInt(1, 1),
  page_size: queryInt(50, 1, 200),
});
type ListQuery = z.output<typeof listQuery>;

// an empty string means "any", as in Python
const filters = (q: ListQuery): SQL | undefined =>
  and(
    q.event_type ? eq(t.eventType, q.event_type) : undefined,
    q.ref_type ? eq(t.refType, q.ref_type) : undefined,
    q.ref_id ? eq(t.refId, q.ref_id) : undefined,
    q.since ? gte(t.occurredAt, q.since) : undefined,
    q.until ? lte(t.occurredAt, q.until) : undefined,
  );

/**
 * The page statement, before it is awaited (the scale test EXPLAINs this one).
 * Stamps are unique and increase along the chain, so the order is total and walks ix_inventory_ledger_occurred_at backward.
 */
// shortcut: OFFSET paging; switch to keyset if the ledger passes ~1M rows.
// A ref_id filter without ref_type cannot use ix_inventory_ledger_ref (ref_type leads), so it scans; no index is added.
export const ledgerPage = (tx: Tx | Db, q: ListQuery) =>
  tx.select().from(t).where(filters(q)).orderBy(desc(t.occurredAt)).limit(q.page_size).offset(pageOffset(q.page, q.page_size));

type Labels = Awaited<ReturnType<typeof ledgerLabels>>;

/** LedgerEntryOut, in Python's field order, plus Node's actor_name and ref_label so the page shows names, not ids. */
const itemOut = (labels: Labels) => (r: typeof t.$inferSelect) => ({
  id: r.id,
  event_type: r.eventType,
  actor_user_id: r.actorUserId,
  actor_name: labels.actorName(r),
  occurred_at: pydanticJsonOrNull(r.occurredAt),
  ref_type: r.refType,
  ref_id: r.refId,
  ref_label: labels.refLabel(r),
  payload: r.payload,
  created_at: pydanticJsonOrNull(r.createdAt),
});

export const ledgerRoutes: FastifyPluginAsyncZod<{ db: Db; auth: AuthHooks }> = async (app, { db, auth }) => {
  // FastAPI serves "/api/ledger" only, not the form with a trailing slash
  app.get('/', { prefixTrailingSlash: 'no-slash', preValidation: auth.requireAdmin, schema: { querystring: listQuery } }, async (req) => {
    const q = req.query;
    return readSnapshot(db, async (tx) => {
      const [total] = await tx.select({ n: count() }).from(t).where(filters(q));
      const rows = await ledgerPage(tx, q);
      return { items: rows.map(itemOut(await ledgerLabels(tx, rows))), total: total?.n ?? 0, page: q.page, page_size: q.page_size };
    });
  });
  app.get('/verify', { preValidation: auth.requireAdmin }, async () => inventoryChainReport(db));
};
