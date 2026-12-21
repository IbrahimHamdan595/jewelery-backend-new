import multipart, { type MultipartFile } from '@fastify/multipart';
import type { FastifyRequest } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { HttpError, MISSING, type ValidationDetail } from '../../core/http-errors.js';
import { MAX_IMAGE_BYTES, NOT_AN_IMAGE_DETAIL, TOO_LARGE_DETAIL, UNSUPPORTED_IMAGE_DETAIL, sniffImage } from '../../core/image-type.js';
import type { ImageStore } from '../../core/r2.js';
import type { AuthHooks } from '../../plugins/auth.js';

const BAD_BODY = 'There was an error parsing the body';
const MISSING_FILE: ValidationDetail[] = [{ type: MISSING.type, loc: ['body', 'file'], msg: MISSING.msg, input: null }];

// bodyLimit does not cover multipart: these bound what one request can make the server hold (one file, a few small fields)
const LIMITS = { fileSize: MAX_IMAGE_BYTES, files: 1, fields: 10, fieldSize: 1024, parts: 11 };

/** Limit errors (FST_*, 413) keep their status; every other multipart failure (truncated or malformed body) is FastAPI's 400. */
export function parseFailure(e: unknown): unknown {
  const err = e as { code?: string; statusCode?: number };
  if (err.statusCode === 413 && String(err.code).startsWith('FST_')) return e;
  return new HttpError(400, BAD_BODY);
}

/** The part named `file`; a JSON body, no file or another name → 422 MISSING_FILE; a broken multipart body → parseFailure. */
export async function filePart(req: FastifyRequest): Promise<MultipartFile> {
  const part = req.isMultipart()
    ? await req.file().catch((e: unknown) => {
        throw parseFailure(e);
      })
    : undefined;
  if (part?.fieldname !== 'file') {
    part?.file.resume();
    throw new HttpError(422, MISSING_FILE);
  }
  return part;
}

export const productUploadRoutes: FastifyPluginAsyncZod<{ auth: AuthHooks; images: ImageStore }> = async (app, { auth, images }) => {
  // this scope only: every other route keeps answering 415 to multipart
  await app.register(multipart, { limits: LIMITS });

  app.post(
    '/upload-image',
    { preValidation: auth.requireAdmin, schema: { response: { 200: z.object({ url: z.string() }) } } },
    async (req) => {
      const part = await filePart(req);
      if (!part.mimetype.startsWith('image/')) {
        part.file.resume();
        throw new HttpError(400, NOT_AN_IMAGE_DETAIL);
      }
      // shortcut: buffers ≤10 MiB per upload; stream with @aws-sdk/lib-storage if uploads grow
      // busboy stops at fileSize, so the buffer never passes 10 MiB; toBuffer then rejects the truncated file
      const bytes = await part.toBuffer().catch((e: unknown) => {
        throw (e as { code?: string }).code === 'FST_REQ_FILE_TOO_LARGE' ? new HttpError(400, TOO_LARGE_DETAIL) : parseFailure(e);
      });
      const type = sniffImage(bytes);
      if (!type) throw new HttpError(400, UNSUPPORTED_IMAGE_DETAIL);
      return { url: await images.putImage(bytes, type) };
    },
  );
};
