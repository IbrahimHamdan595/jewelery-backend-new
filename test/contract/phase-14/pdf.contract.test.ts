import { readFileSync } from 'node:fs';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../../src/app.js';
import { seedDatabase } from '../../../src/db/seed.js';
import { testConfig } from '../../helpers/app.js';
import { expectPinned, replayRecording, runSqlFile, seedReferenceUsers, type PlannedDifferences, type RecordedResponse, type Recording } from '../../helpers/contract.js';
import { createTestDatabase } from '../../helpers/db.js';

// The recording comes from tools/ref/run-ref.sh (feed stub on :8099, WeasyPrint) after reset-ref.sql, seed-accounting.sql, seed-ar.sql
// and seed-pdf.sql on a fresh start of the reference. Node gets the same users and seed files, loaded with runSqlFile, and renders with
// the real Chromium renderer. PDF bytes differ by renderer, so a PDF answer is recorded and replayed as '<pdf>' (readBody), with its
// status, content type and Content-Disposition.
const rec = JSON.parse(readFileSync(new URL('./recording.json', import.meta.url), 'utf8')) as Recording;
const step = (name: string): RecordedResponse => rec.steps.find((s) => s.name === name)!.response;

const planned: PlannedDifferences = {
  'bill-pdf-arabic-number': {
    why: "ASCII-safe file names: an Arabic bill number gives bill---------.pdf (Python's latin-1 header encoding answered 500)",
    expect: () => ({ status: 200, contentType: 'application/pdf', body: '<pdf>', contentDisposition: 'attachment; filename="bill---------.pdf"' }),
  },
};

const AR_PDF = 'test/integration/routes/ar-pdf.test.ts';
const DOCS = 'test/unit/core/pdf-documents.test.ts';
const RENDERER = 'test/integration/core/pdf-renderer.test.ts';
const BILL_PDF = 'test/integration/routes/bill-pdf.test.ts';

