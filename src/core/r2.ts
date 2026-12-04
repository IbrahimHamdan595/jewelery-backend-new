import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import type { Config } from '../config.js';
import { HttpError } from './http-errors.js';
import { newId } from './ids.js';
import type { ImageType } from './image-type.js';

export const R2_NOT_CONFIGURED_DETAIL = 'R2 storage is not configured';
export const R2_FAILED_DETAIL = 'R2 upload failed';

export type ImageStore = { putImage(body: Buffer, type: ImageType): Promise<string> };

/** One S3 client for the app's life. A failure is logged by error name only: never the credentials, endpoint or SDK message. */
export function createImageStore(cfg: Config['r2'], opts: { timeoutMs?: number; log?: (msg: string) => void } = {}): ImageStore {
  if (!cfg) {
    return { putImage: () => Promise.reject(new HttpError(503, R2_NOT_CONFIGURED_DETAIL)) };
  }
  const client = new S3Client({
    region: 'auto',
    endpoint: cfg.endpoint,
    credentials: { accessKeyId: cfg.accessKeyId, secretAccessKey: cfg.secretAccessKey },
    forcePathStyle: true,
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
    maxAttempts: 2,
    requestHandler: { connectionTimeout: 3000, requestTimeout: opts.timeoutMs ?? 15000, throwOnRequestTimeout: true },
  });
  const base = cfg.publicUrl.replace(/\/+$/, '');
  return {
    async putImage(body, type) {
      const key = `products/${newId()}${type.ext}`;
      try {
        await client.send(new PutObjectCommand({ Bucket: cfg.bucket, Key: key, Body: body, ContentType: type.mime, ContentLength: body.length }));
      } catch (e) {
        opts.log?.(`R2 put failed: ${e instanceof Error ? e.name : 'unknown'}`);
        throw new HttpError(502, R2_FAILED_DETAIL);
      }
      return `${base}/${key}`;
    },
  };
}
