export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const NOT_AN_IMAGE_DETAIL = 'File must be an image';
export const TOO_LARGE_DETAIL = 'Image too large (max 10 MB)';
export const UNSUPPORTED_IMAGE_DETAIL = 'Only JPEG, PNG, WebP, GIF or AVIF images are allowed';

export type ImageType = {
  mime: 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp' | 'image/avif';
  ext: '.jpg' | '.png' | '.gif' | '.webp' | '.avif';
};

type Check = readonly [offset: number, bytes: readonly number[]];
const ascii = (s: string): number[] => [...s].map((c) => c.charCodeAt(0));
const JPEG: ImageType = { mime: 'image/jpeg', ext: '.jpg' };
const PNG: ImageType = { mime: 'image/png', ext: '.png' };
const GIF: ImageType = { mime: 'image/gif', ext: '.gif' };
const WEBP: ImageType = { mime: 'image/webp', ext: '.webp' };
const AVIF: ImageType = { mime: 'image/avif', ext: '.avif' };

// One row per accepted signature; a row matches when every check matches. SVG, HTML and HEIC match none.
const SIGNATURES: readonly { type: ImageType; checks: readonly Check[] }[] = [
  { type: JPEG, checks: [[0, [0xff, 0xd8, 0xff]]] },
  { type: PNG, checks: [[0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]]] },
  { type: GIF, checks: [[0, ascii('GIF87a')]] },
  { type: GIF, checks: [[0, ascii('GIF89a')]] },
  { type: WEBP, checks: [[0, ascii('RIFF')], [8, ascii('WEBP')]] },
  { type: AVIF, checks: [[4, ascii('ftyp')], [8, ascii('avif')]] },
  { type: AVIF, checks: [[4, ascii('ftyp')], [8, ascii('avis')]] },
];

const MIN_BYTES = 12;
const matches = (head: Uint8Array, [at, bytes]: Check): boolean => bytes.every((b, i) => head[at + i] === b);

/** The image type the first bytes say it is, or null. The client's content type and file name are never consulted. */
export function sniffImage(bytes: Uint8Array): ImageType | null {
  if (bytes.length < MIN_BYTES) return null;
  return SIGNATURES.find((s) => s.checks.every((c) => matches(bytes, c)))?.type ?? null;
}
