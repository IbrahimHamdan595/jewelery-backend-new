import { describe, expect, it } from 'vitest';
import { BASE_CSS, escapeHtml, pdfDocument, pdfTable, summaryBlock, twoColumnTable } from '../../../src/core/pdf-html.js';

// Python's _BASE_CSS, spot-checked line by line (copied from core/pdf.py).
const PYTHON_CSS_LINES = [
  "@page { size: A4; margin: 1.6cm 1.4cm; }",
  "body { font-family: 'Noto Naskh Arabic', 'Noto Sans', sans-serif;",
  "td.num, th.num { text-align: right; direction: ltr; font-variant-numeric: tabular-nums; white-space: nowrap; }",
  "tr.total td { font-weight: 700; border-top: 2px solid #111827; border-bottom: none; }",
  ".summary .row.grand { font-weight: 700; border-top: 2px solid #111827; margin-top: 6px; padding-top: 8px; }",
  ".amt { direction: ltr; font-variant-numeric: tabular-nums; }",
];
const CSP = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">`;

describe('pdf-html', () => {
  it("escapeHtml escapes & < > \" ' as Python's html.escape", () => {
    expect(escapeHtml('<a href="x">\'&\'</a>')).toBe('&lt;a href=&quot;x&quot;&gt;&#x27;&amp;&#x27;&lt;/a&gt;');
  });

  it("pdfDocument('ar') is dir=rtl lang=ar with فواز النمل and مجوهرات ذهبية; 'fr' is dir=ltr lang=en with Fawaz El Namel and Gold Jewellery", () => {
    const ar = pdfDocument({ title: 't', lang: 'ar', body: '' });
    expect(ar).toContain('<html dir="rtl" lang="ar">');
    expect(ar).toContain('فواز النمل');
    expect(ar).toContain('مجوهرات ذهبية');
    const fr = pdfDocument({ title: 't', lang: 'fr', body: '' });
    expect(fr).toContain('<html dir="ltr" lang="en">');
    expect(fr).toContain('Fawaz El Namel');
    expect(fr).toContain('Gold Jewellery');
    expect(fr).not.toContain('فواز');
  });

  it('the document carries Python\'s CSS and the CSP meta, and escapes the title and subtitle', () => {
    const html = pdfDocument({ title: '<b>T</b>', subtitle: '"s"&', lang: 'en', body: '<p>ok</p>' });
    for (const l of PYTHON_CSS_LINES) expect(html).toContain(l);
    expect(BASE_CSS).toContain(PYTHON_CSS_LINES[0]);
    expect(html).toContain(`<meta charset="utf-8">${CSP}<style>`);
    expect(html).toContain('<h1>&lt;b&gt;T&lt;/b&gt;</h1><div class="muted">&quot;s&quot;&amp;</div>');
    expect(html).toContain('<p>ok</p>');
  });

  it('pdfTable marks numeric columns num, escapes every cell, and gives the total row class total', () => {
    const html = pdfTable([['<N>', false], ['A&B', true]], [['<x>', '1.00']], ['T"', '9.00']);
    expect(html).toBe(
      '<table><thead><tr><th class="">&lt;N&gt;</th><th class="num">A&amp;B</th></tr></thead><tbody>'
      + '<tr class=""><td class="">&lt;x&gt;</td><td class="num">1.00</td></tr>'
      + '<tr class="total"><td class="">T&quot;</td><td class="num">9.00</td></tr></tbody></table>',
    );
  });

  it("twoColumnTable leaves a section row's amount cell empty", () => {
    const html = twoColumnTable([['Revenue', null, 'section'], ['<Sales>', '1.00', ''], ['Total', '1.00', 'total']]);
    expect(html).toBe(
      '<table><tbody><tr class="section"><td>Revenue</td><td class="num"></td></tr>'
      + '<tr class=""><td>&lt;Sales&gt;</td><td class="num">1.00</td></tr>'
      + '<tr class="total"><td>Total</td><td class="num">1.00</td></tr></tbody></table>',
    );
  });

  it("nothing extra is printed: no subtitle gives an empty muted line, no total row adds nothing, and rows join with no separator", () => {
    expect(pdfDocument({ title: 't', lang: 'en', body: '' })).toContain('<h1>t</h1><div class="muted"></div>');
    expect(pdfTable([['A', false]], [['1'], ['2']])).toBe(
      '<table><thead><tr><th class="">A</th></tr></thead><tbody><tr class=""><td class="">1</td></tr><tr class=""><td class="">2</td></tr></tbody></table>',
    );
    expect(summaryBlock([['A', '1'], ['B', '2']], ['G', '3'])).toBe(
      '<div class="summary"><div class="row"><span>A</span><span class="amt">1</span></div><div class="row"><span>B</span><span class="amt">2</span></div>'
      + '<div class="row grand"><span>G</span><span class="amt">3</span></div></div>',
    );
  });

  it('summaryBlock prints rows, then the grand row, with escaped labels and amt amounts', () => {
    expect(summaryBlock([['A<', '1.00']], ['Due', '2.00'])).toBe(
      '<div class="summary"><div class="row"><span>A&lt;</span><span class="amt">1.00</span></div>'
      + '<div class="row grand"><span>Due</span><span class="amt">2.00</span></div></div>',
    );
  });
});
