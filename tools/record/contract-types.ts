import ExcelJS from 'exceljs';

import { XLSX_MEDIA_TYPE } from '../../src/core/xlsx.js';
import type { FeedMode } from '../ref/feed-stub.js';

import { uploadFixture, type UploadFixture } from './upload-fixtures.js';

/** Shapes and helpers shared by the recorder (this folder) and the replay (test/helpers/contract.ts). */

export type ContractRequest = {
  name: string;
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  path: string;
  body?: unknown;
  /** Sent as given, over the defaults: a fixed X-Forwarded-For, a hand-made Cookie, a Content-Type with no body. */
  headers?: Record<string, string>;
  /** 'none' sends nothing from the cookie jar; the default sends it. */
  cookies?: 'jar' | 'none';
  /** Recorder only: wait this long first, so the reference app's background audit writes land before this step. */
  pauseMs?: number;
  /** Recorder and replay: switch the gold feed stub to this mode before the step. */
  feed?: FeedMode;
  /** A multipart file upload instead of a JSON body; sent by the recorder and the replay with the same bytes (multipartBody). */
  upload?: ContractUpload;
  /** Recorder and replay: a name → a dot path into this step's JSON answer ("id", "lines.0.id"); a later path's {name} gets that side's own value. */
  capture?: Record<string, string>;
};

/** A Set-Cookie as recorded: the value masked (only whether it is empty counts), attribute names lower-cased. */
export type RecordedCookie = { name: string; value: '' | '<masked>'; attributes: Record<string, string | true> };
/** contentDisposition is recorded when the header is present, and compared only when the recorded step has it. */
export type RecordedResponse = { status: number; contentType: string; body: unknown; setCookies?: RecordedCookie[]; contentDisposition?: string };
export type RecordedStep = { name: string; request: ContractRequest; response: RecordedResponse };
export type Recording = { phase: string; recordedAt: string; steps: RecordedStep[] };

export type ParsedCookie = { name: string; value: string; attributes: Record<string, string | true> };
export type CookieJar = Map<string, string>;

/** Sent on every step by both sides, so the user_agent columns match. */
export const DEFAULT_HEADERS: Readonly<Record<string, string>> = { 'user-agent': 'jewelry-contract' };

const fill = (s: string, vars: Map<string, string>, encode: (v: string) => string): string =>
  s.replace(/\{(\w+)\}/g, (_, name: string) => {
    const v = vars.get(name);
    if (v === undefined) throw new Error(`unknown capture {${name}}`);
    return encode(v);
  });

/** The step's path with each {name} replaced by its captured value; the recording keeps the template, so each side fills it alone. */
export function fillPath(path: string, vars: Map<string, string>): string {
  return fill(path, vars, encodeURIComponent);
}

/** The step's JSON body with each {name} in its strings replaced, unencoded, as fillPath does for the path. */
export function fillBody(body: unknown, vars: Map<string, string>): unknown {
  if (typeof body === 'string') return fill(body, vars, (v) => v);
  if (Array.isArray(body)) return body.map((x) => fillBody(x, vars));
  if (body !== null && typeof body === 'object') return Object.fromEntries(Object.entries(body).map(([k, x]) => [k, fillBody(x, vars)]));
  return body;
}

/** Stores each captured value from a JSON answer; a path the body does not hold throws, so a later step never runs on a stale id. */
export function captureVars(body: unknown, capture: Record<string, string> | undefined, vars: Map<string, string>): void {
  for (const [name, path] of Object.entries(capture ?? {})) {
    const v = path.split('.').reduce<unknown>((o, k) => (o !== null && typeof o === 'object' ? (o as Record<string, unknown>)[k] : undefined), body);
    if (typeof v !== 'string' && typeof v !== 'number') throw new Error(`capture {${name}}: no "${path}" in the answer`);
    vars.set(name, String(v));
  }
}

/** A PDF's bytes differ by renderer (WeasyPrint, Chromium), so only whether it starts as a PDF is recorded. */
const pdfMark = (text: string): string => (text.startsWith('%PDF-') ? '<pdf>' : '<not a pdf>');

/** Splits a response into media type (no charset) and body: parsed JSON, a PDF mark, else text. */
export function readBody(contentTypeHeader: string, text: string): { contentType: string; body: unknown } {
  const contentType = (contentTypeHeader.split(';')[0] ?? '').trim();
  if (contentType === 'application/pdf') return { contentType, body: pdfMark(text) };
  return { contentType, body: contentType === 'application/json' && text ? JSON.parse(text) : text };
}

