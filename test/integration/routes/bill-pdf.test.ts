import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { vendorBills } from '../../../src/db/schema.js';
import { adminCookie, roleCookie, type Harness } from '../../helpers/app.js';
import { accountingHarness, openPeriodRow } from '../../helpers/gl.js';
import { fakePdf } from '../../helpers/pdf.js';

const BASE = '/api/accounting/expenses';
const fake = fakePdf();
let h: Harness;
let admin: string;
let accountant: string;
const get = (url: string, cookie = accountant) => h.app.inject({ method: 'GET', url: BASE + url, headers: cookie ? { cookie } : {} });
const html = () => fake.calls[fake.calls.length - 1]!;

/** Creates a bill through Phase 12's route, then sets what the route cannot (its number, its status). */
async function bill(over: Record<string, unknown> = {}, row: Partial<typeof vendorBills.$inferInsert> = {}) {
  const res = await h.app.inject({
    method: 'POST',
    url: `${BASE}/bills`,
    headers: { cookie: admin },
    payload: { vendor_name: 'Gold Supplier', bill_date: '2026-12-05', lines: [{ description: 'Rent', expense_system_key: 'RENT_EXPENSE', amount: '800' }], ...over },
  });
  expect(res.statusCode, res.body).toBe(200);
  const id = res.json().id as string;
  if (Object.keys(row).length) await h.db.update(vendorBills).set(row).where(eq(vendorBills.id, id));
  return id;
}

beforeAll(async () => {
  h = await accountingHarness({}, { pdf: fake });
  admin = await adminCookie(h.app);
  accountant = await roleCookie(h.app, h.db, 'ACCOUNTANT');
  await openPeriodRow(h.db, 2026, 12);
}, 30_000);
afterAll(() => h.close());

describe('bill PDF', () => {
  it('200, filename bill-BILL-9.pdf; HTML holds Gold Supplier, Rent 800.00, balance due 800.00', async () => {
    const id = await bill({}, { billNo: 'BILL-9' });
    const res = await get(`/bills/${id}/pdf`);
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('application/pdf');
    expect(res.headers['content-disposition']).toBe('attachment; filename="bill-BILL-9.pdf"');
    expect(res.rawPayload.subarray(0, 5).toString()).toBe('%PDF-');
    expect(html()).toContain('Gold Supplier');
    expect(html()).toMatch(/Rent.*800\.00/s);
    expect(html()).toMatch(/Balance due.*800\.00/s);
  });

  it('an Arabic bill number gives filename bill---------.pdf', async () => {
    const id = await bill({}, { billNo: 'فاتورة-٩' });
    const res = await get(`/bills/${id}/pdf`);
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-disposition']).toBe('attachment; filename="bill---------.pdf"');
  });

  it('a VOID LBP bill (real LBP bill, 95000.00 paid) prints Currency: LBP, Status: VOID, 895000.00, Paid 95000.00 and balance due 800000.00', async () => {
    const id = await bill(
      { currency: 'LBP', lines: [{ description: 'Rent', expense_system_key: 'RENT_EXPENSE', amount: '895000' }] },
      { status: 'VOID', amountPaid: '95000.00' },
    );
    const res = await get(`/bills/${id}/pdf`);
    expect(res.statusCode).toBe(200);
    expect(html()).toContain('Currency: LBP');
    expect(html()).toContain('Status: VOID');
    expect(html()).toMatch(/Rent.*895000\.00/s);
    expect(html()).toMatch(/Paid.*95000\.00/s);
    expect(html()).toMatch(/Balance due.*800000\.00/s);
  });

  it("unknown id → 404 {detail: 'Bill not found'}", async () => {
    const res = await get('/bills/nope/pdf');
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ detail: 'Bill not found' });
  });
});

describe('guards', () => {
  it('cashier → 403; no session → 401; nothing is rendered', async () => {
    const cashier = await roleCookie(h.app, h.db, 'CASHIER');
    const before = fake.calls.length;
    const r403 = await get('/bills/x/pdf', cashier);
    expect(r403.statusCode).toBe(403);
    expect(r403.json()).toEqual({ detail: 'Accounting access required' });
    expect((await get('/bills/x/pdf', '')).statusCode).toBe(401);
    expect(fake.calls.length).toBe(before);
  });

  it('NUL in :bill_id → 422; 101 characters → 414; trailing slash → 404; nothing is rendered', async () => {
    const before = fake.calls.length;
    expect((await get('/bills/a%00b/pdf')).statusCode).toBe(422);
    const long = await get(`/bills/${'x'.repeat(101)}/pdf`);
    expect(long.statusCode).toBe(414);
    expect(long.json()).toMatchObject({ code: 'FST_ERR_MAX_PARAM_LENGTH' });
    expect((await get('/bills/x/pdf/')).statusCode).toBe(404);
    expect(fake.calls.length).toBe(before);
  });
});

describe('route table', () => {
  it('one route only: expenseRoutes and the PDF route are both registered and the app is ready', async () => {
    await h.app.ready();
    expect(h.app.hasRoute({ method: 'GET', url: '/api/accounting/expenses/bills' })).toBe(true);
    expect(h.app.hasRoute({ method: 'GET', url: '/api/accounting/expenses/bills/:bill_id/pdf' })).toBe(true);
  });
});
