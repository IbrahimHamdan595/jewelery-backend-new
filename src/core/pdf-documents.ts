// The six PDF documents (ports of ar.py _statement_html/_invoice_html, expenses.py _bill_html, statements.py _pnl/_bs/_cf_pdf).
import type { StatementOut } from './ar.js';
import { Dec, fixedHalfEven } from './money.js';
import { escapeHtml as esc, pdfDocument, pdfTable, summaryBlock, twoColumnTable } from './pdf-html.js';

export type PdfLine = { name: string; amount: string };
export type InvoicePdfData = {
  invoiceNo: string; invoiceDate: string; currency: string; status: string; customerName: string;
  subtotal: string; vatAmount: string; total: string; amountPaid: string;
  lines: { description: string; quantity: number; unitPrice: string; lineTotal: string }[];
};
export type BillPdfData = {
  billNo: string; vendorName: string; billDate: string; currency: string; status: string;
  subtotal: string; vatAmount: string; total: string; amountPaid: string;
  lines: { description: string; amount: string }[];
};
export type IncomeStatementPdf = {
  start: string; end: string; revenue_lines: PdfLine[]; cogs_lines: PdfLine[]; opex_lines: PdfLine[]; other_lines?: PdfLine[];
  revenue: string; gross_profit: string; operating_profit?: string; net_profit: string;
};
export type BalanceSheetPdf = {
  as_of: string; asset_lines: PdfLine[]; liability_lines: PdfLine[]; equity_lines: PdfLine[];
  total_assets: string; total_liabilities: string; total_equity: string;
};
export type CashFlowPdf = {
  start: string; end: string; opening_cash: string; categories: { label: string; amount: string }[]; net_change: string; closing_cash: string;
};

const pick = <T>(packs: { en: T; ar: T }, lang: string): T => (lang === 'ar' ? packs.ar : packs.en);

const STMT = {
  en: { title: 'Account Statement', period: 'Period', customer: 'Customer', date: 'Date', type: 'Type', ref: 'Reference',
    closing: 'Closing balance', invoice: 'Invoice', receipt: 'Receipt', empty: 'No activity in this period.', opening: 'Opening balance' },
  ar: { title: 'كشف حساب', period: 'الفترة', customer: 'العميل', date: 'التاريخ', type: 'النوع', ref: 'المرجع',
    closing: 'الرصيد الختامي', invoice: 'فاتورة', receipt: 'سند قبض', empty: 'لا حركة في هذه الفترة.', opening: 'الرصيد الافتتاحي' },
};
const MONEY: { en: string[]; ar: string[] } = { en: ['Debit', 'Credit', 'Balance'], ar: ['مدين', 'دائن', 'الرصيد'] };
const AR_CCY: Record<string, string> = { USD: 'دولار', LBP: 'ليرة' };

export function statementHtml(s: StatementOut, customerName: string, lang: string): string {
  const L = pick(STMT, lang);
  const ccy = lang === 'ar' ? (AR_CCY[s.currency] ?? s.currency) : s.currency;
  const [d, c, b] = pick(MONEY, lang).map((m) => `${m} (${ccy})`);
  const headers = [[L.date, false], [L.type, false], [L.ref, false], [d!, true], [c!, true], [b!, true]] as const;
  const kind: Record<string, string> = { invoice: L.invoice, receipt: L.receipt };
  const rows = [
    [s.from, L.opening, '', '', '', s.opening_balance],
    ...s.events.map((e) => [e.date, kind[e.kind] ?? e.kind, e.ref, e.debit, e.credit, e.balance]),
  ];
  const tbl = pdfTable(headers, rows) + (s.events.length ? '' : `<p class="muted">${esc(L.empty)}</p>`);
  const meta = `<div class="meta"><div><strong>${esc(L.customer)}:</strong> ${esc(customerName)}</div>`
    + `<div class="muted">${esc(L.period)}: ${ltr(`${s.from} → ${s.until}`, lang)}</div></div>`;
  const summary = `<div class="summary"><div class="row grand"><span>${esc(L.closing)}</span><span class="amt">${esc(s.closing_balance)}</span></div></div>`;
  return pdfDocument({ title: L.title, lang, body: meta + tbl + summary });
}

