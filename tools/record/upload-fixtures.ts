/** Tiny real images and look-alikes for the upload tests, and bank statement CSVs, for the contract recordings. */
export type UploadFixture =
  | 'png' | 'jpeg' | 'gif' | 'webp' | 'avif' | 'heic' | 'svg' | 'text' | 'html-as-jpeg' | 'jpeg-10mib' | 'jpeg-10mib-plus-1'
  | 'stmt-bank' | 'stmt-vault-twins' | 'stmt-no-amount' | 'stmt-bad-date' | 'stmt-latin1' | 'stmt-nan' | 'stmt-zero';

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const GIF = 'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
const WEBP = 'UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==';
const JPEG = '/9j/4AAQSkZJRgABAQAASABIAAD/4QBMRXhpZgAATU0AKgAAAAgAAYdpAAQAAAABAAAAGgAAAAAAA6ABAAMAAAABAAEAAKACAAQAAAABAAAAAaADAAQAAAABAAAAAQAAAAD/7QA4UGhvdG9zaG9wIDMuMAA4QklNBAQAAAAAAAA4QklNBCUAAAAAABDUHYzZjwCyBOmACZjs+EJ+/8AAEQgAAQABAwEiAAIRAQMRAf/EAB8AAAEFAQEBAQEBAAAAAAAAAAABAgMEBQYHCAkKC//EALUQAAIBAwMCBAMFBQQEAAABfQECAwAEEQUSITFBBhNRYQcicRQygZGhCCNCscEVUtHwJDNicoIJChYXGBkaJSYnKCkqNDU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6g4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2drh4uPk5ebn6Onq8fLz9PX29/j5+v/EAB8BAAMBAQEBAQEBAQEAAAAAAAABAgMEBQYHCAkKC//EALURAAIBAgQEAwQHBQQEAAECdwABAgMRBAUhMQYSQVEHYXETIjKBCBRCkaGxwQkjM1LwFWJy0QoWJDThJfEXGBkaJicoKSo1Njc4OTpDREVGR0hJSlNUVVZXWFlaY2RlZmdoaWpzdHV2d3h5eoKDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uLj5OXm5+jp6vLz9PX29/j5+v/bAEMAAgICAgICAwICAwUDAwMFBgUFBQUGCAYGBgYGCAoICAgICAgKCgoKCgoKCgwMDAwMDA4ODg4ODw8PDw8PDw8PD//bAEMBAgICBAQEBwQEBxALCQsQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEP/dAAQAAf/aAAwDAQACEQMRAD8A+mKKKK/Kz/QA/9k=';
const MIB10 = 10 * 1024 * 1024;

const b64 = (s: string): Buffer => Buffer.from(s, 'base64');
/** The JPEG zero-padded to `size` bytes (still sniffs as JPEG). */
const padded = (size: number): Buffer => Buffer.concat([b64(JPEG), Buffer.alloc(size - b64(JPEG).length)]);
/** An ISO-BMFF ftyp box with the given brand: a header, not a decodable image. */
const ftyp = (brand: string): Buffer => Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from(`ftyp${brand}`), Buffer.alloc(12)]);

/** CSV rows, one per line, each ending in LF. */
const rows = (...lines: string[]): Buffer => Buffer.from(lines.map((l) => `${l}\n`).join(''));

const FIXTURES: Record<UploadFixture, () => Buffer> = {
  png: () => b64(PNG),
  jpeg: () => b64(JPEG),
  gif: () => b64(GIF),
  webp: () => b64(WEBP),
  avif: () => ftyp('avif'),
  heic: () => ftyp('heic'),
  svg: () => Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'),
  text: () => Buffer.from('hello'),
  'html-as-jpeg': () => Buffer.from('<html><script>alert(1)</script></html>'),
  'jpeg-10mib': () => padded(MIB10),
  'jpeg-10mib-plus-1': () => padded(MIB10 + 1),
  'stmt-bank': () =>
    rows(
      '\uFEFFDate,Description,Amount,Reference',
      '2026-12-03,card settlement,100.00,C1',
      '2026-12-05,deposit,250.00,D1',
      '2026-12-12,Electric Co,-100.00,E1',
      '2026-12-20,VAT,-20.00,V1',
      '2026-12-28,bank fee,-5.00,F1',
    ),
  'stmt-vault-twins': () => rows('date,description,amount,reference', '2026-12-15,cash deposit,500.00,T1', '2026-12-15,cash deposit,500.00,T1'),
  'stmt-no-amount': () => rows('date,description', '2026-12-07,x'),
  'stmt-bad-date': () => rows('date,amount', '2026-13-01,1.00'),
  // é as the one Latin-1 byte 0xE9, which is not UTF-8
  'stmt-latin1': () => Buffer.concat([Buffer.from('date,description,amount\n2026-12-07,caf'), Buffer.from([0xe9]), Buffer.from(',1.00\n')]),
  'stmt-nan': () => rows('date,amount', '2026-12-07,NaN'),
  'stmt-zero': () => rows('date,amount', '2026-12-07,0.00'),
};

export const uploadFixture = (name: UploadFixture): Buffer => FIXTURES[name]();