/** Differences the recording cannot show, each pinned by a live test. */
const NOT_IN_THE_RECORDING = [
  {
    // the Arabic font tests (here and in pdf-renderer.test.ts) are it.skipIf(!CI && no Noto Naskh), which expectPinned does not accept
    why: 'P7 (rendering off the request thread), the 503 when the renderer is down, the currency check before rendering',
    pinnedBy: AR_PDF,
    tests: [
      'P7: /health answers in under 500 ms while a 10,000-event statement renders',
      "→ 503 {detail: 'PDF export is not available on this server.'} on both routes",
      "format=pdf&currency=EUR → 422 Invalid currency 'EUR' and nothing is rendered",
    ],
  },
  {
    why: 'the statement opening row, LBP labels, the currency and VOID lines, escaping, the lang fallback',
    pinnedBy: DOCS,
    tests: [
      'statement opening row: the first body row is 2026-06-01 | Opening balance | | | | 250.00, with an Arabic twin',
      'an LBP statement labels Debit (LBP), Credit (LBP), Balance (LBP), and مدين (ليرة) in Arabic; USD keeps (USD) and (دولار)',
      'invoice: Currency: USD; a VOID invoice prints Status: VOID, and الحالة: ملغاة in Arabic',
      'hostile text is escaped: a customer named </style><script>x</script> and a line <img src=x> appear only as entities',
      '%s: a hostile lang gives lang="en" and the English pack',
    ],
  },
  {
    why: "escaping as Python's html.escape, the CSP meta, the lang fallback in the document shell",
    pinnedBy: 'test/unit/core/pdf-html.test.ts',
    tests: [
      'escapeHtml escapes & < >', // the line spells the quote as \", so the name is matched up to it
      'the CSP meta, and escapes the title and subtitle',
      "pdfDocument('ar') is dir=rtl lang=ar with فواز النمل and مجوهرات ذهبية; 'fr' is dir=ltr lang=en with Fawaz El Namel and Gold Jewellery",
    ],
  },
  {
    why: 'one warm browser, two at a time, the timeout, the crash relaunch, nothing fetched',
    pinnedBy: RENDERER,
    tests: [
      'one browser serves many renders: three renders, one launch',
      'at most two documents render at once; the third waits, then renders',
      'a render whose pdf() never resolves → 503 after timeoutMs (50)',
      'a browser that disconnects is relaunched on the next render',
      'nothing is fetched: an img, a stylesheet and a script pointing at a local HTTP server leave its hit count at 0',
    ],
  },
  {
    why: 'the bill route, its VOID and LBP lines',
    pinnedBy: BILL_PDF,
    tests: [
      'a VOID LBP bill (real LBP bill, 95000.00 paid) prints Currency: LBP, Status: VOID, 895000.00, Paid 95000.00 and balance due 800000.00',
      'an Arabic bill number gives filename bill---------.pdf',
    ],
  },
  {
    why: "the statement PDFs agree with the statements' JSON",
    pinnedBy: 'test/integration/routes/statements-pdf.test.ts',
    tests: [
      'income statement format=pdf&lang=ar → income-statement-2026-06-01-2026-06-30.pdf; dir=rtl, قائمة الدخل and the JSON net profit',
      'balance sheet format=pdf → balance-sheet-2026-06-30.pdf with the JSON totals on their own rows',
      'cash flow format=pdf → cash-flow-2026-06-01-2026-06-30.pdf with the JSON closing cash, not the opening cash, on the closing row',
    ],
  },
  {
    why: 'buybacks status=pending filters on the server (Python ignored it); the zakat snapshot overflow 422 (Python 500)',
    pinnedBy: 'test/integration/routes/launch-hardening.test.ts',
    tests: [
      'status=pending lists only USED_PRODUCT buybacks with no product and no result lot; total counts the same rows',
      'a snapshot whose total grams pass numeric(14,3) → 422 naming total_au_grams and 99999999999.999; no snapshot row, no ledger row',
    ],
  },
  {
    why: 'the schema check refuses a database whose migrations are behind or missing (Python warned when missing)',
    pinnedBy: 'test/integration/db/schema-guard.test.ts',
    tests: ["the newest migration row deleted → behind, refuse, naming the journal's last two tags", 'an empty database → missing, refuse'],
  },
  {
    why: 'SIGTERM finishes in-flight requests and exits 0',
    pinnedBy: 'test/tools/server.test.ts',
    tests: ['SIGTERM: a request in flight still gets its answer, new connections are refused, and the process exits 0'],
  },
];

let app: FastifyInstance;
let close: () => Promise<void>;
beforeAll(async () => {
  const t = await createTestDatabase();
  await seedReferenceUsers(t.db);
  await seedDatabase(t.db, { email: 'owner@example.com', password: 'Reference-Pass-2026' }); // chain heads and settings (auto-post off)
  await runSqlFile(t.url, 'tools/ref/seed-accounting.sql');
  await runSqlFile(t.url, 'tools/ref/seed-ar.sql');
  await runSqlFile(t.url, 'tools/ref/seed-pdf.sql');
  // no pdf option: buildApp's real Chromium renderer
  app = await buildApp({
    config: testConfig({ DATABASE_URL: t.url, TRUST_PROXY: 'true', COOKIE_SECURE: 'false', COOKIE_SAMESITE: 'lax', JWT_EXPIRES_MINUTES: '480' }),
  });
  close = async () => {
    await app.close();
    await t.close();
  };
});
afterAll(() => close());

describe('phase 14 contract', () => {
  it('every planned difference names a recorded step', () => {
    const names = new Set(rec.steps.map((s) => s.name));
    expect(Object.keys(planned).filter((n) => !names.has(n))).toEqual([]);
    for (const [n, p] of Object.entries(planned)) expect(p.expect(step(n)), n).not.toEqual(step(n));
  });

  it('every NOT_IN_THE_RECORDING entry is pinned by a file that exists', () => {
    expectPinned(NOT_IN_THE_RECORDING);
  });

  it('Node matches the FastAPI recording for phase 14, apart from the planned fixes', async () => {
    const results = await replayRecording(app, rec, planned);
    expect(results.length).toBe(22);
    for (const r of results) expect.soft(r, r.diff).toMatchObject({ ok: true });
  }, 120_000);
});
