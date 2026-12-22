// HTML shell and table builders for every PDF (port of Python's core/pdf.py). Text is staff-typed:
// every value that reaches the HTML goes through escapeHtml, with no exception.

/** Python's html.escape(s, quote=True): & < > " and ' (as &#x27;). */
export function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#x27;');
}

export const BASE_CSS = `
@page { size: A4; margin: 1.6cm 1.4cm; }
* { box-sizing: border-box; }
body { font-family: 'Noto Naskh Arabic', 'Noto Sans', sans-serif;
       color: #1f2937; font-size: 12px; line-height: 1.5; }
h1 { font-size: 20px; margin: 0; color: #111827; }
.brand { display: flex; justify-content: space-between; align-items: flex-end;
         border-bottom: 2px solid #caa86a; padding-bottom: 10px; margin-bottom: 18px; }
.brand .name { font-size: 18px; font-weight: 700; color: #8a6d2f; }
.muted { color: #6b7280; font-size: 11px; }
.meta { margin-bottom: 14px; }
.meta div { margin: 2px 0; }
table { width: 100%; border-collapse: collapse; margin-top: 10px; }
th, td { padding: 7px 9px; border-bottom: 1px solid #e5e7eb; text-align: start; vertical-align: top; }
th { font-size: 10px; text-transform: uppercase; letter-spacing: .06em; color: #6b7280; }
td.num, th.num { text-align: right; direction: ltr; font-variant-numeric: tabular-nums; white-space: nowrap; }
tr.total td { font-weight: 700; border-top: 2px solid #111827; border-bottom: none; }
tr.section td { background: #f9fafb; font-size: 10px; text-transform: uppercase;
                letter-spacing: .06em; color: #6b7280; font-weight: 600; }
.summary { margin-top: 16px; }
.summary .row { display: flex; justify-content: space-between; padding: 4px 0; }
.summary .row.grand { font-weight: 700; border-top: 2px solid #111827; margin-top: 6px; padding-top: 8px; }
.amt { direction: ltr; font-variant-numeric: tabular-nums; }
.ltr { direction: ltr; unicode-bidi: isolate; display: inline-block; }
`;

const CSP = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">`;

export function pdfDocument(d: { title: string; lang: string; body: string; subtitle?: string }): string {
  const rtl = d.lang === 'ar';
  const store = rtl ? 'فواز النمل' : 'Fawaz El Namel';
  const tagline = rtl ? 'مجوهرات ذهبية' : 'Gold Jewellery';
  // d.body is HTML the builders already escaped.
  return `<!DOCTYPE html>
<html dir="${rtl ? 'rtl' : 'ltr'}" lang="${rtl ? 'ar' : 'en'}">
<head><meta charset="utf-8">${CSP}<style>${BASE_CSS}</style></head>
<body>
  <div class="brand">
    <div><div class="name">${escapeHtml(store)}</div><div class="muted">${escapeHtml(tagline)}</div></div>
    <div><h1>${escapeHtml(d.title)}</h1><div class="muted">${escapeHtml(d.subtitle ?? '')}</div></div>
  </div>
  ${d.body}
</body></html>`;
}

export function pdfTable(
  headers: readonly (readonly [label: string, numeric: boolean])[],
  rows: readonly (readonly string[])[],
  totalRow?: readonly string[],
): string {
  const head = headers.map(([h, num]) => `<th class="${num ? 'num' : ''}">${escapeHtml(h)}</th>`).join('');
  const row = (cells: readonly string[], cls = ''): string =>
    `<tr class="${cls}">${cells.map((c, i) => `<td class="${headers[i]?.[1] ? 'num' : ''}">${escapeHtml(c)}</td>`).join('')}</tr>`;
  const tail = totalRow ? row(totalRow, 'total') : '';
  return `<table><thead><tr>${head}</tr></thead><tbody>${rows.map((r) => row(r)).join('')}${tail}</tbody></table>`;
}

/** Python's _two_col: a null amount is a section header. */
export function twoColumnTable(rows: readonly (readonly [label: string, amount: string | null, cls: '' | 'section' | 'total'])[]): string {
  const body = rows
    .map(([label, amount, cls]) => `<tr class="${cls}"><td>${escapeHtml(label)}</td><td class="num">${amount === null ? '' : escapeHtml(amount)}</td></tr>`)
    .join('');
  return `<table><tbody>${body}</tbody></table>`;
}

export function summaryBlock(
  rows: readonly (readonly [label: string, amount: string])[],
  grand: readonly [label: string, amount: string],
): string {
  const line = ([l, a]: readonly [string, string], cls: string): string =>
    `<div class="${cls}"><span>${escapeHtml(l)}</span><span class="amt">${escapeHtml(a)}</span></div>`;
  return `<div class="summary">${rows.map((r) => line(r, 'row')).join('')}${line(grand, 'row grand')}</div>`;
}