const DOC_COMMON = {
  en: { date: 'Date', desc: 'Description', amount: 'Amount', subtotal: 'Subtotal', vat: 'VAT', total: 'Total', paid: 'Paid',
    due: 'Balance due', currency: 'Currency', status: 'Status', void: 'VOID' },
  ar: { date: 'التاريخ', desc: 'الوصف', amount: 'المبلغ', subtotal: 'المجموع الفرعي', vat: 'ضريبة القيمة المضافة', total: 'الإجمالي',
    paid: 'المدفوع', due: 'الرصيد المستحق', currency: 'العملة', status: 'الحالة', void: 'ملغاة' },
};
const INV = {
  en: { ...DOC_COMMON.en, title: 'Invoice', customer: 'Customer', no: 'Invoice No.', qty: 'Qty', price: 'Unit price' },
  ar: { ...DOC_COMMON.ar, title: 'فاتورة', customer: 'العميل', no: 'رقم الفاتورة', qty: 'الكمية', price: 'سعر الوحدة' },
};
const BILL = {
  en: { ...DOC_COMMON.en, title: 'Vendor Bill', vendor: 'Vendor', no: 'Bill No.' },
  ar: { ...DOC_COMMON.ar, title: 'فاتورة مورّد', vendor: 'المورّد', no: 'رقم الفاتورة' },
};

type Common = { subtotal: string; vatAmount: string; total: string; amountPaid: string; currency: string; status: string };
type CommonL = typeof DOC_COMMON.en;

/** Dates in an Arabic meta line sit in an LTR isolate so the bidi algorithm keeps the ISO digit order. */
const ltr = (v: string, lang: string): string => (lang === 'ar' ? `<span class="ltr">${esc(v)}</span>` : esc(v));

/** The shared tail of an invoice and a bill: currency and VOID lines, then the summary with the balance due. */
function metaTail(d: Common, L: CommonL): string {
  const void_ = d.status === 'VOID' ? `<div><strong>${esc(L.status)}: ${esc(L.void)}</strong></div>` : '';
  return `<div>${esc(L.currency)}: ${esc(d.currency)}</div>${void_}`;
}
function docSummary(d: Common, L: CommonL): string {
  const due = fixedHalfEven(new Dec(d.total).minus(d.amountPaid), 2);
  return summaryBlock([[L.subtotal, d.subtotal], [L.vat, d.vatAmount], [L.total, d.total], [L.paid, d.amountPaid]], [L.due, due]);
}

export function invoiceHtml(d: InvoicePdfData, lang: string): string {
  const L = pick(INV, lang);
  const tbl = pdfTable([[L.desc, false], [L.qty, true], [L.price, true], [L.amount, true]],
    d.lines.map((l) => [l.description, String(l.quantity), l.unitPrice, l.lineTotal]));
  const meta = `<div class="meta"><div><strong>${esc(L.no)}:</strong> ${esc(d.invoiceNo)}</div>`
    + `<div><strong>${esc(L.customer)}:</strong> ${esc(d.customerName)}</div>`
    + `<div class="muted">${esc(L.date)}: ${ltr(d.invoiceDate, lang)}</div>${metaTail(d, L)}</div>`;
  return pdfDocument({ title: L.title, lang, body: meta + tbl + docSummary(d, L) });
}

export function billHtml(d: BillPdfData, lang: string): string {
  const L = pick(BILL, lang);
  const tbl = pdfTable([[L.desc, false], [L.amount, true]], d.lines.map((l) => [l.description, l.amount]));
  const meta = `<div class="meta"><div><strong>${esc(L.no)}:</strong> ${esc(d.billNo)}</div>`
    + `<div><strong>${esc(L.vendor)}:</strong> ${esc(d.vendorName)}</div>`
    + `<div class="muted">${esc(L.date)}: ${ltr(d.billDate, lang)}</div>${metaTail(d, L)}</div>`;
  return pdfDocument({ title: L.title, lang, body: meta + tbl + docSummary(d, L) });
}

