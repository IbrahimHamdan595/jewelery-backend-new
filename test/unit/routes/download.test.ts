import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';

import { XLSX_MEDIA_TYPE } from '../../../src/core/xlsx.js';
import { safeFilename, sendPdf, sendXlsx } from '../../../src/routes/download.js';
import { readXlsx } from '../../../tools/record/contract-types.js';

describe('download headers', () => {
  it('safeFilename keeps letters, digits, dot, dash and underscore: \'account-53"0/1 ذ\' → \'account-53-0-1--\'', () => {
    expect(safeFilename('account-53"0/1 ذ')).toBe('account-53-0-1--');
    expect(safeFilename('a_b.c-D9')).toBe('a_b.c-D9');
  });

  it('CR, LF, semicolon and an astral character each become one dash', () => {
    expect(safeFilename('a\r\nb;c😀d')).toBe('a--b-c-d');
  });

  it('a writer that fails mid-stream destroys the stream: the client sees a broken download, not a hang', async () => {
    const app = Fastify();
    const bad = { toString: () => { throw new Error('boom'); } } as unknown as string;
    app.get('/', (_req, reply) => sendXlsx(reply, [{ name: 'ok', headers: ['A'], rows: [[1]] }, { name: 'bad', headers: [bad], rows: [] }], 'x'));
    await app.listen({ port: 0, host: '127.0.0.1' });
    const { port } = app.server.address() as { port: number };
    const res = await fetch(`http://127.0.0.1:${port}/`).catch(() => null);
    if (res) await expect(res.arrayBuffer()).rejects.toThrow();
    await app.close();
  });

  it("a writer that rejects is logged as an error by the request logger: 'xlsx stream failed mid-download' with the cause", async () => {
    const lines: string[] = [];
    const app = Fastify({ logger: { level: 'error', stream: { write: (l: string) => void lines.push(l) } } });
    const bad = { toString: () => { throw new Error('boom'); } } as unknown as string;
    app.get('/', (_req, reply) => sendXlsx(reply, [{ name: 'bad', headers: [bad], rows: [] }], 'x'));
    await app.listen({ port: 0, host: '127.0.0.1' });
    const { port } = app.server.address() as { port: number };
    const res = await fetch(`http://127.0.0.1:${port}/`).catch(() => null);
    if (res) await res.arrayBuffer().catch(() => null);
    await app.close();
    expect(lines.join('')).toContain('boom');
    expect(lines.join('')).toContain('"msg":"xlsx stream failed mid-download"');
  });

  it('sendXlsx sets the media type and attachment; filename="kpis-2026-06-01-2026-06-30.xlsx"', async () => {
    const app = Fastify();
    app.get('/', (_req, reply) => sendXlsx(reply, [{ name: 'KPIs', headers: ['A'], rows: [[1]] }], 'kpis-2026-06-01-2026-06-30'));
    const res = await app.inject('/');
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe(XLSX_MEDIA_TYPE);
    expect(res.headers['content-disposition']).toBe('attachment; filename="kpis-2026-06-01-2026-06-30.xlsx"');
    expect((await readXlsx(res.rawPayload)).sheets[0]?.rows).toEqual([['A'], [1]]);
    await app.close();
  });

  it('sendPdf answers the bytes as application/pdf, attachment; filename="bill---------.pdf" for an Arabic bill number', async () => {
    const app = Fastify();
    const body = Buffer.from('%PDF-1.7\n%fake\n');
    app.get('/', (_req, reply) => sendPdf(reply, body, 'bill-فاتورة-٧'));
    const res = await app.inject('/');
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('application/pdf');
    expect(res.headers['content-disposition']).toBe('attachment; filename="bill---------.pdf"');
    expect(res.rawPayload).toEqual(body);
    await app.close();
  });
});
