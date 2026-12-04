import { Writable } from 'node:stream';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { R2_FAILED_DETAIL, R2_NOT_CONFIGURED_DETAIL } from '../../../src/core/r2.js';
import { buildApp } from '../../../src/app.js';
import { NOT_AN_IMAGE_DETAIL, TOO_LARGE_DETAIL, UNSUPPORTED_IMAGE_DETAIL } from '../../../src/core/image-type.js';
import { startS3Stub, type S3Stub } from '../../../tools/ref/s3-stub.js';
import { multipartBody, type ContractUpload } from '../../../tools/record/contract-types.js';
import { uploadFixture } from '../../../tools/record/upload-fixtures.js';
import { addUser, adminCookie, harness, login, testConfig, sessionOf, type Harness } from '../../helpers/app.js';
import { r2Env } from '../../helpers/catalog.js';

let stub: S3Stub;
let h: Harness;
let bare: Harness; // no R2
let admin: string;
let cashier: string;
const URL_RE = /^https:\/\/cdn\.example\.test\/products\/[0-9a-f]{32}(\.\w+)$/;

beforeAll(async () => {
  stub = await startS3Stub();
  h = await harness(r2Env(stub));
  bare = await harness();
  await addUser(h.db, { email: 'cashier@example.test', password: 'Cashier-Pass-1' });
  admin = await adminCookie(h.app);
  cashier = sessionOf(await login(h.app, 'cashier@example.test', 'Cashier-Pass-1'));
});
afterAll(async () => {
  await h.close();
  await bare.close();
  await stub.close();
});
beforeEach(() => {
  stub.mode('ok');
  stub.puts = 0;
  stub.objects.clear();
});

const upload = (u: ContractUpload, opts: { app?: Harness; cookie?: string | null; cut?: number } = {}) => {
  const { payload, headers } = multipartBody(u);
  return (opts.app ?? h).app.inject({
    method: 'POST',
    url: '/api/products/upload-image',
    headers: { ...headers, ...(opts.cookie === null ? {} : { cookie: opts.cookie ?? admin }) },
    payload: opts.cut ? payload.subarray(0, opts.cut) : payload,
  });
};
const png: ContractUpload = { fixture: 'png', filename: 'a.png', contentType: 'image/png' };
const missingFile = { detail: [{ type: 'missing', loc: ['body', 'file'], msg: 'Field required', input: null }] };

