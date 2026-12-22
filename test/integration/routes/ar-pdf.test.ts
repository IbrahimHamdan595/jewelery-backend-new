import { execFileSync } from 'node:child_process';
import { sql } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PDF_UNAVAILABLE, createPdfRenderer, type PdfRenderer } from '../../../src/core/pdf-renderer.js';
import { HttpError } from '../../../src/core/http-errors.js';
import { arInvoiceLines } from '../../../src/db/schema.js';
import { adminCookie, harness, roleCookie, type Harness } from '../../helpers/app.js';
import { addArInvoice, addCustomer } from '../../helpers/ar.js';
import { fakePdf } from '../../helpers/pdf.js';

const BASE = '/api/accounting/ar';
const NOV = 'from=2026-11-01&until=2026-11-30';
const fake = fakePdf();
let h: Harness;
let accountant: string;
const get = (url: string, cookie = accountant, app = h.app) =>
  app.inject({ method: 'GET', url: BASE + url, headers: cookie ? { cookie } : {} });
const stmt = (id: string, q = NOV) => get(`/customers/${id}/statement?${q}`);
const html = () => fake.calls[fake.calls.length - 1]!;
const hasNotoNaskh = (() => {
  try {
    return execFileSync('fc-list', { encoding: 'utf8' }).includes('Noto Naskh Arabic');
  } catch {
    return false;
  }
})();

beforeAll(async () => {
  h = await harness({}, { pdf: fake });
  await adminCookie(h.app);
  accountant = await roleCookie(h.app, h.db, 'ACCOUNTANT');
}, 30_000);
afterAll(() => h.close());

describe('statement PDF', () => {
  it("format=pdf → 200 application/pdf, attachment filename statement-{id}-2026-11-01-2026-11-30.pdf; the HTML holds the customer's name and the opening row 2026-11-01 … 70.00", async () => {
    const c = await addCustomer(h.db, { name: 'Zeina Haddad' });
    await addArInvoice(h.db, { customerId: c.id, invoiceDate: '2026-10-05', total: '70.00', subtotal: '70.00' });
    const res = await stmt(c.id, `${NOV}&format=pdf`);
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('application/pdf');
    expect(res.headers['content-disposition']).toBe(`attachment; filename="statement-${c.id}-2026-11-01-2026-11-30.pdf"`);
    expect(res.rawPayload.subarray(0, 5).toString()).toBe('%PDF-');
    expect(html()).toContain('Zeina Haddad');
    expect(html()).toMatch(/2026-11-01.*Opening balance.*70\.00/s);
  });

  it('for an unknown customer prints the id as the name', async () => {
    expect((await stmt('nobody-1', `${NOV}&format=pdf`)).statusCode).toBe(200);
    expect(html()).toContain('nobody-1');
  });

  it('format=pdf&currency=LBP labels the columns (LBP)', async () => {
    const c = await addCustomer(h.db);
    await stmt(c.id, `${NOV}&format=pdf&currency=LBP`);
    expect(html()).toContain('Debit (LBP)');
  });

  it("format=pdf&currency=EUR → 422 Invalid currency 'EUR' and nothing is rendered", async () => {
    const before = fake.calls.length;
    const res = await stmt('x', `${NOV}&format=pdf&currency=EUR`);
    expect(res.statusCode).toBe(422);
    expect(res.json()).toEqual({ detail: "Invalid currency 'EUR'" });
    expect(fake.calls.length).toBe(before);
  });
});

describe('invoice PDF', () => {
  async function invoice(over: Record<string, unknown> = {}) {
    const c = await addCustomer(h.db, { name: 'Rima Saab' });
    const i = await addArInvoice(h.db, { customerId: c.id, invoiceNo: 'AR-20261105-001', invoiceDate: '2026-11-05', subtotal: '1000.00', vatAmount: '110.00', total: '1110.00', amountPaid: '500.00', status: 'PARTIAL', ...over });
    await h.db.delete(arInvoiceLines).where(sql`invoice_id = ${i.id}`);
    for (const [n, d] of [['b', 'Zebra ring'], ['a', 'Apple chain'], ['c', 'Mid bangle']] as const) {
      await h.db.execute(sql`INSERT INTO ar_invoice_lines (id, invoice_id, description, quantity, unit_price, line_total) VALUES (${`${i.id}-${n}`}, ${i.id}, ${d}, 1, 10.00, 10.00)`);
    }
    return i;
  }

  it('200, filename invoice-AR-20261105-001.pdf; lines in the order inserted; balance due 610.00 for total 1110.00 paid 500.00', async () => {
    const i = await invoice();
    const res = await get(`/invoices/${i.id}/pdf`);
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('application/pdf');
    expect(res.headers['content-disposition']).toBe('attachment; filename="invoice-AR-20261105-001.pdf"');
    const out = html();
    expect(out.indexOf('Zebra ring')).toBeGreaterThan(-1);
    expect(out.indexOf('Zebra ring')).toBeLessThan(out.indexOf('Apple chain'));
    expect(out.indexOf('Apple chain')).toBeLessThan(out.indexOf('Mid bangle'));
    expect(out).toContain('Rima Saab');
    expect(out).toMatch(/Balance due.*610\.00/s);
  });

  it('lang=ar: the HTML is dir=rtl; lang=fr prints English', async () => {
    const i = await invoice({ invoiceNo: 'AR-20261105-002' });
    await get(`/invoices/${i.id}/pdf?lang=ar`);
    expect(html()).toMatch(/dir="rtl"/);
    await get(`/invoices/${i.id}/pdf?lang=fr`);
    expect(html()).toContain('Balance due');
    expect(html()).not.toMatch(/dir="rtl"/);
  });

  it("unknown id → 404 {detail: 'Invoice not found'}", async () => {
    const res = await get('/invoices/nope/pdf');
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ detail: 'Invoice not found' });
  });
});

