import { describe, expect, it } from 'vitest';
import type { StatementOut } from '../../../src/core/ar.js';
import {
  balanceSheetHtml, billHtml, cashFlowHtml, incomeStatementHtml, invoiceHtml, statementHtml,
  type BalanceSheetPdf,
  type PdfLine, type BillPdfData, type CashFlowPdf, type IncomeStatementPdf, type InvoicePdfData,
} from '../../../src/core/pdf-documents.js';

// Python's label packs, copied as literals (ar.py _STMT_L/_INV_L, expenses.py _BILL_L, statements.py _PNL_L/_BS_L/_CF_L),
// plus this phase's additions. The money columns of the statement are built from the currency, so they are checked apart.
const PACKS = {
  statement: {
    en: ['Account Statement', 'Period', 'Customer', 'Date', 'Type', 'Reference', 'Closing balance', 'Invoice', 'Receipt', 'No activity in this period.', 'Opening balance', 'Debit (USD)', 'Credit (USD)', 'Balance (USD)'],
    ar: ['كشف حساب', 'الفترة', 'العميل', 'التاريخ', 'النوع', 'المرجع', 'الرصيد الختامي', 'فاتورة', 'سند قبض', 'لا حركة في هذه الفترة.', 'الرصيد الافتتاحي', 'مدين (دولار)', 'دائن (دولار)', 'الرصيد (دولار)'],
  },
  invoice: {
    en: ['Invoice', 'Customer', 'Date', 'Invoice No.', 'Description', 'Qty', 'Unit price', 'Amount', 'Subtotal', 'VAT', 'Total', 'Paid', 'Balance due', 'Currency', 'Status', 'VOID'],
    ar: ['فاتورة', 'العميل', 'التاريخ', 'رقم الفاتورة', 'الوصف', 'الكمية', 'سعر الوحدة', 'المبلغ', 'المجموع الفرعي', 'ضريبة القيمة المضافة', 'الإجمالي', 'المدفوع', 'الرصيد المستحق', 'العملة', 'الحالة', 'ملغاة'],
  },
  bill: {
    en: ['Vendor Bill', 'Vendor', 'Date', 'Bill No.', 'Description', 'Amount', 'Subtotal', 'VAT', 'Total', 'Paid', 'Balance due', 'Currency', 'Status', 'VOID'],
    ar: ['فاتورة مورّد', 'المورّد', 'التاريخ', 'رقم الفاتورة', 'الوصف', 'المبلغ', 'المجموع الفرعي', 'ضريبة القيمة المضافة', 'الإجمالي', 'المدفوع', 'الرصيد المستحق', 'العملة', 'الحالة', 'ملغاة'],
  },
  income: {
    en: ['Income Statement', 'Revenue', 'COGS', 'Gross profit', 'Operating expenses', 'Operating profit', 'Other income/(expense)', 'Net profit'],
    ar: ['قائمة الدخل', 'الإيرادات', 'تكلفة المبيعات', 'الربح الإجمالي', 'المصاريف التشغيلية', 'الربح التشغيلي', 'إيرادات/(مصاريف) أخرى', 'صافي الربح'],
  },
  balance: {
    en: ['Balance Sheet', 'Assets', 'Liabilities', 'Equity', 'Total assets', 'Total liabilities', 'Total equity'],
    ar: ['الميزانية العمومية', 'الأصول', 'الالتزامات', 'حقوق الملكية', 'إجمالي الأصول', 'إجمالي الالتزامات', 'إجمالي حقوق الملكية'],
  },
  cash: {
    en: ['Cash Flow', 'Opening cash', 'Net change', 'Closing cash'],
    ar: ['قائمة التدفقات النقدية', 'النقد الافتتاحي', 'صافي التغير', 'النقد الختامي'],
  },
};

const stmt = (over: Partial<StatementOut> = {}): StatementOut => ({
  customer_id: 'c1', from: '2026-06-01', until: '2026-06-30', currency: 'USD', opening_balance: '0.00',
  events: [
    { date: '2026-06-05', kind: 'invoice', ref: 'INV-1', debit: '1000.00', credit: '0.00', balance: '1000.00' },
    { date: '2026-06-10', kind: 'receipt', ref: 'RC-1', debit: '0.00', credit: '400.00', balance: '600.00' },
  ],
  closing_balance: '600.00', ...over,
});
const noEvents = (over: Partial<StatementOut> = {}): StatementOut => stmt({ events: [], closing_balance: '0.00', ...over });