/** As readBody, but an Excel answer is read as its cells (readXlsx), so no binary reaches a recording. */
export async function readAnswer(contentTypeHeader: string, bytes: Uint8Array): Promise<{ contentType: string; body: unknown }> {
  const read = readBody(contentTypeHeader, contentTypeHeader.split(';')[0]?.trim() === XLSX_MEDIA_TYPE ? '' : new TextDecoder().decode(bytes));
  return read.contentType === XLSX_MEDIA_TYPE ? { ...read, body: await readXlsx(bytes) } : read;
}

/** "name=value; Attr=x; Flag" with attribute names lower-cased. Starlette's quoted empty value ("") is empty. */
export function parseSetCookie(header: string): ParsedCookie {
  const [pair = '', ...attrs] = header.split(';').map((s) => s.trim());
  const eq = pair.indexOf('=');
  const value = eq < 0 ? '' : pair.slice(eq + 1);
  const attributes = Object.fromEntries(
    attrs.filter(Boolean).map((a): [string, string | true] => {
      const i = a.indexOf('=');
      return i < 0 ? [a.toLowerCase(), true] : [a.slice(0, i).toLowerCase(), a.slice(i + 1)];
    }),
  );
  return { name: eq < 0 ? pair : pair.slice(0, eq), value: value === '""' ? '' : value, attributes };
}

/** What is compared: the value is a session token and Expires a clock reading, so only their presence counts; SameSite's case differs between Starlette and Node. */
export function maskCookie(c: ParsedCookie): RecordedCookie {
  const attributes = { ...c.attributes };
  if (typeof attributes.samesite === 'string') attributes.samesite = attributes.samesite.toLowerCase();
  if ('expires' in attributes) attributes.expires = '<masked>';
  return { name: c.name, value: c.value === '' ? '' : '<masked>', attributes };
}

/** Keeps the latest value per name; an empty value or Max-Age=0 deletes. */
export function updateJar(jar: CookieJar, cookies: ParsedCookie[]): void {
  for (const c of cookies) {
    if (c.value === '' || c.attributes['max-age'] === '0') jar.delete(c.name);
    else jar.set(c.name, c.value);
  }
}

/** Defaults, a JSON content type when there is a body, the jar's cookies unless the step says none, then the step's own headers. */
export function requestHeaders(r: ContractRequest, jar: CookieJar): Record<string, string> {
  const cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
  return {
    ...DEFAULT_HEADERS,
    ...(r.body !== undefined ? { 'content-type': 'application/json' } : {}),
    ...(r.upload ? multipartBody(r.upload).headers : {}),
    ...(cookie && r.cookies !== 'none' ? { cookie } : {}),
    ...r.headers,
  };
}

/** A multipart upload step: the fixture's bytes sent as `field` (default "file"), after any plain `fields`. */
export type ContractUpload = {
  fixture: UploadFixture;
  filename: string;
  contentType: string;
  field?: string;
  fields?: Record<string, string>;
};

/** The multipart body and its Content-Type for an upload step; the one builder for the tests and the recorder. */
export function multipartBody(u: ContractUpload): { payload: Buffer; headers: { 'content-type': string } } {
  const boundary = '----jewelry-contract-boundary';
  const crlf = '\r\n';
  const fields = Object.entries(u.fields ?? {}).map(([k, v]) => `--${boundary}${crlf}Content-Disposition: form-data; name="${k}"${crlf}${crlf}${v}${crlf}`);
  const head = `${fields.join('')}--${boundary}${crlf}Content-Disposition: form-data; name="${u.field ?? 'file'}"; filename="${u.filename}"${crlf}Content-Type: ${u.contentType}${crlf}${crlf}`;
  const payload = Buffer.concat([Buffer.from(head), uploadFixture(u.fixture), Buffer.from(`${crlf}--${boundary}--${crlf}`)]);
  return { payload, headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}

/** An Excel answer as its cells: rows from 1 to the last, columns from 1 to the sheet's last used one; empty cells are null; `bold` lists the rows whose first cell is bold. */
export type XlsxBody = { sheets: { name: string; rows: (string | number | null)[][]; bold: number[] }[] };

export async function readXlsx(bytes: ArrayBuffer | Uint8Array): Promise<XlsxBody> {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(bytes as Parameters<typeof workbook.xlsx.load>[0]);
  return {
    sheets: workbook.worksheets.map((ws) => {
      const rows: XlsxBody['sheets'][number]['rows'] = [];
      const bold: number[] = [];
      const width = ws.columnCount; // a getter that scans every row: read once
      for (let r = 1; r <= ws.rowCount; r++) {
        const row = ws.getRow(r);
        rows.push(Array.from({ length: width }, (_, c) => {
          const v = row.getCell(c + 1).value;
          return typeof v === 'number' || (typeof v === 'string' && v !== '') ? v : null;
        }));
        if (row.getCell(1).font?.bold) bold.push(r);
      }
      return { name: ws.name, rows, bold };
    }),
  };
}