const PNL = {
  en: { title: 'Income Statement', revenue: 'Revenue', cogs: 'COGS', gross: 'Gross profit', opex: 'Operating expenses',
    operating: 'Operating profit', other: 'Other income/(expense)', net: 'Net profit' },
  ar: { title: 'قائمة الدخل', revenue: 'الإيرادات', cogs: 'تكلفة المبيعات', gross: 'الربح الإجمالي', opex: 'المصاريف التشغيلية',
    operating: 'الربح التشغيلي', other: 'إيرادات/(مصاريف) أخرى', net: 'صافي الربح' },
};
const BS = {
  en: { title: 'Balance Sheet', assets: 'Assets', liabilities: 'Liabilities', equity: 'Equity', tassets: 'Total assets',
    tliab: 'Total liabilities', tequity: 'Total equity' },
  ar: { title: 'الميزانية العمومية', assets: 'الأصول', liabilities: 'الالتزامات', equity: 'حقوق الملكية', tassets: 'إجمالي الأصول',
    tliab: 'إجمالي الالتزامات', tequity: 'إجمالي حقوق الملكية' },
};
const CF = {
  en: { title: 'Cash Flow', opening: 'Opening cash', net: 'Net change', closing: 'Closing cash' },
  ar: { title: 'قائمة التدفقات النقدية', opening: 'النقد الافتتاحي', net: 'صافي التغير', closing: 'النقد الختامي' },
};

type Row = readonly [string, string | null, '' | 'section' | 'total'];
const lines = (ls: readonly PdfLine[]): Row[] => ls.map((l) => [l.name, l.amount, '']);

export function incomeStatementHtml(d: IncomeStatementPdf, lang: string): string {
  const L = pick(PNL, lang);
  const other: Row[] = d.other_lines?.length ? [[L.other, null, 'section'], ...lines(d.other_lines)] : [];
  const rows: Row[] = [
    [L.revenue, null, 'section'], ...lines(d.revenue_lines), [L.revenue, d.revenue, 'total'],
    [L.cogs, null, 'section'], ...lines(d.cogs_lines), [L.gross, d.gross_profit, 'total'],
    [L.opex, null, 'section'], ...lines(d.opex_lines), [L.operating, d.operating_profit ?? d.gross_profit, 'total'],
    ...other, [L.net, d.net_profit, 'total'],
  ];
  return pdfDocument({ title: L.title, lang, subtitle: `${d.start} → ${d.end}`, body: twoColumnTable(rows) });
}

export function balanceSheetHtml(d: BalanceSheetPdf, lang: string): string {
  const L = pick(BS, lang);
  const rows: Row[] = [
    [L.assets, null, 'section'], ...lines(d.asset_lines), [L.tassets, d.total_assets, 'total'],
    [L.liabilities, null, 'section'], ...lines(d.liability_lines), [L.tliab, d.total_liabilities, 'total'],
    [L.equity, null, 'section'], ...lines(d.equity_lines), [L.tequity, d.total_equity, 'total'],
  ];
  return pdfDocument({ title: L.title, lang, subtitle: d.as_of, body: twoColumnTable(rows) });
}

export function cashFlowHtml(d: CashFlowPdf, lang: string): string {
  const L = pick(CF, lang);
  const rows: Row[] = [
    [L.opening, d.opening_cash, ''], ...d.categories.map((c): Row => [c.label, c.amount, '']),
    [L.net, d.net_change, 'total'], [L.closing, d.closing_cash, 'total'],
  ];
  return pdfDocument({ title: L.title, lang, subtitle: `${d.start} → ${d.end}`, body: twoColumnTable(rows) });
}
