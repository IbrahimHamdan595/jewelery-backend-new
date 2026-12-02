import rateLimit from '@fastify/rate-limit';
import { eq, sql } from 'drizzle-orm';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { Config } from '../../config.js';
import { appendAuthEvent, AUTH_EVENT, type AuditWho, type AuthEvent } from '../../core/auth-audit.js';
import { clientIp } from '../../core/client-ip.js';
import { HttpError, RateLimitedError } from '../../core/http-errors.js';
import type { Jwt } from '../../core/jwt.js';
import { isLocked, LOCKOUT_DETAIL, recordFailedLogin } from '../../core/login-lockout.js';
import { DUMMY_PASSWORD_HASH, hashPassword, verifyPassword } from '../../core/password.js';
import type { Db } from '../../db/client.js';
import { users } from '../../db/schema.js';
import { AUTH_COOKIE, signedIn, type AuthHooks, type User } from '../../plugins/auth.js';
import { changePasswordBody, loginBody, userOut } from './schemas.js';

export type AuthRoutesOptions = { db: Db; jwt: Jwt; config: Config; auth: AuthHooks };

// one bucket per client network: an IPv6 /64 is one client, ::ffff:a.b.c.d is a.b.c.d
const byIp = (req: FastifyRequest): string => rateLimit.normalizeIP(clientIp(req) ?? 'unknown');
const MAX_USER_AGENT = 512;
// A10: a stolen session guessing its own current password is limited per account, from whatever address
const byUser = (req: FastifyRequest): string => req.user?.id ?? byIp(req);

/** slowapi's "5/minute", answered as slowapi answers. The limiter runs in preHandler, after validation: slowapi only counts calls that reach the endpoint. */
const fivePerMinute = (keyGenerator: (req: FastifyRequest) => string) => ({
  max: 5,
  timeWindow: 60_000,
  keyGenerator,
  errorResponseBuilder: () => new RateLimitedError('5 per 1 minute'),
});

const who = (req: FastifyRequest, claimedEmail: string | null): AuditWho => ({
  claimedEmail,
  clientIp: clientIp(req),
  userAgent: req.headers['user-agent']?.slice(0, MAX_USER_AGENT) ?? null,
});

// Python's rule: an audit write that fails never changes the answer to a login or a logout; it is logged instead.
// The one exception is the failed-login count (see the login route): it is what the lockout reads, so it fails closed.
async function bestEffort(req: FastifyRequest, write: () => Promise<unknown>): Promise<void> {
  try {
    await write();
  } catch (err) {
    req.log.error({ err }, 'auth audit write failed');
  }
}

