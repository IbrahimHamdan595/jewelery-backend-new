import type {} from '@fastify/cookie'; // types req.cookies
import { eq, getTableColumns } from 'drizzle-orm';
import type { FastifyRequest } from 'fastify';
import { HttpError } from '../core/http-errors.js';
import { InvalidTokenError, type Jwt } from '../core/jwt.js';
import type { Db } from '../db/client.js';
import { users } from '../db/schema.js';

export const AUTH_COOKIE = 'mz_token';
/** A user row without its password hash: the guard never reads it, so no route can leak it by accident. */
export type User = Omit<typeof users.$inferSelect, 'passwordHash'>;
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- destructured only to leave it out
const { passwordHash: _hash, ...USER_COLUMNS } = getTableColumns(users);

declare module 'fastify' {
  interface FastifyRequest {
    /** Set by requireUser / requireAdmin; null on routes without them. */
    user: User | null;
  }
}

/** FastAPI's HTTPBearer(auto_error=False): "Bearer <token>", the scheme in any case; anything else counts as no header. */
export function bearerToken(header: string | undefined): string | null {
  const space = header?.indexOf(' ') ?? -1;
  if (!header || space < 1) return null;
  const token = header.slice(space + 1).trim(); // FastAPI strips it
  return header.slice(0, space).toLowerCase() === 'bearer' && token ? token : null;
}

export type AuthHooks = {
  /** preValidation hook: 401 unless the request carries a live session; sets req.user. */
  requireUser(req: FastifyRequest): Promise<void>;
  /** preValidation hook: requireUser, then 403 unless the user is an ADMIN. */
  requireAdmin(req: FastifyRequest): Promise<void>;
  /** preValidation hook: requireUser, then 403 unless the user is an ADMIN or an ACCOUNTANT. */
  requireAccounting(req: FastifyRequest): Promise<void>;
  /** preValidation hook: requireUser, then 403 unless the user is an ADMIN or a CASHIER: who may take a customer's money. */
  requireCashier(req: FastifyRequest): Promise<void>;
  /** preValidation hook: requireUser, then 403 for showroom (SALES) staff; every other role keeps the access requireUser gave it. */
  denySales(req: FastifyRequest): Promise<void>;
  /** The session's user, or null when there is no live session. Never answers 401. */
  sessionUser(req: FastifyRequest): Promise<User | null>;
};

export function authHooks(db: Db, jwt: Jwt): AuthHooks {
  // Run as preValidation, so a 401 comes before a 422, as FastAPI resolves dependencies before the body
  async function currentUser(req: FastifyRequest): Promise<User> {
    const token = bearerToken(req.headers.authorization) ?? req.cookies[AUTH_COOKIE];
    if (!token) throw new HttpError(401, 'Not authenticated');
    const claims = await jwt.verifyToken(token).catch((e: unknown) => {
      throw e instanceof InvalidTokenError ? new HttpError(401, 'Invalid token') : e;
    });
    // re-read on every request, so disabling a user or bumping token_version takes effect at once
    const [user] = await db.select(USER_COLUMNS).from(users).where(eq(users.id, claims.sub));
    if (!user?.isActive) throw new HttpError(401, 'User not found or inactive');
    // NEX-54: a token is good only for the token_version it was issued under
    if (claims.ver !== user.tokenVersion) throw new HttpError(401, 'Session expired');
    return user;
  }
  return {
    async requireUser(req) {
      req.user = await currentUser(req);
    },
    async requireAdmin(req) {
      req.user = await currentUser(req);
      if (req.user.role !== 'ADMIN') throw new HttpError(403, 'Admin access required');
    },
    async requireAccounting(req) {
      req.user = await currentUser(req);
      if (req.user.role !== 'ADMIN' && req.user.role !== 'ACCOUNTANT') throw new HttpError(403, 'Accounting access required');
    },
    async requireCashier(req) {
      req.user = await currentUser(req);
      if (req.user.role !== 'ADMIN' && req.user.role !== 'CASHIER') throw new HttpError(403, 'Cashier access required');
    },
    async denySales(req) {
      req.user = await currentUser(req);
      if (req.user.role === 'SALES') throw new HttpError(403, 'Not available to showroom staff');
    },
    sessionUser: (req) =>
      currentUser(req).catch((e: unknown) => {
        if (e instanceof HttpError) return null;
        throw e;
      }),
  };
}

/** The user requireUser put on the request. */
/** The back office sees what a piece cost and its margin; the counter (CASHIER, SALES) sees only what it sells for. */
const SEES_COST = new Set(['ADMIN', 'ACCOUNTANT', 'MANAGER']);
export const seesCost = (role: string): boolean => SEES_COST.has(role);

export function signedIn(req: FastifyRequest): User {
  if (!req.user) throw new Error('requireUser must run before this handler');
  return req.user;
}
