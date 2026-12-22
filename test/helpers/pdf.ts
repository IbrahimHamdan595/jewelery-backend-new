import type { PdfRenderer } from '../../src/core/pdf-renderer.js';

/** A renderer with no Chromium: `render` records the HTML and returns a tiny PDF-looking buffer. */
export function fakePdf(): PdfRenderer & { calls: string[]; warmed: number; closed: number } {
  const f = {
    calls: [] as string[],
    warmed: 0,
    closed: 0,
    async render(html: string): Promise<Buffer> {
      f.calls.push(html);
      return Buffer.from('%PDF-1.7\n%fake\n');
    },
    async warm(): Promise<void> {
      f.warmed++;
    },
    async close(): Promise<void> {
      f.closed++;
    },
  };
  return f;
}
