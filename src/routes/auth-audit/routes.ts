import { and, count, desc, eq, gte, lte, type SQL } from 'drizzle-orm';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { verifyAuthAuditChain } from '../../core/auth-audit.js';
import { isoformat } from '../../core/datetime-out.js';
import { textField } from '../../core/fields.js';
import type { Db } from '../../db/client.js';
import { authAuditLog } from '../../db/schema.js';
import type { AuthHooks } from '../../plugins/auth.js';
import { pageOffset, queryDatetime, queryInt, readSnapshot } from '../query.js';

/** Python's list_auth_audit parameters, in its order (which is the order of the 422 items). */
const listQuery = z.object({
  event_type: textField.default(''),
  user_id: textField.default(''),
  claimed_email: textField.default('').transform((s) => s.trim().toLowerCase()), // stored lower-cased (A1)
  client_ip: textField.default(''),
  since: queryDatetime,
  until: queryDatetime,
  page: queryInt(1, 1),
  page_size: queryInt(50, 1, 200),
});
type ListQuery = z.output<typeof listQuery>;

const t = authAuditLog;

// an empty string means "any", as in Python
function filters(q: ListQuery): SQL | undefined {
  return and(
    q.event_type ? eq(t.eventType, q.event_type) : undefined,
    q.user_id ? eq(t.userId, q.user_id) : undefined,
    q.claimed_email ? eq(t.claimedEmail, q.claimed_email) : undefined,
    q.client_ip ? eq(t.clientIp, q.client_ip) : undefined,
    q.since ? gte(t.occurredAt, q.since) : undefined,
    q.until ? lte(t.occurredAt, q.until) : undefined,
  );
}

const itemOut = (r: typeof t.$inferSelect) => ({
  id: r.id,
  event_type: r.eventType,
  occurred_at: isoformat(r.occurredAt),
  user_id: r.userId,
  claimed_email: r.claimedEmail,
  client_ip: r.clientIp,
  user_agent: r.userAgent,
  detail: r.detail,
  retention_until_at: isoformat(r.retentionUntilAt),
  prev_hash: r.prevHash,
  entry_hash: r.entryHash,
});

/** Newest first, paged; the count and the page come from one snapshot. */
async function listAuthAudit(db: Db, q: ListQuery) {
  const where = filters(q);
  const offset = pageOffset(q.page, q.page_size);
  return readSnapshot(
    db,
    async (tx) => {
      const [total] = await tx.select({ n: count() }).from(t).where(where);
      // stamps strictly increase, so ties do not happen; id only keeps the order total (and uses the (occurred_at, id) index)
      const rows = await tx.select().from(t).where(where).orderBy(desc(t.occurredAt), desc(t.id)).limit(q.page_size).offset(offset);
      return { items: rows.map(itemOut), total: total?.n ?? 0, page: q.page, page_size: q.page_size };
    },
  );
}

export const authAuditRoutes: FastifyPluginAsyncZod<{ db: Db; auth: AuthHooks }> = async (app, { db, auth }) => {
  // FastAPI serves "/api/auth-audit" only, not the form with a trailing slash
  app.get(
    '/',
    { prefixTrailingSlash: 'no-slash', preValidation: auth.requireAdmin, schema: { querystring: listQuery } },
    async (req) => listAuthAudit(db, req.query),
  );
  app.get('/verify', { preValidation: auth.requireAdmin }, async () => verifyAuthAuditChain(db));
};
