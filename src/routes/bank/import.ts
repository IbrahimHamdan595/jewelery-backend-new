import multipart from '@fastify/multipart';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { importStatement, readStatementCsv } from '../../core/bank-statements.js';
import { HttpError } from '../../core/http-errors.js';
import type { Db } from '../../db/client.js';
import type { AuthHooks } from '../../plugins/auth.js';
import { filePart, parseFailure } from '../products/upload.js';
import { accountParams } from './schemas.js';

const TOO_LARGE = 'Statement file is larger than 2 MiB.';
// bodyLimit does not cover multipart: Phase 5's shape, one file of at most 2 MiB and a few small fields
const LIMITS = { fileSize: 2 * 1024 * 1024, files: 1, fields: 10, fieldSize: 1024, parts: 11 };

/** /api/accounting/bank: the CSV statement import (S7), the only multipart scope of the bank routes. */
export const bankImportRoutes: FastifyPluginAsyncZod<{ db: Db; auth: AuthHooks }> = async (app, { db, auth }) => {
  // this scope only: every other route keeps answering 415 to multipart
  await app.register(multipart, { limits: LIMITS });

  app.post('/accounts/:account_id/statement-import', { preValidation: auth.requireAccounting, schema: { params: accountParams } }, async (req) => {
    const part = await filePart(req);
    // busboy stops at fileSize, so the buffer never passes 2 MiB; toBuffer then rejects the truncated file
    const bytes = await part.toBuffer().catch((e: unknown) => {
      throw (e as { code?: string }).code === 'FST_REQ_FILE_TOO_LARGE' ? new HttpError(413, TOO_LARGE) : parseFailure(e);
    });
    const read = readStatementCsv(bytes);
    return db.transaction((tx) => importStatement(tx, req.params.account_id, read));
  });
};
