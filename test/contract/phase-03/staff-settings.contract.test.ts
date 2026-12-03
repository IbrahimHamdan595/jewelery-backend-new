import { existsSync, readFileSync } from 'node:fs';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../../src/app.js';
import { hashPassword } from '../../../src/core/password.js';
import { users } from '../../../src/db/schema.js';
import { seedDatabase } from '../../../src/db/seed.js';
import { testConfig } from '../../helpers/app.js';
import { noContentType, nullInputs, replayRecording, type PlannedDifferences, type RecordedResponse, type Recording } from '../../helpers/contract.js';
import { createTestDatabase } from '../../helpers/db.js';

// The recording comes from tools/ref/run-ref.sh after `psql jewelry_ref -f tools/ref/reset-ref.sql` and a fresh start of
// the reference. Node gets the reference's own three users (ids, created_at), so paths and "unlocked by admin ref_admin_…" match.
const PASSWORD = 'Reference-Pass-2026';
const rec = JSON.parse(readFileSync(new URL('./recording.json', import.meta.url), 'utf8')) as Recording;

// Pydantic's 422 as Node words it
const node422 = (field: string, type: string, msg: string, input: unknown, ctx?: Record<string, unknown>) => (): RecordedResponse => ({
  status: 422,
  contentType: 'application/json',
  body: { detail: [{ type, loc: ['body', field], msg, input, ...(ctx ? { ctx } : {}) }] },
});

// settings the step leaves as they were: the recorded GET after the 409, which the steps in between never changed
const stateAfter409 = rec.steps.find((s) => s.name === 'settings-get-after-409')!.response;
const unchanged = (): RecordedResponse => ({ ...stateAfter409, status: 200 });

const NO_CT = 'a 204 carries no Content-Type in Node (Starlette labels the empty body application/json)';
const A1 = 'A1: emails are trimmed, lower-cased and checked';
const A2 = 'A2: a password under 8 characters is refused';
const A5 = 'A5: limits match the columns';
const shortPassword = node422('password', 'string_too_short', 'String should have at least 8 characters', null, { min_length: 8 });
const emailTrimmed = (r: RecordedResponse): RecordedResponse => ({ ...r, body: { ...(r.body as object), email: 'mixed.case@example.com' } });

const planned: PlannedDifferences = {
  'staff-create-missing-fields': { why: '422 redaction: a missing field echoes its container in FastAPI, null in Node', expect: nullInputs },
  'staff-delete': { why: NO_CT, expect: noContentType },
  'staff-delete-again': { why: NO_CT, expect: noContentType },
  'staff-unlock': { why: NO_CT, expect: noContentType },
  'staff-unlock-admin': { why: NO_CT, expect: noContentType },
  'staff-force-logout': { why: NO_CT, expect: noContentType },
  'settings-vat-negative': { why: A5, expect: node422('vat_percent', 'greater_than_equal', 'Input should be greater than or equal to 0', '-11', { ge: 0 }) },
  'settings-vat-too-big': { why: `${A5}; Python answers 500`, expect: node422('vat_percent', 'less_than_equal', 'Input should be less than or equal to 100', '1000', { le: 100 }) },
  'settings-vat-exponent': { why: 'strict decimals: exponents are refused', expect: node422('vat_percent', 'decimal_parsing', 'Input should be a valid decimal', '1e1') },
  'settings-vat-three-places': {
    why: `${A5} / strict decimals: more places than the column holds are refused`,
    expect: node422('vat_percent', 'decimal_max_places', 'Decimal input should have no more than 2 decimal places', '11.005', { decimal_places: 2 }),
  },
  'settings-lbp-rate-zero': { why: A5, expect: node422('lbp_exchange_rate', 'greater_than', 'Input should be greater than 0', '0', { gt: 0 }) },
  'settings-making-charge-negative': {
    why: A5,
    expect: node422('default_making_charge', 'greater_than_equal', 'Input should be greater than or equal to 0', '-5', { ge: 0 }),
  },
  'settings-margin-mode-unknown': {
    why: `${A5}; Python answers 500`,
    expect: node422('default_buyback_margin_mode', 'enum', "Input should be 'USD_PER_GRAM' or 'PERCENT'", 'FLAT', { expected: "'USD_PER_GRAM' or 'PERCENT'" }),
  },
  'settings-store-name-null': {
    why: `${A5} + owner decision 1: store_name is never null; Python answers 500`,
    expect: node422('store_name', 'string_type', 'Input should be a valid string', null),
  },
  'settings-store-name-blank': {
    why: 'owner decision 1: a blank store_name is refused; Python saves the blank',
    expect: node422('store_name', 'string_too_short', 'String should have at least 1 character', '  ', { min_length: 1 }),
  },
  'settings-percent-margin-over-100': {
    why: 'owner decision 2: a PERCENT buyback margin of 100 or more is refused; Python saves it and buybacks fail later',
    expect: node422('default_buyback_margin_value', 'less_than', 'Input should be less than 100', '120.0000', { lt: 100 }),
  },
  'settings-reset-margin': { why: 'follows the step above: Node saved nothing, so the reset changes nothing', expect: unchanged },
  'settings-blank-number': { why: `${A5}: a blank decimal is dropped`, expect: unchanged },
  'settings-refresh-minutes': { why: 'A9: gold_refresh_minutes is ignored on PATCH', expect: unchanged },
  'staff-create-mixed-case': { why: A1, expect: emailTrimmed },
  'staff-create-duplicate-other-case': { why: `${A1}: a duplicate in any case answers 400`, expect: () => ({ status: 400, contentType: 'application/json', body: { detail: 'Email already in use' } }) },
  'staff-create-short-password': { why: A2, expect: shortPassword },
  'staff-create-empty-password': { why: A2, expect: shortPassword },
  'staff-create-not-an-email': {
    why: A1,
    expect: node422('email', 'value_error', 'value is not a valid email address: An email address must have an @-sign.', 'sara', {
      reason: 'An email address must have an @-sign.',
    }),
  },
  'staff-update-short-password': { why: A2, expect: shortPassword },
  'staff-update-empty-password': { why: A2, expect: shortPassword },
};

