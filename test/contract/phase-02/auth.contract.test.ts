import { existsSync, readFileSync } from 'node:fs';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../../src/app.js';
import { newId } from '../../../src/core/ids.js';
import { hashPassword } from '../../../src/core/password.js';
import { users } from '../../../src/db/schema.js';
import { seedDatabase } from '../../../src/db/seed.js';
import { freshMinute, testConfig } from '../../helpers/app.js';
import { noContentType, nullInputs, replayRecording, type PlannedDifferences, type RecordedResponse, type Recording } from '../../helpers/contract.js';
import { createTestDatabase } from '../../helpers/db.js';

// The recording comes from tools/ref/run-ref.sh after `psql jewelry_ref -f tools/ref/reset-ref.sql` and a fresh start of
// the reference. Node gets the same three users and the reference's settings: cookies not Secure, SameSite=lax, 480
// minutes; TRUST_PROXY on, because Python always reads X-Forwarded-For.
const PASSWORD = 'Reference-Pass-2026';

const SESSION_COOKIE = { name: 'mz_token', value: '<masked>' as const, attributes: { httponly: true as const, 'max-age': '28800', path: '/', samesite: 'lax' } };

const L3 = 'L3: a wrong current password is recorded (Python writes nothing)';
type AuditItems = { items: Record<string, unknown>[]; total: number };

// exactly one item: the failed guess of step 29, newest-first right after the newest PASSWORD_CHANGED, with its claimed_email, client_ip and user_agent
const withChangeFailure = (r: RecordedResponse): RecordedResponse => {
  const body = r.body as AuditItems;
  const at = body.items.findIndex((i) => i.event_type === 'PASSWORD_CHANGED');
  const failed = { ...body.items[at], event_type: 'PASSWORD_CHANGE_FAILED', detail: 'wrong current password' };
  return { ...r, body: { ...body, total: body.total + 1, items: [...body.items.slice(0, at + 1), failed, ...body.items.slice(at + 1)] } };
};

const planned: PlannedDifferences = {
  logout: { why: 'a 204 carries no Content-Type in Node (Starlette labels the empty body application/json)', expect: noContentType },
  'logout-without-session': { why: 'a 204 carries no Content-Type in Node (Starlette labels the empty body application/json)', expect: noContentType },
  'login-empty-object': { why: '422 redaction: a missing field echoes its container in FastAPI, null in Node', expect: nullInputs },
  'login-password-not-a-string': { why: '422 redaction: a password is never echoed', expect: nullInputs },
  'change-password-too-short': { why: '422 redaction: a password is never echoed', expect: nullInputs },
  'audit-list': { why: L3, expect: withChangeFailure },
  'audit-verify': {
    why: L3,
    expect: (r) => {
      const b = r.body as { total_rows: number; head_row_count: number };
      return { ...r, body: { ...b, total_rows: b.total_rows + 1, head_row_count: b.head_row_count + 1 } };
    },
  },
  'audit-list-after-logouts': {
    why: `A3: a logout without a live session writes no row; a live one records its user. ${L3}`,
    expect: (recorded) => {
      const r = withChangeFailure(recorded);
      const body = r.body as { items: Record<string, unknown>[]; total: number };
      // newest first in the recording: LOGIN_SUCCESS, LOGOUT without a session, LOGOUT of the admin's own session, ...
      const [newest, , ownLogout, ...older] = body.items;
      return { ...r, body: { ...body, total: body.total - 1, items: [newest, { ...ownLogout, user_id: '<masked>' }, ...older] } };
    },
  },
  'login-mixed-case-email': {
    why: 'A1: emails are looked up lower-cased, so a capitalised address signs in',
    expect: () => ({
      status: 200,
      contentType: 'application/json',
      body: {
        access_token: '<masked>',
        token_type: 'bearer',
        user: { id: '<masked>', email: 'owner@example.com', name: 'Store Owner', role: 'ADMIN', is_active: true },
      },
      setCookies: [SESSION_COOKIE],
    }),
  },
};

