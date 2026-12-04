import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { pathToFileURL } from 'node:url';

export type S3Stub = {
  endpoint: string;
  bucket: string;
  objects: Map<string, { body: Buffer; contentType: string }>;
  /** PUTs received, answered or not. */
  puts: number;
  mode(m: 'ok' | 'error' | 'hang'): void;
  close(): Promise<void>;
};

const S3_ERROR = '<?xml version="1.0" encoding="UTF-8"?><Error><Code>InternalError</Code><Message>stub error</Message></Error>';

/** A path-style S3 on 127.0.0.1: PUT /<bucket>/<key> stores, GET serves. For tests and local runs; never a real bucket. */
export async function startS3Stub(port = 0, bucket = 'photos'): Promise<S3Stub> {
  let mode: 'ok' | 'error' | 'hang' = 'ok';
  const objects: S3Stub['objects'] = new Map();
  const stub = { bucket, objects, puts: 0 } as S3Stub;
  const prefix = `/${bucket}/`;
  const put = (key: string, req: IncomingMessage, res: ServerResponse): void => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      stub.puts++;
      if (mode === 'hang') return;
      if (mode === 'error') {
        res.writeHead(500, { 'content-type': 'application/xml' }).end(S3_ERROR);
        return;
      }
      objects.set(key, { body: Buffer.concat(chunks), contentType: req.headers['content-type'] ?? '' });
      res.writeHead(200, { etag: '"stub"' }).end();
    });
  };
  const get = (key: string | null, res: ServerResponse): void => {
    const o = key === null ? undefined : objects.get(key);
    res.writeHead(o ? 200 : 404, o ? { 'content-type': o.contentType } : {}).end(o?.body);
  };
  const server: Server = createServer((req, res) => {
    const path = decodeURIComponent((req.url ?? '').split('?')[0] ?? '');
    const key = path.startsWith(prefix) ? path.slice(prefix.length) : null;
    if (req.method === 'GET') get(key, res);
    else if (req.method === 'PUT' && key !== null) put(key, req, res);
    else res.writeHead(400).end();
  });
  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
  stub.endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  stub.mode = (m) => {
    mode = m;
  };
  stub.close = () =>
    new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  return stub;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const s = await startS3Stub(8098);
  console.log(`S3 stub on ${s.endpoint}, bucket ${s.bucket}`);
}
