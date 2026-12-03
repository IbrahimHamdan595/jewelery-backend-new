import { and, count, desc, eq, gte, lte, type SQL } from 'drizzle-orm';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { verifyAuthAuditChain } from '../../core/auth-audit.js';
import { isoformat } from '../../core/datetime-out.js';
import { textField } from '../../core/fields.js';
import { pydanticParams } from '../../core/http-errors.js';
import type { Db } from '../../db/client.js';
import { authAuditLog } from '../../db/schema.js';
import type { AuthHooks } from '../../plugins/auth.js';

// shortcut: the two query parsers live here while this is the only paged, dated route; move them to routes/query.ts with the next one

type Complaint = { type: string; message: string; ctx?: Record<string, unknown> };

/** Pydantic's complaint about a query integer, or null when it is fine. */
function intComplaint(raw: string, ge: number, le: number): Complaint | null {
  if (!/^[+-]?\d+$/.test(raw)) return { type: 'int_parsing', message: 'Input should be a valid integer, unable to parse string as an integer' };
  const n = Number(raw);
  if (n < ge) return { type: 'greater_than_equal', message: `Input should be greater than or equal to ${ge}`, ctx: { ge } };
  if (n > le) return { type: 'less_than_equal', message: `Input should be less than or equal to ${le}`, ctx: { le } };
  return null;
}

/** FastAPI's Query(fallback, ge=…, le=…) for an int. */
function queryInt(fallback: number, ge: number, le = Number.POSITIVE_INFINITY) {
  return z
    .string()
    .optional()
    .transform((raw, ctx) => {
      if (raw === undefined) return fallback;
      const c = intComplaint(raw, ge, le);
      if (!c) return Number(raw);
      ctx.addIssue({ code: 'custom', message: c.message, params: pydanticParams(c.type, c.ctx) });
      return z.NEVER;
    });
}

const DATETIME = /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?)(Z|[+-]\d{2}:\d{2})?)?$/i;

/** An ISO date or date-time as text Postgres reads as one instant (no zone means UTC), or null. */
function queryInstant(raw: string): string | null {
  const m = DATETIME.exec(raw);
  if (!m) return null;
  const date = m[1] ?? '';
  const iso = `${date}T${m[2] ?? '00:00:00'}${(m[3] ?? 'Z').toUpperCase()}`;
  // Date.parse rolls 2026-02-30 over into March, so the calendar date must come back as given
  const real = !Number.isNaN(Date.parse(iso)) && new Date(`${date}T00:00:00Z`).toISOString().startsWith(date);
  return real ? iso : null;
}

const queryDatetime = z
  .string()
  .optional()
  .transform((raw, ctx) => {
    if (raw === undefined) return undefined;
    const instant = queryInstant(raw);
    if (instant) return instant;
    ctx.addIssue({
      code: 'custom',
      message: 'Input should be a valid datetime or date, invalid datetime',
      params: pydanticParams('datetime_from_date_parsing', { error: 'invalid datetime' }),
    });
    return z.NEVER;
  });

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
  // a page far past the end is empty, not an OFFSET overflow
  const offset = Math.min((q.page - 1) * q.page_size, Number.MAX_SAFE_INTEGER);
  return db.transaction(
    async (tx) => {
      const [total] = await tx.select({ n: count() }).from(t).where(where);
      // stamps strictly increase, so ties do not happen; id only keeps the order total (and uses the (occurred_at, id) index)
      const rows = await tx.select().from(t).where(where).orderBy(desc(t.occurredAt), desc(t.id)).limit(q.page_size).offset(offset);
      return { items: rows.map(itemOut), total: total?.n ?? 0, page: q.page, page_size: q.page_size };
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' },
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
