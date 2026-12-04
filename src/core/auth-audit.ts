import { eq } from 'drizzle-orm';
import type { Db, Tx } from '../db/client.js';
import { authAuditChainHead, authAuditLog } from '../db/schema.js';
import type { CanonicalValue } from './canonical.js';
import { appendChainRow, type ChainStamp } from './chain-append.js';
import { chainReport, stampOrRaw, type ChainReport, type ChainRow } from './chain.js';
import { clientIp } from './client-ip.js';

/** Event names, as Python's constants; the read side filters on them. */
export const AUTH_EVENT = {
  LOGIN_SUCCESS: 'LOGIN_SUCCESS',
  LOGIN_FAILED: 'LOGIN_FAILED',
  LOGOUT: 'LOGOUT',
  PASSWORD_CHANGED: 'PASSWORD_CHANGED',
  ACCOUNT_LOCKED: 'ACCOUNT_LOCKED',
  ACCOUNT_UNLOCKED: 'ACCOUNT_UNLOCKED',
  PASSWORD_CHANGE_FAILED: 'PASSWORD_CHANGE_FAILED',
} as const;

/** Who and from where: the claimed email (unverified for a failure), the client address and its User-Agent. */
export type AuditWho = { claimedEmail: string | null; clientIp: string | null; userAgent: string | null };
const MAX_USER_AGENT = 512;

/** The one way a request becomes audit fields: the client address, and a User-Agent capped so a huge header cannot bloat a row (F4). */
export const who = (
  req: { ip: string; socket: { remoteAddress?: string }; headers: { 'user-agent'?: string | undefined } },
  claimedEmail: string | null,
): AuditWho => ({
  claimedEmail,
  clientIp: clientIp(req),
  userAgent: req.headers['user-agent']?.slice(0, MAX_USER_AGENT) ?? null,
});

export type AuthEvent = AuditWho & { eventType: string; userId: string | null; detail?: string | null };
type AuthFields = AuditWho & { eventType: string; userId: string | null; detail: string | null };

// 18 months (Python's AUTH_AUDIT_RETENTION_DAYS); stored on each row, nothing prunes yet
const RETENTION_MS = 540 * 86_400_000;

// Python's _AUTH_CHAINED_FIELDS (retention_until_at is not chained there either), hashed in Node's own format (design §7)
function chained(e: AuthFields, occurredAt: string): Record<string, CanonicalValue> {
  return {
    event_type: e.eventType,
    occurred_at: occurredAt,
    user_id: e.userId,
    claimed_email: e.claimedEmail,
    client_ip: e.clientIp,
    user_agent: e.userAgent,
    detail: e.detail,
  };
}

/** Appends one row. Locks auth_audit_chain_head and no other chain head: by house rule this head is locked on its own. */
export async function appendAuthEvent(tx: Tx, event: AuthEvent): Promise<ChainStamp> {
  const e: AuthFields = { ...event, detail: event.detail ?? null };
  return appendChainRow(
    tx,
    authAuditChainHead,
    (at) => chained(e, at),
    (s) =>
      tx.insert(authAuditLog).values({
        id: s.id,
        eventType: e.eventType,
        occurredAt: s.occurredAt,
        userId: e.userId,
        claimedEmail: e.claimedEmail,
        clientIp: e.clientIp,
        userAgent: e.userAgent,
        detail: e.detail,
        retentionUntilAt: new Date(Date.parse(s.occurredAt) + RETENTION_MS).toISOString(),
        prevHash: s.prevHash,
        entryHash: s.entryHash,
      }),
  );
}

const toChainRow = (r: typeof authAuditLog.$inferSelect): ChainRow => ({
  id: r.id,
  prevHash: r.prevHash,
  entryHash: r.entryHash,
  fields: chained(r, stampOrRaw(r.occurredAt)),
});

/** The whole chain checked by its links from one snapshot (D2); all rows in one query (G6). */
export async function verifyAuthAuditChain(db: Db): Promise<ChainReport> {
  // shortcut: loads every row into memory; fine to ~1M rows, stream by prev_hash index beyond that
  const { rows, heads } = await db.transaction(
    async (tx) => ({
      rows: await tx.select().from(authAuditLog).orderBy(authAuditLog.id),
      heads: await tx.select().from(authAuditChainHead).where(eq(authAuditChainHead.id, 1)),
    }),
    { isolationLevel: 'repeatable read', accessMode: 'read only' },
  );
  const head = heads[0];
  if (!head) throw new Error('auth_audit_chain_head row missing; run the seed');
  return chainReport(rows.map(toChainRow), { latestEntryHash: head.latestEntryHash, rowCount: head.rowCount });
}
