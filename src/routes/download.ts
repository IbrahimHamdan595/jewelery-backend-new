import { PassThrough } from 'node:stream';

import type { FastifyReply } from 'fastify';

import { XLSX_MEDIA_TYPE, writeXlsx, type Sheet } from '../core/xlsx.js';

/** Keeps letters, digits, dot, dash and underscore, one dash per code point replaced. */
export const safeFilename = (name: string): string => name.replace(/[^A-Za-z0-9._-]/gu, '-');

/** Python's headers: the media type and `attachment; filename="…"`. */
export function attachment(reply: FastifyReply, filename: string, mediaType: string): FastifyReply {
  return reply.type(mediaType).header('content-disposition', `attachment; filename="${safeFilename(filename)}"`);
}

export function sendXlsx(reply: FastifyReply, sheets: Sheet[], baseName: string): FastifyReply {
  attachment(reply, `${baseName}.xlsx`, XLSX_MEDIA_TYPE);
  const pass = new PassThrough();
  writeXlsx(sheets, pass).catch((e: unknown) => {
    const err = e instanceof Error ? e : new Error(String(e));
    reply.log.error({ err }, 'xlsx stream failed mid-download');
    pass.destroy(err);
  });
  return reply.send(pass);
}

export const sendPdf = (reply: FastifyReply, body: Buffer, name: string): FastifyReply =>
  attachment(reply, `${name}.pdf`, 'application/pdf').send(body);