export const authRoutes: FastifyPluginAsyncZod<AuthRoutesOptions> = async (app, { db, jwt, config, auth }) => {
  const audit = (req: FastifyRequest, e: AuthEvent): Promise<void> =>
    bestEffort(req, () => db.transaction((tx) => appendAuthEvent(tx, e)));

  /** Python's login body, with the mz_token cookie set exactly as _set_auth_cookie sets it. */
  async function startSession(reply: FastifyReply, user: User) {
    const token = await jwt.issueToken(user);
    reply.setCookie(AUTH_COOKIE, token, {
      maxAge: config.jwt.expiresMinutes * 60,
      httpOnly: true,
      secure: config.cookieSecure,
      sameSite: config.cookieSameSite,
      path: '/',
    });
    return { access_token: token, token_type: 'bearer', user: userOut(user) };
  }

  // NEX-54: bcrypt runs for an unknown email too, against a dummy hash of the same cost, so the time taken does not tell which accounts exist
  async function checkPassword(email: string, password: string): Promise<User | null> {
    const [user] = await db.select().from(users).where(eq(users.email, email)); // A1: stored and looked up lower-cased
    const ok = await verifyPassword(password, user?.passwordHash ?? DUMMY_PASSWORD_HASH);
    return ok && user ? user : null;
  }

  app.post('/login', { schema: { body: loginBody }, config: { rateLimit: fivePerMinute(byIp) } }, async (req, reply) => {
    const { email, password } = req.body;
    const from = who(req, email);
    // before the account is looked up, on the claimed email alone: the same answer whether or not it exists
    if (await isLocked(db, email)) throw new HttpError(429, LOCKOUT_DETAIL);
    const user = await checkPassword(email, password);
    // a lock written while bcrypt ran (parallel attempts) is honoured before either answer
    if (await isLocked(db, email)) throw new HttpError(429, LOCKOUT_DETAIL);
    if (!user) {
      // Not bestEffort, unlike every other audit write: a count that cannot be written answers 500 so the outage shows.
      // That guess is still not counted (and a right password still signs in); the per-network rate limiter, which
      // fails closed, stays the bound on guessing.
      await db.transaction((tx) => recordFailedLogin(tx, { ...from, claimedEmail: email }));
      throw new HttpError(401, 'Invalid credentials');
    }
    if (!user.isActive) {
      await audit(req, { ...from, eventType: AUTH_EVENT.LOGIN_FAILED, userId: user.id, detail: 'account disabled' });
      throw new HttpError(403, 'Account disabled');
    }
    const session = await startSession(reply, user);
    await audit(req, { ...from, eventType: AUTH_EVENT.LOGIN_SUCCESS, userId: user.id });
    return session;
  });

  app.get('/me', { preValidation: auth.requireUser }, async (req) => userOut(signedIn(req)));

  app.post('/logout', async (req, reply) => {
    // A3: only a live session leaves a LOGOUT row, naming its user; anything else just loses the cookie.
    // As in Python, this ends this device's session only: token_version is not bumped.
    // the cookie is cleared whatever happens: a failed session lookup (database down) is logged, not answered
    const user = await auth.sessionUser(req).catch((err: unknown) => {
      req.log.error({ err }, 'logout session lookup failed');
      return null;
    });
    if (user) await audit(req, { ...who(req, null), eventType: AUTH_EVENT.LOGOUT, userId: user.id });
    // Starlette's delete_cookie: empty value, Max-Age=0, an Expires in the past, Path=/, SameSite=lax, no HttpOnly or Secure
    // Under SameSite=None a browser only replaces the cookie when the deletion carries the same attributes, Secure included.
    const none = config.cookieSameSite === 'none';
    reply.setCookie(AUTH_COOKIE, '', { path: '/', maxAge: 0, expires: new Date(0), sameSite: none ? 'none' : 'lax', secure: none });
    return reply.code(204).send();
  });

  app.post(
    '/change-password',
    { schema: { body: changePasswordBody }, preValidation: auth.requireUser, config: { rateLimit: fivePerMinute(byUser) } },
    async (req, reply) => {
      const user = signedIn(req);
      const { current_password, new_password } = req.body;
      const updated = await db.transaction(async (tx) => {
        // the hash is read here, locked, and not by the guard: two racing changes check against the same current hash in turn
        const [current] = await tx.select({ hash: users.passwordHash }).from(users).where(eq(users.id, user.id)).for('update');
        if (!current) throw new HttpError(401, 'User not found or inactive');
        if (!(await verifyPassword(current_password, current.hash))) throw new HttpError(400, 'Current password is incorrect');
        const passwordHash = await hashPassword(new_password); // over 72 bytes: PasswordTooLongError, answered 422
        // NEX-54: one increment ends every session issued so far, this one included; in SQL, so two changes racing both land
        const [row] = await tx
          .update(users)
          .set({ passwordHash, tokenVersion: sql`${users.tokenVersion} + 1`, updatedAt: sql`now()` })
          .where(eq(users.id, user.id))
          .returning();
        if (!row) throw new HttpError(401, 'User not found or inactive');
        await appendAuthEvent(tx, { ...who(req, row.email), eventType: AUTH_EVENT.PASSWORD_CHANGED, userId: row.id });
        return row;
      });
      // a fresh token for the new version: whoever changed their password stays signed in on this device
      return startSession(reply, updated);
    },
  );
};