const inv = (over: Partial<InvoicePdfData> = {}): InvoicePdfData => ({
  invoiceNo: 'INV-100', invoiceDate: '2026-06-05', currency: 'USD', status: 'OPEN', customerName: 'محمد العامل',
  subtotal: '1000.00', vatAmount: '110.00', total: '1110.00', amountPaid: '500.00',
  lines: [{ description: 'خاتم ذهب', quantity: 1, unitPrice: '1000.00', lineTotal: '1000.00' }], ...over,
});
const bill = (over: Partial<BillPdfData> = {}): BillPdfData => ({
  billNo: 'BILL-9', vendorName: 'Gold Supplier', billDate: '2026-06-05', currency: 'USD', status: 'OPEN',
  subtotal: '800.00', vatAmount: '0.00', total: '800.00', amountPaid: '0.00', lines: [{ description: 'Rent', amount: '800.00' }], ...over,
});
const pnl = (over: Partial<IncomeStatementPdf> = {}): IncomeStatementPdf => ({
  start: '2026-06-01', end: '2026-06-30',
  revenue_lines: [{ name: 'Sales', amount: '1000.00' }], cogs_lines: [{ name: 'Metal', amount: '600.00' }],
  opex_lines: [{ name: 'Rent', amount: '100.00' }], other_lines: [{ name: 'FX gain', amount: '27.17' }],
  revenue: '1000.00', gross_profit: '400.00', operating_profit: '300.00', net_profit: '327.17', ...over,
});
const bs = (): BalanceSheetPdf => ({
  as_of: '2026-06-30', asset_lines: [{ name: 'Cash', amount: '5000.00' }], liability_lines: [{ name: 'AP', amount: '1000.00' }],
  equity_lines: [{ name: 'Capital', amount: '4000.00' }], total_assets: '5000.00', total_liabilities: '1000.00', total_equity: '4000.00',
});
const cf = (): CashFlowPdf => ({
  start: '2026-06-01', end: '2026-06-30', opening_cash: '5000.00', categories: [{ label: 'Sales', amount: '1000.00' }],
  net_change: '1350.00', closing_cash: '6350.00',
});