// Differences the recording cannot show; each is pinned by the named test, which must exist.
const NOT_IN_THE_RECORDING = [
  {
    why: 'L3: five wrong current passwords end the session (Python writes no row and never ends the session)',
    pinnedBy: 'test/integration/routes/change-password-limit.test.ts',
  },
  {
    why: 'strict is_active (true/false only), a password over 72 bytes is a 422 before any lookup, one token_version bump per request, a double delete writes one row, a create race answers 400, the unlock user agent is cut, /api/staff/ is a 404',
    pinnedBy: 'test/integration/routes/staff.test.ts',
  },
  {
    why: 'a NUL in free text or in the staff id is a 422 (Python answers 500)',
    pinnedBy: 'test/integration/routes/staff.test.ts',
  },
  {
    why: 'a NUL in a settings text field is a 422 (Python answers 500)',
    pinnedBy: 'test/integration/routes/settings.test.ts',
  },
  {
    why: 'a NUL in an auth-audit text filter is a 422 (Python answers 500)',
    pinnedBy: 'test/integration/routes/auth-audit.test.ts',
  },
  {
    why: 'the auto-post period check uses the Beirut month (Python: UTC)',
    pinnedBy: 'test/integration/core/auto-post.test.ts',
  },
  {
    why: 'decimal bounds are checked before digit counts',
    pinnedBy: 'test/unit/core/fields.test.ts',
  },
  {
    why: "a settings change's `from` equals the previous `to`; /api/settings/ is a 404",
    pinnedBy: 'test/integration/routes/settings.test.ts',
  },
];

let app: FastifyInstance;
let close: () => Promise<void>;
beforeAll(async () => {
  const t = await createTestDatabase();
  const passwordHash = await hashPassword(PASSWORD);
  const user = (id: string, email: string, name: string, role: 'ADMIN' | 'CASHIER', isActive: boolean, second: string) =>
    ({ id, email, name, role, isActive, passwordHash, tokenVersion: 0, createdAt: `2026-01-01 00:00:${second}+00` });
  await t.db.insert(users).values([
    user('ref_admin_0000000000000000000001', 'owner@example.com', 'Store Owner', 'ADMIN', true, '00'),
    user('ref_cashier_000000000000000000001', 'cashier@example.com', 'Cashier', 'CASHIER', true, '01'),
    user('ref_cashier_000000000000000000002', 'disabled@example.com', 'Disabled Cashier', 'CASHIER', false, '02'),
  ]);
  await seedDatabase(t.db, { email: 'owner@example.com', password: PASSWORD }); // the admin exists: this adds the chain heads and settings
  app = await buildApp({
    config: testConfig({ DATABASE_URL: t.url, TRUST_PROXY: 'true', COOKIE_SECURE: 'false', COOKIE_SAMESITE: 'lax', JWT_EXPIRES_MINUTES: '480' }),
  });
  close = async () => {
    await app.close();
    await t.close();
  };
});
afterAll(() => close());

describe('phase 03 contract', () => {
  it('every planned difference names a recorded step', () => {
    const names = new Set(rec.steps.map((s) => s.name));
    expect(Object.keys(planned).filter((n) => !names.has(n))).toEqual([]);
  });

  it('every difference outside the recording is pinned by a test that exists', () => {
    for (const d of NOT_IN_THE_RECORDING) expect(existsSync(d.pinnedBy), d.why).toBe(true);
  });

  it('Node matches the FastAPI recording for phase 03, apart from the planned fixes', async () => {
    const results = await replayRecording(app, rec, planned);
    expect(results.length).toBeGreaterThan(0);
    for (const r of results) expect(r, r.diff).toMatchObject({ ok: true });
  }, 60_000);
});