describe('guards', () => {
  it('cashier → 403 Accounting access required; no session → 401, on both routes', async () => {
    const cashier = await roleCookie(h.app, h.db, 'CASHIER');
    for (const url of [`/customers/x/statement?${NOV}&format=pdf`, '/invoices/x/pdf']) {
      const r403 = await get(url, cashier);
      expect(r403.statusCode, url).toBe(403);
      expect(r403.json()).toEqual({ detail: 'Accounting access required' });
      expect((await get(url, '')).statusCode, url).toBe(401);
    }
  });

  it('NUL in :invoice_id → 422; 101 characters → 414; trailing slash → 404', async () => {
    expect((await get('/invoices/a%00b/pdf')).statusCode).toBe(422);
    const long = await get(`/invoices/${'x'.repeat(101)}/pdf`);
    expect(long.statusCode).toBe(414);
    expect(long.json()).toMatchObject({ code: 'FST_ERR_MAX_PARAM_LENGTH' });
    expect((await get('/invoices/x/pdf/')).statusCode).toBe(404);
  });
});

describe('renderer down', () => {
  it("→ 503 {detail: 'PDF export is not available on this server.'} on both routes", async () => {
    const down: PdfRenderer = { ...fakePdf(), render: () => Promise.reject(new HttpError(503, PDF_UNAVAILABLE)) };
    const t = await harness({}, { pdf: down });
    try {
      const cookie = await roleCookie(t.app, t.db, 'ACCOUNTANT');
      const c = await addCustomer(t.db);
      const i = await addArInvoice(t.db, { customerId: c.id });
      for (const url of [`/customers/${c.id}/statement?${NOV}&format=pdf`, `/invoices/${i.id}/pdf`]) {
        const res = await get(url, cookie, t.app);
        expect(res.statusCode, url).toBe(503);
        expect(res.json()).toEqual({ detail: 'PDF export is not available on this server.' });
      }
    } finally {
      await t.close();
    }
  });
});

describe('real Chromium', () => {
  const log = { info: vi.fn(), error: vi.fn() } as unknown as FastifyBaseLogger;
  let r: Harness;
  let cookie: string;
  beforeAll(async () => {
    const pdf = createPdfRenderer({ log, timeoutMs: 60_000 });
    await pdf.warm(); // as production does at boot: the first import('playwright-core') alone stalls the loop for ~400 ms
    r = await harness({}, { pdf });
    cookie = await roleCookie(r.app, r.db, 'ACCOUNTANT');
  }, 30_000);
  afterAll(() => r.close());

  it('P7: /health answers in under 500 ms while a 10,000-event statement renders', { timeout: 60_000 }, async () => {
    const c = await addCustomer(r.db, { name: 'Big Customer' });
    await r.db.execute(sql`
      INSERT INTO ar_invoices (id, invoice_no, customer_id, invoice_date, currency, subtotal, vat_amount, total, amount_paid, status, fx_rate)
      SELECT 'p7-' || g, 'AR-P7-' || lpad(g::text, 5, '0'), ${c.id}, date '2026-11-01' + (g % 28), 'USD', 10.00, 0, 10.00, 0, 'OPEN', 1
        FROM generate_series(1, 10000) g`);
    const t0 = Date.now();
    let settled = false;
    const pdf = r.app.inject({ method: 'GET', url: `${BASE}/customers/${c.id}/statement?${NOV}&format=pdf`, headers: { cookie } }).finally(() => {
      settled = true;
    });
    // the largest event-loop lag the interval sees during the whole render: a block that starts after the 300 ms probe shows here
    let last = Date.now();
    let stall = 0;
    const tick = setInterval(() => {
      stall = Math.max(stall, Date.now() - last);
      last = Date.now();
    }, 20);
    await new Promise((res) => setTimeout(res, 300));
    // counted from when the probe was due, so a loop blocked past 300 ms shows as a slow answer
    const health = await r.app.inject({ method: 'GET', url: '/health' });
    const healthMs = Date.now() - (t0 + 300);
    expect(health.statusCode).toBe(200);
    expect(healthMs).toBeLessThan(500);
    expect(settled, 'the PDF request had settled by 300 ms').toBe(false);
    let res: Awaited<typeof pdf>;
    try {
      res = await pdf;
    } finally {
      clearInterval(tick);
    }
    console.info(`P7: render ${Date.now() - t0} ms, /health ${healthMs} ms, longest event-loop stall ${stall} ms`);
    // 1000, not 500: CI runs the test files in parallel workers, which starve the loop; a real block in the route is about 2 s
    expect(stall).toBeLessThan(1000);
    expect(res.statusCode).toBe(200);
    expect(res.rawPayload.subarray(0, 5).toString()).toBe('%PDF-');
  });

  it.skipIf(!process.env.CI && !hasNotoNaskh)('the Arabic statement PDF from the route names NotoNaskhArabic', async () => {
    const c = await addCustomer(r.db, { name: 'محمد العامل' });
    const res = await r.app.inject({ method: 'GET', url: `${BASE}/customers/${c.id}/statement?${NOV}&format=pdf&lang=ar`, headers: { cookie } });
    expect(res.statusCode).toBe(200);
    expect(res.rawPayload.includes('NotoNaskhArabic')).toBe(true);
  });
});
