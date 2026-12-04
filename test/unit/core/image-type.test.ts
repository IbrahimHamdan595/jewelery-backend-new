import { describe, expect, it } from 'vitest';
import { UNSUPPORTED_IMAGE_DETAIL, sniffImage } from '../../../src/core/image-type.js';
import { uploadFixture, type UploadFixture } from '../../../tools/record/upload-fixtures.js';

describe('sniffImage', () => {
  it.each([
    ['jpeg', 'image/jpeg', '.jpg'],
    ['png', 'image/png', '.png'],
    ['gif', 'image/gif', '.gif'],
    ['webp', 'image/webp', '.webp'],
    ['avif', 'image/avif', '.avif'],
  ] as [UploadFixture, string, string][])('%s → %s %s', (name, mime, ext) => {
    expect(sniffImage(uploadFixture(name))).toEqual({ mime, ext });
  });

  it('GIF87a and the avis brand are accepted too', () => {
    expect(sniffImage(Buffer.from('GIF87a......'))?.ext).toBe('.gif');
    expect(sniffImage(Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypavis'), Buffer.alloc(8)]))?.ext).toBe('.avif');
  });

  it.each(['svg', 'text', 'html-as-jpeg', 'heic'] as UploadFixture[])('%s → null', (name) => {
    expect(sniffImage(uploadFixture(name))).toBeNull();
  });

  it('empty, and 3 bytes of JPEG magic padded to 11 → null; 12 bytes of it → jpeg', () => {
    expect(sniffImage(new Uint8Array(0))).toBeNull();
    expect(sniffImage(Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(8)]))).toBeNull();
    expect(sniffImage(Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(9)]))?.ext).toBe('.jpg');
  });

  it('a RIFF that is not WebP, and an ftyp at the wrong offset → null', () => {
    expect(sniffImage(Buffer.from('RIFF....WAVEfmt '))).toBeNull();
    expect(sniffImage(Buffer.from('....ftypmp42....'))).toBeNull();
  });

  it('every part of a signature counts: WEBP without RIFF, ftyp with another brand, a brand without ftyp → null', () => {
    expect(sniffImage(Buffer.from('JUNKxxxxWEBPxxxx'))).toBeNull();
    expect(sniffImage(Buffer.from('....ftypheic....'))).toBeNull();
    expect(sniffImage(Buffer.from('....ftypmif1....'))).toBeNull();
    expect(sniffImage(Buffer.from('....xxxxavif....'))).toBeNull();
    expect(sniffImage(Buffer.from('....xxxxavis....'))).toBeNull();
    expect(sniffImage(Buffer.from('RIFFxxxxWEBPxxxx'))?.ext).toBe('.webp');
  });

  it('the refusal text is pinned', () => {
    expect(UNSUPPORTED_IMAGE_DETAIL).toBe('Only JPEG, PNG, WebP, GIF or AVIF images are allowed');
  });
});