/** Cell texts in order, tags stripped: `a|b|c` per row. */
const rowsOf = (html: string): string[] =>
  [...html.matchAll(/<tr class="[^"]*">(.*?)<\/tr>/g)].map((m) => [...m[1]!.matchAll(/<t[dh][^>]*>(.*?)<\/t[dh]>/g)].map((c) => c[1]).join('|'));
const inOrder = (html: string, parts: string[]): void => {
  let at = -1;
  for (const p of parts) {
    const i = html.indexOf(p, at + 1);
    expect(i, `"${p}" after position ${at}`).toBeGreaterThan(at);
    at = i;
  }
};

describe('statementHtml', () => {
  it('statement, English: dir=ltr, Account Statement, Acme Trading, 2026-06-01 → 2026-06-30, INV-1 1000.00, RC-1 400.00, closing 600.00', () => {
    const html = statementHtml(stmt(), 'Acme Trading', 'en');
    expect(html).toContain('dir="ltr"');
    inOrder(html, ['Account Statement', 'Acme Trading', 'Period: 2026-06-01 → 2026-06-30', 'INV-1', '1000.00', 'RC-1', '400.00', 'Closing balance', '600.00']);
    expect(html).toContain('<span class="amt">600.00</span>');
  });

  it('statement, Arabic: dir=rtl, كشف حساب, محمد العامل, types فاتورة and سند قبض', () => {
    const html = statementHtml(stmt(), 'محمد العامل', 'ar');
    expect(html).toContain('dir="rtl"');
    for (const s of ['كشف حساب', 'محمد العامل', '<td class="">فاتورة</td>', '<td class="">سند قبض</td>']) expect(html).toContain(s);
  });

  it('statement opening row: the first body row is 2026-06-01 | Opening balance | | | | 250.00, with an Arabic twin', () => {
    const en = rowsOf(statementHtml(stmt({ opening_balance: '250.00' }), 'A', 'en'));
    expect(en[0]).toBe('2026-06-01|Opening balance||||250.00'); // the header row has no class, so rowsOf skips it
    expect(en[1]).toBe('2026-06-05|Invoice|INV-1|1000.00|0.00|1000.00');
    expect(rowsOf(statementHtml(stmt({ opening_balance: '250.00' }), 'A', 'ar'))[0]).toBe('2026-06-01|الرصيد الافتتاحي||||250.00');
  });

  it('statement with no events: the opening row, then No activity in this period.', () => {
    const html = statementHtml(noEvents({ opening_balance: '250.00' }), 'A', 'en');
    expect(rowsOf(html)).toEqual(['2026-06-01|Opening balance||||250.00']);
    inOrder(html, ['Opening balance', '</table><p class="muted">No activity in this period.</p>']);
    expect(statementHtml(stmt(), 'A', 'en')).not.toContain('No activity');
  });

  it('an LBP statement labels Debit (LBP), Credit (LBP), Balance (LBP), and مدين (ليرة) in Arabic; USD keeps (USD) and (دولار)', () => {
    const lbp = statementHtml(stmt({ currency: 'LBP' }), 'A', 'en');
    for (const s of ['Debit (LBP)', 'Credit (LBP)', 'Balance (LBP)']) expect(lbp).toContain(s);
    expect(lbp).not.toContain('(USD)');
    const lbpAr = statementHtml(stmt({ currency: 'LBP' }), 'A', 'ar');
    for (const s of ['مدين (ليرة)', 'دائن (ليرة)', 'الرصيد (ليرة)']) expect(lbpAr).toContain(s);
    const usdAr = statementHtml(stmt(), 'A', 'ar');
    for (const s of ['مدين (دولار)', 'دائن (دولار)', 'الرصيد (دولار)']) expect(usdAr).toContain(s);
    expect(statementHtml(stmt(), 'A', 'en')).toContain('Debit (USD)');
    expect(statementHtml(stmt({ currency: 'EUR' }), 'A', 'ar')).toContain('مدين (EUR)');
  });
});

describe('Arabic meta-line dates stay in ISO digit order', () => {
  it('the statement period, the invoice date and the bill date sit in an LTR span; English stays plain', () => {
    expect(statementHtml(stmt(), 'A', 'ar')).toContain('الفترة: <span class="ltr">2026-06-01 → 2026-06-30</span>');
    expect(invoiceHtml(inv(), 'ar')).toContain('التاريخ: <span class="ltr">2026-06-05</span>');
    expect(billHtml(bill(), 'ar')).toContain('التاريخ: <span class="ltr">2026-06-05</span>');
    expect(billHtml(bill(), 'en')).not.toContain('class="ltr"');
  });
});

describe('invoiceHtml and billHtml', () => {
  it('invoice, Arabic: INV-100, محمد العامل, خاتم ذهب, 1, 1000.00; subtotal 1000.00, VAT 110.00, total 1110.00, paid 500.00, balance due 610.00', () => {
    const html = invoiceHtml(inv(), 'ar');
    expect(html).toContain('dir="rtl"');
    expect(rowsOf(html).find((r) => r.startsWith('خاتم'))).toBe('خاتم ذهب|1|1000.00|1000.00');
    inOrder(html, ['INV-100', 'محمد العامل', 'المجموع الفرعي</span><span class="amt">1000.00', 'ضريبة القيمة المضافة</span><span class="amt">110.00',
      'الإجمالي</span><span class="amt">1110.00', 'المدفوع</span><span class="amt">500.00', 'الرصيد المستحق</span><span class="amt">610.00']);
  });

  it('invoice: Currency: USD; a VOID invoice prints Status: VOID, and الحالة: ملغاة in Arabic', () => {
    expect(invoiceHtml(inv(), 'en')).toContain('<div>Currency: USD</div>');
    expect(invoiceHtml(inv(), 'en')).not.toContain('Status');
    expect(invoiceHtml(inv({ status: 'VOID' }), 'en')).toContain('<div><strong>Status: VOID</strong></div>');
    expect(invoiceHtml(inv({ status: 'VOID', currency: 'LBP' }), 'ar')).toContain('<div><strong>الحالة: ملغاة</strong></div>');
    expect(invoiceHtml(inv({ currency: 'LBP' }), 'ar')).toContain('<div>العملة: LBP</div>');
    expect(billHtml(bill({ status: 'VOID' }), 'en')).toContain('<div><strong>Status: VOID</strong></div>');
  });

  it('the balance due rounds half-even to two places and quantity prints as a plain number', () => {
    const html = invoiceHtml(inv({ total: '10.005', amountPaid: '0', lines: [{ description: 'x', quantity: 3, unitPrice: '1', lineTotal: '3' }] }), 'en');
    expect(html).toContain('Balance due</span><span class="amt">10.00</span>');
    expect(rowsOf(html).find((r) => r.startsWith('x|'))).toBe('x|3|1|3');
  });

  it('bill, English: BILL-9, Gold Supplier, 2026-06-05, Rent 800.00, total 800.00, balance due 800.00', () => {
    const html = billHtml(bill(), 'en');
    inOrder(html, ['BILL-9', 'Gold Supplier', 'Date: 2026-06-05', 'Currency: USD']);
    expect(rowsOf(html).find((r) => r.startsWith('Rent'))).toBe('Rent|800.00');
    expect(html).toContain('Total</span><span class="amt">800.00');
    expect(html).toContain('Balance due</span><span class="amt">800.00');
  });
});

describe('financial statements', () => {
  it('income statement rows in order: Revenue, Sales 1000.00, Revenue 1000.00, COGS, Metal 600.00, Gross profit 400.00, Operating expenses, Rent 100.00, Operating profit 300.00, Other income/(expense), FX gain 27.17, Net profit 327.17', () => {
    const html = incomeStatementHtml(pnl(), 'en');
    expect(rowsOf(html)).toEqual([
      'Revenue|', 'Sales|1000.00', 'Revenue|1000.00', 'COGS|', 'Metal|600.00', 'Gross profit|400.00',
      'Operating expenses|', 'Rent|100.00', 'Operating profit|300.00', 'Other income/(expense)|', 'FX gain|27.17', 'Net profit|327.17',
    ]);
    expect(html).toContain('<div class="muted">2026-06-01 → 2026-06-30</div>');
  });

  it('income statement with no other lines has no Other income/(expense) section; a missing operating_profit prints the gross profit', () => {
    for (const other_lines of [undefined, [] as PdfLine[]]) {
      const html = incomeStatementHtml(pnl({ other_lines, operating_profit: undefined }), 'en');
      expect(html).not.toContain('Other income');
      expect(rowsOf(html)).toContain('Operating profit|400.00');
    }
  });

  it('balance sheet: Assets, Cash 5000.00, Total assets 5000.00, Liabilities, AP 1000.00, Total liabilities 1000.00, Equity, Capital 4000.00, Total equity 4000.00; subtitle 2026-06-30', () => {
    const html = balanceSheetHtml(bs(), 'en');
    expect(rowsOf(html)).toEqual([
      'Assets|', 'Cash|5000.00', 'Total assets|5000.00', 'Liabilities|', 'AP|1000.00', 'Total liabilities|1000.00',
      'Equity|', 'Capital|4000.00', 'Total equity|4000.00',
    ]);
    expect(html).toContain('<div class="muted">2026-06-30</div>');
  });

  it('cash flow: Opening cash 5000.00, Sales 1000.00, Net change 1350.00, Closing cash 6350.00; subtitle 2026-06-01 → 2026-06-30', () => {
    const html = cashFlowHtml(cf(), 'en');
    expect(rowsOf(html)).toEqual(['Opening cash|5000.00', 'Sales|1000.00', 'Net change|1350.00', 'Closing cash|6350.00']);
    expect(html).toContain('<div class="muted">2026-06-01 → 2026-06-30</div>');
  });
});

describe('markup the PDF shows', () => {
  /** `class|cell|cell` per body row. */
  const classedRows = (html: string): string[] =>
    [...html.matchAll(/<tr class="([^"]*)">(.*?)<\/tr>/g)].map((m) => [m[1], ...[...m[2]!.matchAll(/<td[^>]*>(.*?)<\/td>/g)].map((c) => c[1])].join('|'));

  it('a statement with events has its summary right after the table, with no empty-period note', () => {
    expect(statementHtml(stmt(), 'A', 'en')).toContain('</table><div class="summary">');
  });

  it('an invoice that is not VOID ends its meta with the currency line', () => {
    expect(invoiceHtml(inv(), 'en')).toContain('<div>Currency: USD</div></div><table>');
  });

  it('the invoice and bill headers mark only the money columns num', () => {
    expect(invoiceHtml(inv(), 'en')).toContain('<tr><th class="">Description</th><th class="num">Qty</th><th class="num">Unit price</th><th class="num">Amount</th></tr>');
    expect(billHtml(bill(), 'en')).toContain('<tr><th class="">Description</th><th class="num">Amount</th></tr>');
  });

  it('the titles and the vendor label print on their own: <h1>Invoice</h1>, <h1>فاتورة</h1>, Vendor:', () => {
    expect(invoiceHtml(inv(), 'en')).toContain('<h1>Invoice</h1>');
    expect(invoiceHtml(inv(), 'ar')).toContain('<h1>فاتورة</h1>');
    expect(billHtml(bill(), 'en')).toContain('<strong>Vendor:</strong> Gold Supplier');
  });

  it('income statement and balance sheet section rows carry class section; the Arabic balance sheet names its sections', () => {
    expect(classedRows(incomeStatementHtml(pnl(), 'en'))).toEqual([
      'section|Revenue|', '|Sales|1000.00', 'total|Revenue|1000.00', 'section|COGS|', '|Metal|600.00', 'total|Gross profit|400.00',
      'section|Operating expenses|', '|Rent|100.00', 'total|Operating profit|300.00', 'section|Other income/(expense)|', '|FX gain|27.17', 'total|Net profit|327.17',
    ]);
    expect(classedRows(balanceSheetHtml(bs(), 'en'))).toEqual([
      'section|Assets|', '|Cash|5000.00', 'total|Total assets|5000.00', 'section|Liabilities|', '|AP|1000.00', 'total|Total liabilities|1000.00',
      'section|Equity|', '|Capital|4000.00', 'total|Total equity|4000.00',
    ]);
    expect(classedRows(balanceSheetHtml(bs(), 'ar')).filter((r) => r.startsWith('section'))).toEqual(['section|الأصول|', 'section|الالتزامات|', 'section|حقوق الملكية|']);
  });
});

describe('labels and escaping', () => {
  const builders = [
    ['statement', (l: string) => statementHtml(stmt(), 'A', l) + statementHtml(noEvents(), 'A', l)],
    ['invoice', (l: string) => invoiceHtml(inv(), l) + invoiceHtml(inv({ status: 'VOID' }), l)],
    ['bill', (l: string) => billHtml(bill(), l) + billHtml(bill({ status: 'VOID' }), l)],
    ['income', (l: string) => incomeStatementHtml(pnl(), l) + incomeStatementHtml(pnl({ other_lines: [] }), l)],
    ['balance', (l: string) => balanceSheetHtml(bs(), l)],
    ['cash', (l: string) => cashFlowHtml(cf(), l)],
  ] as const;
  const cases = builders.flatMap(([name, build]) => (['en', 'ar'] as const).map((lang) => [name, lang, build] as const));

  it.each(cases)("every label of Python's pack appears in the output: %s %s", (name, lang, build) => {
    const html = build(lang);
    for (const label of PACKS[name][lang]) expect(html, label).toContain(label);
  });

  it('hostile text is escaped: a customer named </style><script>x</script> and a line <img src=x> appear only as entities', () => {
    const evil = '</style><script>x</script>';
    const html = invoiceHtml(inv({ customerName: evil, invoiceNo: '"><b>', lines: [{ description: '<img src=x>', quantity: 1, unitPrice: '1', lineTotal: '1' }] }), 'en')
      + statementHtml(stmt({ events: [{ date: '2026-06-05', kind: 'invoice', ref: '<img src=x>', debit: '1', credit: '0', balance: '1' }] }), evil, 'en')
      + billHtml(bill({ vendorName: evil, lines: [{ description: '<img src=x>', amount: '1' }] }), 'en')
      + incomeStatementHtml(pnl({ revenue_lines: [{ name: '<img src=x>', amount: '1' }] }), 'en')
      + cashFlowHtml({ ...cf(), categories: [{ label: '<img src=x>', amount: '1' }] }, 'en');
    expect(html).not.toContain('<script');
    expect(html).not.toContain('<img');
    expect(html).not.toContain('<b>');
    expect(html).toContain('&lt;/style&gt;&lt;script&gt;x&lt;/script&gt;');
    expect(html).toContain('&lt;img src=x&gt;');
    expect(html).toContain('&quot;&gt;&lt;b&gt;');
    // One shell <style> per document: five documents.
    expect(html.match(/<style>/g)).toHaveLength(5);
  });
});

describe('every printed string field is escaped', () => {
  const m = (name: string): string => `<i data-f="${name}">`;
  const ln = (p: string): PdfLine[] => [{ name: m(`${p}.name`), amount: m(`${p}.amount`) }];
  // status and kind are enumerations that print only as a pack label, so they carry no marker.
  const docs: [string, (l: string) => string, string[]][] = [
    ['statement', (l) => statementHtml({ customer_id: m('customer_id'), from: m('from'), until: m('until'), currency: m('currency'), opening_balance: m('opening'),
      events: [{ date: m('e.date'), kind: 'invoice', ref: m('e.ref'), debit: m('e.debit'), credit: m('e.credit'), balance: m('e.balance') }], closing_balance: m('closing') }, m('customerName'), l),
    ['from', 'until', 'currency', 'opening', 'e.date', 'e.ref', 'e.debit', 'e.credit', 'e.balance', 'closing', 'customerName']],
    ['invoice', (l) => invoiceHtml({ invoiceNo: m('invoiceNo'), invoiceDate: m('invoiceDate'), currency: m('currency'), status: 'VOID', customerName: m('customerName'),
      subtotal: m('subtotal'), vatAmount: m('vatAmount'), total: '10', amountPaid: '0',
      lines: [{ description: m('l.description'), quantity: 1, unitPrice: m('l.unitPrice'), lineTotal: m('l.lineTotal') }] }, l),
    ['invoiceNo', 'invoiceDate', 'currency', 'customerName', 'subtotal', 'vatAmount', 'l.description', 'l.unitPrice', 'l.lineTotal']],
    ['bill', (l) => billHtml({ billNo: m('billNo'), vendorName: m('vendorName'), billDate: m('billDate'), currency: m('currency'), status: 'VOID',
      subtotal: m('subtotal'), vatAmount: m('vatAmount'), total: '10', amountPaid: '0', lines: [{ description: m('l.description'), amount: m('l.amount') }] }, l),
    ['billNo', 'vendorName', 'billDate', 'currency', 'subtotal', 'vatAmount', 'l.description', 'l.amount']],
    ['income statement', (l) => incomeStatementHtml({ start: m('start'), end: m('end'), revenue_lines: ln('rev'), cogs_lines: ln('cogs'), opex_lines: ln('opex'), other_lines: ln('other'),
      revenue: m('revenue'), gross_profit: m('gross'), operating_profit: m('operating'), net_profit: m('net') }, l),
    ['start', 'end', 'rev.name', 'rev.amount', 'cogs.name', 'cogs.amount', 'opex.name', 'opex.amount', 'other.name', 'other.amount', 'revenue', 'gross', 'operating', 'net']],
    ['balance sheet', (l) => balanceSheetHtml({ as_of: m('as_of'), asset_lines: ln('asset'), liability_lines: ln('liab'), equity_lines: ln('equity'),
      total_assets: m('ta'), total_liabilities: m('tl'), total_equity: m('te') }, l),
    ['as_of', 'asset.name', 'asset.amount', 'liab.name', 'liab.amount', 'equity.name', 'equity.amount', 'ta', 'tl', 'te']],
    ['cash flow', (l) => cashFlowHtml({ start: m('start'), end: m('end'), opening_cash: m('opening'), categories: [{ label: m('c.label'), amount: m('c.amount') }],
      net_change: m('net'), closing_cash: m('closing') }, l),
    ['start', 'end', 'opening', 'c.label', 'c.amount', 'net', 'closing']],
  ];
  const cases = docs.flatMap(([name, build, fields]) => (['en', 'ar'] as const).map((lang) => [name, lang, build, fields] as const));

  it.each(cases)('%s (%s): no marker appears raw, and each appears as entities', (_name, lang, build, fields) => {
    const html = build(lang);
    expect(html).not.toContain('<i data-f');
    for (const f of fields) expect(html, f).toContain(`&lt;i data-f=&quot;${f}&quot;&gt;`);
  });

  it.each(docs)('%s: a hostile lang gives lang="en" and the English pack', (_name, build) => {
    const html = build('"><script>');
    expect(html).toContain('<html dir="ltr" lang="en">');
    expect(html).not.toContain('<script');
    expect(html).toContain('Fawaz El Namel');
  });
});
