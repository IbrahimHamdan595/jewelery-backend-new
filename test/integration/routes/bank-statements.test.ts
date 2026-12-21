import { asc, count, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bankStatementLines } from '../../../src/db/schema.js';
import { adminCookie, race, roleCookie, type Harness } from '../../helpers/app.js';
import { accountingHarness, issues } from '../../helpers/gl.js';

const BASE = '/api/accounting/bank';
const BOUNDARY = '----statement-boundary';
const MIB2 = 2 * 1024 * 1024;

let h: Harness;
let admin: string;
let accounts = 0;

/** A multipart body: plain `fields`, then `bytes` as a file part named `field` (none when bytes is null). */
function form(bytes: Buffer | null, { field = 'file', fields = {} }: { field?: string; fields?: Record<string, string> } = {}): Buffer {
  const parts: Buffer[] = Object.entries(fields).map(([k, v]) => Buffer.from(`--${BOUNDARY}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  if (bytes) {
    const head = `--${BOUNDARY}\r\nContent-Disposition: form-data; name="${field}"; filename="statement.csv"\r\nContent-Type: text/csv\r\n\r\n`;
    parts.push(Buffer.from(head), bytes, Buffer.from('\r\n'));
  }
  return Buffer.concat([...parts, Buffer.from(`--${BOUNDARY}--\r\n`)]);
}

const multipart = { 'content-type': `multipart/form-data; boundary=${BOUNDARY}` };
const auth = (cookie: string | null) => (cookie ? { cookie } : {});

const upload = (accountId: string, csv: string | Buffer, cookie: string | null = admin) =>
  h.app.inject({
    method: 'POST',
    url: `${BASE}/accounts/${accountId}/statement-import`,
    headers: { ...multipart, ...auth(cookie) },
    payload: form(typeof csv === 'string' ? Buffer.from(csv) : csv),
  });
const linesGet = (accountId: string, cookie: string | null = admin) =>
  h.app.inject({ method: 'GET', url: `${BASE}/accounts/${accountId}/statement-lines`, headers: auth(cookie) });

/** A fresh BANK account, so no test starts from lines another test stored. */
async function newAccount(): Promise<string> {
  const res = await h.app.inject({ method: 'POST', url: `${BASE}/accounts`, headers: { cookie: admin }, payload: { name: `Bank ${++accounts}`, account_type: 'BANK' } });
  expect(res.statusCode).toBe(200);
  return res.json<{ id: string }>().id;
}

const linesOf = (accountId: string) =>
  h.db.select().from(bankStatementLines).where(eq(bankStatementLines.bankAccountId, accountId)).orderBy(asc(bankStatementLines.stmtDate), asc(bankStatementLines.createdAt));
const allLines = async () => (await h.db.select({ n: count() }).from(bankStatementLines))[0]!.n;
const keyRows = async (accountId: string) => (await linesOf(accountId)).map((l) => [l.stmtDate, l.amount, l.description, l.reference]);

beforeAll(async () => {
  h = await accountingHarness();
  admin = await adminCookie(h.app);
}, 30_000);
afterAll(() => h.close());

const PORT = 'date,description,amount,reference\n2026-06-05,deposit,250.00,X1\n2026-06-05,noise,999.00,X2\n';

describe('import (S7, open point 1)', () => {
  it('import 250.00 and 999.00 on 2026-06-05 → {imported: 2, skipped: 0}; lines UNMATCHED with no reconciliation', async () => {
    const id = await newAccount();
    const res = await upload(id, PORT);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ imported: 2, skipped: 0 });
    const lines = await linesOf(id);
    expect(lines.map((l) => [l.stmtDate, l.description, l.amount, l.reference, l.status, l.matchedGlLineId, l.reconciliationId])).toEqual([
      ['2026-06-05', 'deposit', '250.00', 'X1', 'UNMATCHED', null, null],
      ['2026-06-05', 'noise', '999.00', 'X2', 'UNMATCHED', null, null],
    ]);
  });

  it('the same file again → {imported: 0, skipped: 2}', async () => {
    const id = await newAccount();
    expect((await upload(id, PORT)).json()).toEqual({ imported: 2, skipped: 0 });
    const again = await upload(id, PORT);
    expect(again.statusCode).toBe(200);
    expect(again.json()).toEqual({ imported: 0, skipped: 2 });
    expect(await linesOf(id)).toHaveLength(2);
  });

  it('two identical 500.00 lines in one file → both imported; uploading it again skips both', async () => {
    const id = await newAccount();
    // no reference column: both lines store null, and null matches null on the second upload
    const twice = 'date,description,amount\n2026-06-10,cash deposit,500.00\n2026-06-10,cash deposit,500.00\n';
    expect((await upload(id, twice)).json()).toEqual({ imported: 2, skipped: 0 });
    expect(await keyRows(id)).toEqual([
      ['2026-06-10', '500.00', 'cash deposit', null],
      ['2026-06-10', '500.00', 'cash deposit', null],
    ]);
    expect((await upload(id, twice)).json()).toEqual({ imported: 0, skipped: 2 });
    // a third identical line in a later export is new
    expect((await upload(id, `${twice}2026-06-10,cash deposit,500.00\n`)).json()).toEqual({ imported: 1, skipped: 2 });
    expect(await linesOf(id)).toHaveLength(3);
  });

  it("a stored null-reference line and an identical '' one both count: two file lines store nothing, three store one", async () => {
    const id = await newAccount();
    const stored = { bankAccountId: id, stmtDate: '2026-06-11', description: 'fee', amount: '-5.00', status: 'UNMATCHED' as const };
    await h.db.insert(bankStatementLines).values([
      { id: 'null-ref-line', ...stored, reference: null },
      { id: 'empty-ref-line', ...stored, reference: '' },
    ]);
    const two = 'date,description,amount,reference\n2026-06-11,fee,-5.00,\n2026-06-11,fee,-5.00,\n';
    expect((await upload(id, two)).json()).toEqual({ imported: 0, skipped: 2 });
    expect(await linesOf(id)).toHaveLength(2);
    expect((await upload(id, `${two}2026-06-11,fee,-5.00,\n`)).json()).toEqual({ imported: 1, skipped: 2 });
    expect(await linesOf(id)).toHaveLength(3);
  });

  it('an overlapping export (days 1-15, then 1-31) imports only the new days', async () => {
    const id = await newAccount();
    const day = (d: number) => `2026-07-${String(d).padStart(2, '0')},fee ${d},-${d}.00,R${d}\n`;
    const days = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => day(from + i)).join('');
    const head = 'Date,Description,Amount,Reference\n';
    expect((await upload(id, head + days(1, 15))).json()).toEqual({ imported: 15, skipped: 0 });
    expect((await upload(id, head + days(1, 31))).json()).toEqual({ imported: 16, skipped: 15 });
    const lines = await linesOf(id);
    expect(lines).toHaveLength(31);
    expect(new Set(lines.map((l) => l.stmtDate)).size).toBe(31);
  });

  it('a newest-first export, uploaded again → skips every line (the stored lines are read across the earliest to the latest date)', async () => {
    const id = await newAccount();
    const csv = 'date,description,amount,reference\n2026-08-20,late,-20.00,L\n2026-08-03,early,-3.00,E\n';
    expect((await upload(id, csv)).json()).toEqual({ imported: 2, skipped: 0 });
    expect((await upload(id, csv)).json()).toEqual({ imported: 0, skipped: 2 });
    expect(await linesOf(id)).toHaveLength(2);
  });

  it('a different reference, description or day is a new line', async () => {
    const id = await newAccount();
    expect((await upload(id, PORT)).json()).toEqual({ imported: 2, skipped: 0 });
    const near = 'date,description,amount,reference\n2026-06-05,deposit,250.00,X9\n2026-06-05,deposit2,250.00,X1\n2026-06-06,deposit,250.00,X1\n2026-06-05,deposit,250.00,\n';
    expect((await upload(id, near)).json()).toEqual({ imported: 4, skipped: 0 });
  });

  it('a file writing 250 and the same lines written 250.00 → the second import skips them all', async () => {
    const id = await newAccount();
    expect((await upload(id, 'date,amount,description\n2026-06-05,250,a\n2026-06-05,+250,a\n2026-06-06,.5,b\n')).json()).toEqual({ imported: 3, skipped: 0 });
    expect((await upload(id, 'date,amount,description\n2026-06-05,250.00,a\n2026-06-05,250.0,a\n2026-06-06,0.50,b\n')).json()).toEqual({ imported: 0, skipped: 3 });
    expect((await linesOf(id)).map((l) => l.amount)).toEqual(['250.00', '250.00', '0.50']);
  });

  it('a file without a Reference column, then the same lines with an empty Reference column → the second import skips them', async () => {
    const id = await newAccount();
    expect((await upload(id, 'date,amount,description\n2026-06-05,250.00,a\n2026-06-06,10.00,b\n')).json()).toEqual({ imported: 2, skipped: 0 });
    const again = 'date,amount,description,reference\n2026-06-05,250.00,a,\n2026-06-06,10.00,b,\n2026-06-07,5.00,c,\n';
    expect((await upload(id, again)).json()).toEqual({ imported: 1, skipped: 2 });
    expect((await linesOf(id)).length).toBe(3);
  });

  it('a 0.00 line → skipped 1, nothing stored', async () => {
    const id = await newAccount();
    const res = await upload(id, 'date,amount\n2026-06-05,0.00\n');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ imported: 0, skipped: 1 });
    expect(await linesOf(id)).toHaveLength(0);
    expect((await upload(id, 'date,amount\n2026-06-05,-0\n2026-06-05,12.50\n')).json()).toEqual({ imported: 1, skipped: 1 });
  });

  it("an unknown account → 404 'Account not found', nothing written", async () => {
    const before = await allLines();
    const res = await upload('no-such-account', PORT);
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ detail: 'Account not found' });
    expect(await allLines()).toBe(before);
    // a file of only 0.00 lines still checks the account
    expect((await upload('no-such-account', 'date,amount\n2026-06-05,0\n')).statusCode).toBe(404);
  });

  it("missing amount column → 422 \"CSV must have 'date' and 'amount' columns\"", async () => {
    const id = await newAccount();
    const res = await upload(id, 'date,value\n2026-06-05,1\n');
    expect(res.statusCode).toBe(422);
    expect(res.json()).toEqual({ detail: "CSV must have 'date' and 'amount' columns" });
  });

  it("a bad row 3 → 422 'Bad CSV row 3: …', no line of the file stored", async () => {
    const id = await newAccount();
    const res = await upload(id, 'date,amount\n2026-06-05,1.00\n2026-06-06,NaN\n');
    expect(res.statusCode).toBe(422);
    expect(res.json()).toEqual({ detail: "Bad CSV row 3: invalid amount 'NaN'" });
    expect(await linesOf(id)).toHaveLength(0);
  });

  it("Latin-1 bytes → 422 'The statement file must be UTF-8 text.', nothing stored", async () => {
    const id = await newAccount();
    const res = await upload(id, Buffer.from('date,amount,description\n2026-06-05,1,caf\u00e9\n', 'latin1'));
    expect(res.statusCode).toBe(422);
    expect(res.json()).toEqual({ detail: 'The statement file must be UTF-8 text.' });
    expect(await linesOf(id)).toHaveLength(0);
  });
});

describe('the upload', () => {
  const missingFile = { detail: [{ type: 'missing', loc: ['body', 'file'], msg: 'Field required', input: null }] };

  it("2 MiB + 1 byte → 413 'Statement file is larger than 2 MiB.', nothing written", async () => {
    const id = await newAccount();
    const csv = 'date,amount\n2026-06-05,1\n';
    const padded = (size: number) => Buffer.concat([Buffer.from(csv), Buffer.alloc(size - csv.length, '\n')]);
    const over = await upload(id, padded(MIB2 + 1));
    expect(over.statusCode).toBe(413);
    expect(over.json()).toEqual({ detail: 'Statement file is larger than 2 MiB.' });
    expect(await linesOf(id)).toHaveLength(0);
    // the same file one byte shorter is exactly 2 MiB and is read
    expect((await upload(id, padded(MIB2))).json()).toEqual({ imported: 1, skipped: 0 });
  });

  it("no file part → 422 missing at ['body','file']", async () => {
    const id = await newAccount();
    const fieldOnly = await h.app.inject({ method: 'POST', url: `${BASE}/accounts/${id}/statement-import`, headers: { ...multipart, cookie: admin }, payload: form(null, { fields: { note: 'x' } }) });
    expect(fieldOnly.statusCode).toBe(422);
    expect(fieldOnly.json()).toEqual(missingFile);
    const otherName = await h.app.inject({ method: 'POST', url: `${BASE}/accounts/${id}/statement-import`, headers: { ...multipart, cookie: admin }, payload: form(Buffer.from(PORT), { field: 'statement' }) });
    expect(otherName.statusCode).toBe(422);
    expect(otherName.json()).toEqual(missingFile);
    expect(await linesOf(id)).toHaveLength(0);
  });

  it('a JSON body → the same 422', async () => {
    const id = await newAccount();
    const res = await h.app.inject({ method: 'POST', url: `${BASE}/accounts/${id}/statement-import`, headers: { cookie: admin }, payload: { file: PORT } });
    expect(res.statusCode).toBe(422);
    expect(res.json()).toEqual(missingFile);
  });

  it('11 text fields before the file → 413, nothing written', async () => {
    const id = await newAccount();
    const fields = Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`f${i}`, 'x']));
    const res = await h.app.inject({ method: 'POST', url: `${BASE}/accounts/${id}/statement-import`, headers: { ...multipart, cookie: admin }, payload: form(Buffer.from(PORT), { fields }) });
    expect(res.statusCode).toBe(413);
    expect(await linesOf(id)).toHaveLength(0);
  });

  it("a truncated body → 400 'There was an error parsing the body'", async () => {
    const id = await newAccount();
    const body = form(Buffer.from(PORT));
    const res = await h.app.inject({ method: 'POST', url: `${BASE}/accounts/${id}/statement-import`, headers: { ...multipart, cookie: admin }, payload: body.subarray(0, body.length - 30) });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ detail: 'There was an error parsing the body' });
    expect(await linesOf(id)).toHaveLength(0);
  });

  it('multipart stays in the import scope: a multipart POST /transfers → 415', async () => {
    const res = await h.app.inject({ method: 'POST', url: `${BASE}/transfers`, headers: { ...multipart, cookie: admin }, payload: form(Buffer.from(PORT)) });
    expect(res.statusCode).toBe(415);
  });
});

describe('race', () => {
  it('the same file uploaded twice at once → one {imported: 5}, one {imported: 0, skipped: 5}', async () => {
    const id = await newAccount();
    const five = `date,amount\n${['1', '2', '3', '4', '5'].map((d) => `2026-08-0${d},${d}0.00\n`).join('')}`;
    const replies = await race(h, 'bank_accounts', id, () => [upload(id, five), upload(id, five)]);
    expect(replies.map((r) => r.statusCode)).toEqual([200, 200]);
    const answers = replies.map((r) => r.json() as { imported: number; skipped: number }).sort((a, b) => a.imported - b.imported);
    expect(answers).toEqual([
      { imported: 0, skipped: 5 },
      { imported: 5, skipped: 0 },
    ]);
    expect(await linesOf(id)).toHaveLength(5);
  });
});

describe('statement lines', () => {
  it("statement lines: by date, Python's keys, an unknown account → {items: []}", async () => {
    const id = await newAccount();
    const other = await newAccount();
    await upload(id, 'date,description,amount,reference\n2026-06-07,c,-3.00,R3\n2026-06-05,a,1.00,R1\n2026-06-06,b,2.50,\n2026-06-05,a2,4.00,R4\n');
    await upload(other, 'date,amount\n2026-06-01,9.00\n');
    const res = await linesGet(id);
    expect(res.statusCode).toBe(200);
    const { items } = res.json<{ items: Array<Record<string, unknown>> }>();
    expect(items.map((i) => Object.keys(i))).toEqual(Array(4).fill(['id', 'date', 'description', 'amount', 'reference', 'status', 'matched_gl_line_id']));
    // Python ordered by date only; Node adds id as the tie-break
    const fifth = (await linesOf(id)).filter((l) => l.stmtDate === '2026-06-05').sort((a, b) => (a.id < b.id ? -1 : 1));
    expect(fifth.map((l) => l.description).sort()).toEqual(['a', 'a2']);
    const line = { status: 'UNMATCHED', matched_gl_line_id: null };
    expect(items).toEqual([
      ...fifth.map((l) => ({ id: l.id, date: '2026-06-05', description: l.description, amount: l.description === 'a' ? '1.00' : '4.00', reference: l.description === 'a' ? 'R1' : 'R4', ...line })),
      { id: expect.any(String), date: '2026-06-06', description: 'b', amount: '2.50', reference: '', ...line },
      { id: expect.any(String), date: '2026-06-07', description: 'c', amount: '-3.00', reference: 'R3', ...line },
    ]);
    expect((await linesGet('no-such-account')).json()).toEqual({ items: [] });
  });
});

describe('access', () => {
  const routes = (id: string) => [() => upload(id, PORT, null), () => linesGet(id, null)] as const;

  it('no session → 401 "Not authenticated" on both routes', async () => {
    const id = await newAccount();
    for (const send of routes(id)) {
      const res = await send();
      expect(res.statusCode).toBe(401);
      expect(res.json()).toEqual({ detail: 'Not authenticated' });
    }
    expect(await linesOf(id)).toHaveLength(0);
  });

  it('a cashier → 403 "Accounting access required"; an accountant → 200', async () => {
    const id = await newAccount();
    const cashier = await roleCookie(h.app, h.db, 'CASHIER');
    for (const res of [await upload(id, PORT, cashier), await linesGet(id, cashier)]) {
      expect(res.statusCode).toBe(403);
      expect(res.json()).toEqual({ detail: 'Accounting access required' });
    }
    expect(await linesOf(id)).toHaveLength(0);
    const accountant = await roleCookie(h.app, h.db, 'ACCOUNTANT');
    expect((await upload(id, PORT, accountant)).json()).toEqual({ imported: 2, skipped: 0 });
    expect((await linesGet(id, accountant)).json<{ items: unknown[] }>().items).toHaveLength(2);
  });

  it('a NUL in :account_id → 422 at path.account_id on both routes, nothing written', async () => {
    const before = await allLines();
    for (const res of [await upload('a%00b', PORT), await linesGet('a%00b')]) {
      expect(res.statusCode).toBe(422);
      expect(issues(res)[0]).toMatchObject({ type: 'value_error', loc: ['path', 'account_id'] });
    }
    expect(await allLines()).toBe(before);
  });

  it('an :account_id over 100 characters → 414 FST_ERR_MAX_PARAM_LENGTH on both routes', async () => {
    for (const res of [await upload('x'.repeat(101), PORT), await linesGet('x'.repeat(101))]) {
      expect(res.statusCode).toBe(414);
      expect(res.json()).toMatchObject({ code: 'FST_ERR_MAX_PARAM_LENGTH' });
    }
  });
});