describe('POST /api/products/upload-image', () => {
  it("PNG → 200 {url: 'https://cdn.example.test/products/<32 hex>.png'}; the stub holds exactly the bytes, Content-Type image/png", async () => {
    const res = await upload(png);
    expect(res.statusCode).toBe(200);
    const { url } = res.json<{ url: string }>();
    expect(Object.keys(res.json())).toEqual(['url']);
    expect(url).toMatch(/^https:\/\/cdn\.example\.test\/products\/[0-9a-f]{32}\.png$/);
    const o = stub.objects.get(url.replace('https://cdn.example.test/', ''))!;
    expect(o.body.equals(uploadFixture('png'))).toBe(true);
    expect(o.contentType).toBe('image/png');
  });

  it('the extension and type come from the bytes: a PNG named photo.exe and declared image/jpeg is stored as .png, image/png', async () => {
    const res = await upload({ fixture: 'png', filename: 'photo.exe', contentType: 'image/jpeg' });
    expect(res.statusCode).toBe(200);
    const url = res.json<{ url: string }>().url;
    expect(url).toMatch(/\.png$/);
    expect(stub.objects.get(url.replace('https://cdn.example.test/', ''))?.contentType).toBe('image/png');
  });

  it('JPEG, GIF, WebP and AVIF each keep their own extension', async () => {
    for (const [fixture, ext, mime] of [['jpeg', '.jpg', 'image/jpeg'], ['gif', '.gif', 'image/gif'], ['webp', '.webp', 'image/webp'], ['avif', '.avif', 'image/avif']] as const) {
      const res = await upload({ fixture, filename: 'x', contentType: 'image/png' });
      expect(res.statusCode).toBe(200);
      const url = res.json<{ url: string }>().url;
      expect(url).toMatch(URL_RE);
      expect(url.endsWith(ext)).toBe(true);
      expect(stub.objects.get(url.replace('https://cdn.example.test/', ''))?.contentType).toBe(mime);
    }
  });

  it("exactly 10 MiB → 200; 10 MiB + 1 → 400 'Image too large (max 10 MB)' with no PUT", async () => {
    const big = { filename: 'big.jpg', contentType: 'image/jpeg' };
    const over = await upload({ ...big, fixture: 'jpeg-10mib-plus-1' });
    expect(over.statusCode).toBe(400);
    expect(over.json()).toEqual({ detail: TOO_LARGE_DETAIL });
    expect(stub.puts).toBe(0);
    const ok = await upload({ ...big, fixture: 'jpeg-10mib' });
    expect(ok.statusCode).toBe(200);
    expect(stub.puts).toBe(1);
    expect([...stub.objects.values()][0]!.body.length).toBe(10 * 1024 * 1024);
  });

  it("text/plain → 400 'File must be an image', no PUT", async () => {
    const res = await upload({ fixture: 'text', filename: 'a.txt', contentType: 'text/plain' });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ detail: NOT_AN_IMAGE_DETAIL });
    expect(stub.puts).toBe(0);
  });

  it('SVG declared image/svg+xml, HTML declared image/jpeg, and HEIC declared image/heic → 400 UNSUPPORTED_IMAGE_DETAIL, no PUT (I9)', async () => {
    for (const [fixture, contentType] of [['svg', 'image/svg+xml'], ['html-as-jpeg', 'image/jpeg'], ['heic', 'image/heic']] as const) {
      const res = await upload({ fixture, filename: 'x.jpg', contentType });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({ detail: UNSUPPORTED_IMAGE_DETAIL });
    }
    expect(stub.puts).toBe(0);
  });

  it('R2 not configured → 503 only after the type and size checks', async () => {
    const a = { app: bare, cookie: await adminCookie(bare.app) };
    expect((await upload({ fixture: 'text', filename: 'a', contentType: 'text/plain' }, a)).statusCode).toBe(400);
    expect((await upload({ fixture: 'jpeg-10mib-plus-1', filename: 'a', contentType: 'image/jpeg' }, a)).statusCode).toBe(400);
    expect((await upload({ fixture: 'svg', filename: 'a', contentType: 'image/svg+xml' }, a)).statusCode).toBe(400);
    const res = await upload(png, a);
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ detail: R2_NOT_CONFIGURED_DETAIL });
  });

  it("stub in error mode → 502 'R2 upload failed' with no other text", async () => {
    stub.mode('error');
    const res = await upload(png);
    expect(res.statusCode).toBe(502);
    expect(res.json()).toEqual({ detail: R2_FAILED_DETAIL });
    expect(res.body).not.toMatch(/stub error|InternalError|127\.0\.0\.1|test-secret|test-key-id/);
  });

  it('no session → 401 and a cashier → 403; no PUT', async () => {
    expect((await upload(png, { cookie: null })).statusCode).toBe(401);
    const res = await upload(png, { cookie: cashier });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toEqual({ detail: 'Admin access required' });
    expect(stub.puts).toBe(0);
  });

  it("JSON instead of multipart, or the file under another field name → 422 missing at ['body', 'file']", async () => {
    const json = await h.app.inject({ method: 'POST', url: '/api/products/upload-image', headers: { cookie: admin }, payload: { file: 'x' } });
    expect(json.statusCode).toBe(422);
    expect(json.json()).toEqual(missingFile);
    const other = await upload({ ...png, field: 'photo' });
    expect(other.statusCode).toBe(422);
    expect(other.json()).toEqual(missingFile);
    expect(stub.puts).toBe(0);
  });

  it('multipart is not accepted by other routes: a multipart POST /api/categories → 415', async () => {
    const { payload, headers } = multipartBody(png);
    const res = await h.app.inject({ method: 'POST', url: '/api/categories', headers: { ...headers, cookie: admin }, payload });
    expect(res.statusCode).toBe(415);
    expect(h.app.hasContentTypeParser('multipart/form-data')).toBe(false);
  });

  it('11 text fields before the file → 413, no PUT', async () => {
    const fields = Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`f${i}`, 'x']));
    const res = await upload({ ...png, fields });
    expect(res.statusCode).toBe(413);
    expect(stub.puts).toBe(0);
  });

  it('a field named __proto__ (FST_PROTO_VIOLATION, status 400) is FastAPI\'s 400, not the plugin\'s own error', async () => {
    const { payload, headers } = multipartBody(png);
    const body = Buffer.from(payload.toString('latin1').replace('name="file"', 'name="__proto__"'), 'latin1');
    const bad = await h.app.inject({ method: 'POST', url: '/api/products/upload-image', headers: { ...headers, cookie: admin }, payload: body });
    expect(bad.statusCode).toBe(400);
    expect(bad.json()).toEqual({ detail: 'There was an error parsing the body' });
  });

  it('a second file part is never read: one PUT, the first part stored', async () => {
    const one = multipartBody(png);
    const closing = Buffer.byteLength('\r\n------jewelry-contract-boundary--\r\n');
    const second = multipartBody({ ...png, fixture: 'jpeg' }).payload;
    // the closing delimiter of part one is dropped; "\r\n" then starts the second part's "--boundary"
    const two = Buffer.concat([one.payload.subarray(0, one.payload.length - closing), Buffer.from('\r\n'), second]);
    const res = await h.app.inject({ method: 'POST', url: '/api/products/upload-image', headers: { ...one.headers, cookie: admin }, payload: two });
    expect(res.statusCode).toBe(200);
    expect(stub.puts).toBe(1);
    expect([...stub.objects.values()][0]!.body.equals(uploadFixture('png'))).toBe(true);
  });

  it('a truncated body → 400 "There was an error parsing the body", no PUT', async () => {
    const full = multipartBody(png).payload.length;
    const res = await upload(png, { cut: full - 40 });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ detail: 'There was an error parsing the body' });
    expect(stub.puts).toBe(0);
  });

  it('a multipart body with no boundary in the header → 400 "There was an error parsing the body"', async () => {
    const res = await h.app.inject({
      method: 'POST',
      url: '/api/products/upload-image',
      headers: { 'content-type': 'multipart/form-data', cookie: admin },
      payload: 'garbage',
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ detail: 'There was an error parsing the body' });
    expect(stub.puts).toBe(0);
  });

  it('auth comes before the body: no session + 10 MiB + 1 → 401, a cashier + text → 403', async () => {
    expect((await upload({ fixture: 'jpeg-10mib-plus-1', filename: 'a', contentType: 'image/jpeg' }, { cookie: null })).statusCode).toBe(401);
    expect((await upload({ fixture: 'text', filename: 'a', contentType: 'text/plain' }, { cookie: cashier })).statusCode).toBe(403);
  });

  it('a trace-level log line carries no cookie or authorization value', async () => {
    const token = admin.split('=')[1]!;
    let out = '';
    const logStream = new Writable({
      write(chunk: Buffer, _enc, cb) {
        out += chunk.toString();
        cb();
      },
    });
    const app = await buildApp({ config: testConfig({ ...r2Env(stub), DATABASE_URL: h.url, ENVIRONMENT: 'development', LOG_LEVEL: 'trace' }), logStream });
    try {
      const { payload, headers } = multipartBody(png);
      const res = await app.inject({ method: 'POST', url: '/api/products/upload-image', headers: { ...headers, cookie: admin, authorization: `Bearer ${token}` }, payload });
      expect(res.statusCode).toBe(200);
    } finally {
      await app.close();
    }
    expect(out).toContain('busboyOptions'); // the line exists, so the check below is not vacuous
    expect(out).not.toContain(token);
  });

  it('the app wires the R2 failure log: one error line naming the error class, no secret', async () => {
    let out = '';
    const logStream = new Writable({
      write(chunk: Buffer, _enc, cb) {
        out += chunk.toString();
        cb();
      },
    });
    const app = await buildApp({ config: testConfig({ ...r2Env(stub), DATABASE_URL: h.url, ENVIRONMENT: 'development', LOG_LEVEL: 'error' }), logStream });
    stub.mode('error');
    try {
      const { payload, headers } = multipartBody(png);
      const res = await app.inject({ method: 'POST', url: '/api/products/upload-image', headers: { ...headers, cookie: admin }, payload });
      expect(res.statusCode).toBe(502);
    } finally {
      await app.close();
    }
    expect(out).toMatch(/R2 put failed: \w+/);
    expect(out).not.toMatch(/test-secret|test-key-id/);
  });

  it('a trailing slash answers 404', async () => {
    expect((await h.app.inject({ method: 'POST', url: '/api/products/upload-image/', headers: { cookie: admin } })).statusCode).toBe(404);
  });
});