// Differences the recording cannot show (the reference was run with one fixed setup, or never reaches the case); each is
// pinned by the named test, which must exist.
const NOT_IN_THE_RECORDING = [
  {
    why: "the rate limiter's window is aligned to the database clock minute and shared across instances (slowapi's window starts at the first hit and is per process); both allow up to 2x max across a window edge",
    pinnedBy: 'test/integration/core/rate-limit-store.test.ts',
  },
  {
    why: 'JWT config: JWT_SECRET may be unset when JWT_PRIVATE_KEY is set; JWT_EXPIRES_MINUTES < 1 is refused; an empty JWT_ACCEPT_HS256 means true',
    pinnedBy: 'test/unit/config.test.ts',
  },
  {
    why: '/auth-audit/verify total_rows on a broken chain is the full row count (Python: rows walked up to the break)',
    pinnedBy: 'test/integration/routes/auth-audit.test.ts',
  },
  {
    why: 'Tokens: exp is required; a token whose exp equals the current second is refused (python-jose accepts it); an RSA key under 2048 bits is refused at start',
    pinnedBy: 'test/unit/core/jwt.test.ts',
  },
  {
    why: 'Login email: special-use domains (.test, .local) are accepted (Python: 422); Zod is stricter than email-validator, so a@b.c and Unicode local parts get 422 where Python answers 401',
    pinnedBy: 'test/integration/routes/auth-hardening.test.ts',
  },
  {
    why: 'since/until: ISO date or date-time with Z or a ±HH:MM offset (no zone = UTC), one reason for every bad value; query integers are digits with an optional sign, and a page far past the end is empty',
    pinnedBy: 'test/integration/routes/auth-audit.test.ts',
  },
  {
    why: 'a trailing-slash /api/auth-audit/ is a 404 (FastAPI redirects with 307)',
    pinnedBy: 'test/integration/routes/auth-audit.test.ts',
  },
  {
    why: "a request body stream that breaks off is a 400 {detail: 'Bad Request'}, logged as a client error, not a 500",
    pinnedBy: 'test/integration/core/http-errors.test.ts',
  },
  {
    why: 'audit writes (success, disabled account, logout) run inline in the request, best effort, where Python used background tasks',
    pinnedBy: 'test/integration/routes/auth.test.ts',
  },
  {
    why: 'audit stamps (occurred_at) have millisecond precision and strictly increase across instances',
    pinnedBy: 'test/integration/core/auth-audit.test.ts',
  },
  {
    why: 'audit client_ip is canonical (one spelling per address, malformed X-Forwarded-For falls back to the socket peer), and an IPv4-mapped IPv6 address is stored as plain IPv4 (F10)',
    pinnedBy: 'test/unit/core/client-ip.test.ts',
  },
  {
    why: "F1: the login limit is keyed per client network: an IPv6 /64 is one bucket, ::ffff:a.b.c.d shares a.b.c.d's",
    pinnedBy: 'test/integration/routes/auth-hardening.test.ts',
  },
  {
    why: 'F2: the lockout is checked again after the password check, so a lock written meanwhile refuses even the correct password',
    pinnedBy: 'test/integration/routes/auth-hardening.test.ts',
  },
  {
    why: 'F3: a failed login whose count cannot be written answers 500, not 401, so the outage shows; that guess is not counted, and the per-network rate limiter (fail-closed) stays the bound',
    pinnedBy: 'test/integration/routes/auth-hardening.test.ts',
  },
  {
    why: 'F4: the stored User-Agent is cut to 512 characters',
    pinnedBy: 'test/integration/routes/auth-hardening.test.ts',
  },
  {
    why: 'F5: under COOKIE_SAMESITE=none logout clears the cookie with SameSite=None and Secure',
    pinnedBy: 'test/integration/routes/auth-hardening.test.ts',
  },
  {
    why: 'F6: JWT_ALGORITHM must be HS256, HS384, HS512 or RS256 (empty means HS256); in production a JWT_SECRET that HMAC would use must be 32 bytes or more',
    pinnedBy: 'test/unit/config.test.ts',
  },
  {
    why: 'F7: TRUST_PROXY made of digits is a hop count (the client is the n-th X-Forwarded-For entry from the right); 1 no longer means trust everyone',
    pinnedBy: 'test/integration/routes/auth-hardening.test.ts',
  },
  {
    why: "F8: an email over 254 characters is a 422 as in Python, worded 'The email address is too long.' (Python adds how many characters too many); a NUL in new_password is a 422",
    pinnedBy: 'test/integration/routes/auth-hardening.test.ts',
  },
  {
    why: 'F12: the audit list claimed_email filter is trimmed and lower-cased; Python compares exactly',
    pinnedBy: 'test/integration/routes/auth-audit.test.ts',
  },
];

let app: FastifyInstance;
let close: () => Promise<void>;
let db: Awaited<ReturnType<typeof createTestDatabase>>['db'];
beforeAll(async () => {
  const t = await createTestDatabase();
  db = t.db;
  await seedDatabase(t.db, { email: 'owner@example.com', password: PASSWORD });
  const passwordHash = await hashPassword(PASSWORD);
  await t.db.insert(users).values([
    { id: newId(), email: 'cashier@example.com', name: 'Cashier', passwordHash, role: 'CASHIER', isActive: true, tokenVersion: 0 },
    { id: newId(), email: 'disabled@example.com', name: 'Disabled Cashier', passwordHash, role: 'CASHIER', isActive: false, tokenVersion: 0 },
  ]);
  app = await buildApp({
    config: testConfig({ DATABASE_URL: t.url, TRUST_PROXY: 'true', COOKIE_SECURE: 'false', COOKIE_SAMESITE: 'lax', JWT_EXPIRES_MINUTES: '480' }),
  });
  close = async () => {
    await app.close();
    await t.close();
  };
});
afterAll(() => close());

describe('phase 02 contract', () => {
  const rec = JSON.parse(readFileSync(new URL('./recording.json', import.meta.url), 'utf8')) as Recording;

  it('every planned difference names a recorded step', () => {
    const names = new Set(rec.steps.map((s) => s.name));
    expect(Object.keys(planned).filter((n) => !names.has(n))).toEqual([]);
  });

  it('every difference outside the recording is pinned by a test that exists', () => {
    for (const d of NOT_IN_THE_RECORDING) expect(existsSync(d.pinnedBy), d.why).toBe(true);
  });

  it('Node matches the FastAPI recording for phase 02, apart from the planned fixes', async () => {
    await freshMinute(db, 40); // the limiter counts database-clock minutes: the five-login run must not straddle one
    const results = await replayRecording(app, rec, planned);
    expect(results.length).toBeGreaterThan(0);
    for (const r of results) expect(r, r.diff).toMatchObject({ ok: true });
  }, 60_000);
});
