import { and, desc, eq, gt, inArray, sql } from 'drizzle-orm';
import type { DbOrTx, Tx } from '../db/client.js';
import { authAuditLog, users } from '../db/schema.js';
import { appendAuthEvent, AUTH_EVENT, type AuditWho } from './auth-audit.js';

// Python's NEX-47 rule, read from auth_audit_log (no counter column, no lockout table). Keyed on the claimed email
// alone, so an address with no account is locked and answered exactly like a real one.
export const LOCKOUT_THRESHOLD = 10;
/** The failure window, for failed logins and for wrong current passwords. */
export const WINDOW_MS = 15 * 60_000;
const DURATION_MS = 15 * 60_000;
/** A session guessing its current password is ended on this many wrong ones within the window. */
export const CHANGE_PASSWORD_MAX_FAILURES = 5;
/** Says nothing about the account, the count or the time left. */
export const LOCKOUT_DETAIL = 'Too many failed login attempts. Try again later.';

const t = authAuditLog;
const before = (now: number, ms: number): string => new Date(now - ms).toISOString();

/**
 * The email's newest events of these types since `since`, newest first: one query on
 * (claimed_email, occurred_at), so the cost does not grow with history. No id tiebreak: stamps strictly increase
 * across instances, and adding one would force a sort the index cannot serve. Node writes claimed_email lower-cased (A1),
 * so equality is Python's lower() comparison and can use the index.
 */
export const lockoutQuery = (db: DbOrTx, email: string, events: string[], since: string, limit: number) =>
  db
    .select({ type: t.eventType })
    .from(t)
    .where(and(eq(t.claimedEmail, email), inArray(t.eventType, events), gt(t.occurredAt, since)))
    .orderBy(desc(t.occurredAt))
    .limit(limit);

/** True while a lock from the last 15 minutes holds and no unlock came after it (Python's rule): one indexed row. */
export async function isLocked(db: DbOrTx, email: string, now = Date.now()): Promise<boolean> {
  const [latest] = await lockoutQuery(db, email, [AUTH_EVENT.ACCOUNT_LOCKED, AUTH_EVENT.ACCOUNT_UNLOCKED], before(now, DURATION_MS), 1);
  return latest?.type === AUTH_EVENT.ACCOUNT_LOCKED;
}

/** Failed logins in the window since the email's last success, lock or unlock (the newest THRESHOLD events suffice). */
async function consecutiveFailures(tx: Tx, email: string, now: number): Promise<number> {
  const types = [AUTH_EVENT.LOGIN_FAILED, AUTH_EVENT.LOGIN_SUCCESS, AUTH_EVENT.ACCOUNT_LOCKED, AUTH_EVENT.ACCOUNT_UNLOCKED];
  const rows = await lockoutQuery(tx, email, types, before(now, WINDOW_MS), LOCKOUT_THRESHOLD);
  const reset = rows.findIndex((r) => r.type !== AUTH_EVENT.LOGIN_FAILED);
  return reset === -1 ? rows.length : reset;
}

/**
 * Audits a wrong password and locks the email on the tenth in a row. Inside the caller's transaction: the first
 * append takes the chain-head lock, so racing failures count one after another and only one of them is the tenth.
 */
export async function recordFailedLogin(tx: Tx, who: AuditWho & { claimedEmail: string }, now = Date.now()): Promise<void> {
  await appendAuthEvent(tx, { ...who, eventType: AUTH_EVENT.LOGIN_FAILED, userId: null, detail: 'invalid credentials' });
  if ((await consecutiveFailures(tx, who.claimedEmail, now)) < LOCKOUT_THRESHOLD) return;
  await appendAuthEvent(tx, {
    ...who,
    eventType: AUTH_EVENT.ACCOUNT_LOCKED,
    userId: null, // the same row whether or not the account exists
    detail: `${LOCKOUT_THRESHOLD} consecutive failed logins; locked for ${DURATION_MS / 60_000} minutes`,
  });
}

/**
 * An admin's unlock: the ACCOUNT_UNLOCKED row is the unlock (isLocked reads it), so it is never best-effort. Only the
 * auth chain head is locked. It names the target in user_id and claimed_email and the admin in detail.
 */
export async function recordUnlock(
  tx: Tx,
  user: { id: string; email: string },
  actorId: string,
  from: { clientIp: string | null; userAgent: string | null },
): Promise<void> {
  await appendAuthEvent(tx, { ...from, claimedEmail: user.email, eventType: AUTH_EVENT.ACCOUNT_UNLOCKED, userId: user.id, detail: `unlocked by admin ${actorId}` });
}

/**
 * A wrong current password on change-password, inside the route's own transaction, so the row lock it holds spans the write. Locks the user
 * row first (a no-op when held), as the success path does, so every failure for this email is written one at a time: the count read before
 * the head lock is exact, and the final detail is known before the one append. From the 5th failure in the window on
 * (no reset, so a stolen cookie cannot clear its own count) token_version is bumped and every session of the user ends.
 */
export async function recordChangePasswordFailure(tx: Tx, user: { id: string; email: string }, who: AuditWho, now = Date.now()): Promise<void> {
  await tx.select({ id: users.id }).from(users).where(eq(users.id, user.id)).for('no key update');
  const prior = await lockoutQuery(tx, user.email, [AUTH_EVENT.PASSWORD_CHANGE_FAILED], before(now, WINDOW_MS), CHANGE_PASSWORD_MAX_FAILURES - 1);
  const end = prior.length + 1 >= CHANGE_PASSWORD_MAX_FAILURES;
  const detail = end ? `session ended after ${CHANGE_PASSWORD_MAX_FAILURES} wrong current passwords` : 'wrong current password';
  await appendAuthEvent(tx, { ...who, claimedEmail: user.email, eventType: AUTH_EVENT.PASSWORD_CHANGE_FAILED, userId: user.id, detail });
  if (end) await tx.update(users).set({ tokenVersion: sql`${users.tokenVersion} + 1`, updatedAt: sql`now()` }).where(eq(users.id, user.id));
}
