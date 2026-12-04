import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { HttpError } from '../../../src/core/http-errors.js';
import { R2_FAILED_DETAIL, R2_NOT_CONFIGURED_DETAIL, createImageStore } from '../../../src/core/r2.js';
import { sniffImage } from '../../../src/core/image-type.js';
import { startS3Stub, type S3Stub } from '../../../tools/ref/s3-stub.js';
import { uploadFixture } from '../../../tools/record/upload-fixtures.js';
import { testConfig } from '../../helpers/app.js';
import { r2Env } from '../../helpers/catalog.js';

let stub: S3Stub;
beforeAll(async () => {
  stub = await startS3Stub();
});
afterAll(() => stub.close());
beforeEach(() => {
  stub.mode('ok');
  stub.puts = 0;
  stub.objects.clear();
});

const png = uploadFixture('png');
const type = sniffImage(png)!;
const store = (opts?: Parameters<typeof createImageStore>[1]) => createImageStore(testConfig(r2Env(stub)).r2, opts);
const failure = (p: Promise<unknown>) => p.then(() => null, (e: unknown) => e as HttpError);

describe('createImageStore', () => {
  it('puts the bytes with the detected Content-Type under products/<32 hex><ext> and returns the public URL with one slash', async () => {
    const url = await store().putImage(png, type);
    expect(url).toMatch(/^https:\/\/cdn\.example\.test\/products\/[0-9a-f]{32}\.png$/);
    const [key, obj] = [...stub.objects][0]!;
    expect(url.endsWith(`/${key}`)).toBe(true);
    expect(obj.body.equals(png)).toBe(true);
    expect(obj.contentType).toBe('image/png');
  });

  it('R2_PUBLIC_URL with several trailing slashes still gives one slash before products/', async () => {
    const cfg = testConfig(r2Env(stub)).r2!;
    const url = await createImageStore({ ...cfg, publicUrl: 'https://cdn.example.test///' }).putImage(png, type);
    expect(url).toMatch(/^https:\/\/cdn\.example\.test\/products\/[0-9a-f]{32}\.png$/);
  });

  it('stub error → 502 R2_FAILED_DETAIL, after two attempts', async () => {
    stub.mode('error');
    const logged: string[] = [];
    const e = await failure(store({ log: (m) => logged.push(m) }).putImage(png, type));
    expect(e).toMatchObject({ status: 502, detail: R2_FAILED_DETAIL });
    expect(stub.puts).toBe(2);
    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatch(/^R2 put failed: [A-Za-z]+$/);
    expect(logged.join()).not.toMatch(/test-secret|test-key-id|127\.0\.0\.1/);
  });

  it('a hanging R2 is cut off at timeoutMs 300 → 502', async () => {
    stub.mode('hang');
    const t0 = Date.now();
    const e = await failure(store({ timeoutMs: 300 }).putImage(png, type));
    expect(e).toMatchObject({ status: 502, detail: R2_FAILED_DETAIL });
    expect(Date.now() - t0).toBeLessThan(5000);
  });

  it('addresses the bucket in the path, not as a subdomain of the endpoint (forcePathStyle)', async () => {
    const cfg = testConfig(r2Env(stub)).r2!;
    const url = await createImageStore({ ...cfg, endpoint: cfg.endpoint.replace('127.0.0.1', 'localhost') }).putImage(png, type);
    expect(url).toMatch(/\.png$/);
    expect(stub.puts).toBe(1);
  });

  it('the details are pinned', () => {
    expect([R2_NOT_CONFIGURED_DETAIL, R2_FAILED_DETAIL]).toEqual(['R2 storage is not configured', 'R2 upload failed']);
  });

  it('not configured → 503', async () => {
    const e = await failure(createImageStore(null).putImage(png, type));
    expect(e).toMatchObject({ status: 503, detail: R2_NOT_CONFIGURED_DETAIL });
  });
});
