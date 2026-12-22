// The only file that touches Chromium: one browser per process, a fresh context per document, one document at a
// time by default (the rest wait in order), and a deadline that answers 503.
import type { FastifyBaseLogger } from 'fastify';
import type { Browser, BrowserContext } from 'playwright-core';
import { HttpError } from './http-errors.js';

export type LaunchBrowser = () => Promise<Browser>;
export type PdfRenderer = { render(html: string): Promise<Buffer>; warm(): Promise<void>; close(): Promise<void> };
export const PDF_UNAVAILABLE = 'PDF export is not available on this server.';

// Playwright passes --no-sandbox (chromiumSandbox defaults to false). Accepted: every value is escaped, the CSP blocks
// everything, JavaScript is off, every request is aborted, and the process runs as the non-root `node` user.
const launchChromium: LaunchBrowser = async () =>
  // loaded on first launch: the bundle costs about 170 ms at import, which every app built in tests would pay
  (await import('playwright-core')).chromium.launch({
    args: ['--disable-dev-shm-usage'], // Render cannot enlarge /dev/shm
    handleSIGINT: false, // server.ts alone owns shutdown
    handleSIGTERM: false,
    handleSIGHUP: false,
    timeout: 15_000, // Playwright's 3 min would hold every render behind a hung launch
  });

type Slot = { ready: Promise<void>; granted(): boolean; release(): void };
type Job = { slot: Slot; expired: boolean; launch?: Promise<Browser>; browser?: Browser; context?: BrowserContext; grace?: NodeJS.Timeout };

export function createPdfRenderer(o: {
  log: FastifyBaseLogger;
  launch?: LaunchBrowser;
  // R9: two 10,000-line statements at once peaked at 1.36-1.72 GB (Chromium + Node), above 60 % of the 2 GB instance
  maxConcurrent?: number;
  timeoutMs?: number;
  graceMs?: number;
  closeMs?: number;
}): PdfRenderer {
  const { log, launch = launchChromium, maxConcurrent = 1, timeoutMs = 20_000, graceMs = 5_000, closeMs = 3_000 } = o;
  let closed = false;
  let cached: Promise<Browser> | undefined;
  let active = 0;
  const queue: Array<() => void> = [];

  /** A place among the `maxConcurrent`, first come first served. release() runs once: it leaves the queue or hands the place on. */
  function acquire(): Slot {
    let granted = false;
    let done = false;
    let grant = (): void => {};
    const ready = new Promise<void>((resolve) => {
      grant = () => {
        granted = true;
        resolve();
      };
    });
    if (active < maxConcurrent) {
      active++;
      grant();
    } else queue.push(grant);
    const release = (): void => {
      if (done) return;
      done = true;
      if (!granted) return void queue.splice(queue.indexOf(grant), 1);
      const next = queue.shift();
      if (next) next();
      else active--;
    };
    return { ready, granted: () => granted, release };
  }

  /** The one browser; a failed launch or a disconnect of the current browser clears it, so the next call launches again. */
  function browser(): Promise<Browser> {
    if (closed) return Promise.reject(new Error('the PDF renderer is closed'));
    if (cached) return cached;
    const p: Promise<Browser> = launch().then(
      (b) => {
        // only the current browser's: a replaced one that disconnects late must not drop its successor
        b.on('disconnected', () => {
          if (cached === p) cached = undefined;
        });
        return b;
      },
      (err: unknown) => {
        cached = undefined; // nothing replaces a launch still pending, so it is the current one
        throw err;
      },
    );
    cached = p;
    return p;
  }

  async function work(html: string, s: Job): Promise<Buffer> {
    try {
      await s.slot.ready;
      s.launch = browser();
      s.browser = await s.launch;
      s.context = await s.browser.newContext({ javaScriptEnabled: false });
      if (s.expired) throw new Error('PDF render passed its deadline');
      await s.context.route('**/*', (r) => r.abort());
      const page = await s.context.newPage();
      await page.setContent(html, { waitUntil: 'load', timeout: timeoutMs });
      return await page.pdf({ preferCSSPageSize: true, printBackground: true });
    } finally {
      await s.context?.close().catch(() => {});
      clearTimeout(s.grace);
      s.slot.release();
    }
  }

  /** The deadline: a queued job leaves the queue; a running one has its context closed, and its browser too if that does not settle it. */
  function expire(s: Job): void {
    s.expired = true;
    if (!s.slot.granted()) return s.slot.release();
    void s.context?.close().catch(() => {});
    s.grace = setTimeout(() => {
      // a launch still pending is left alone: it settles within its own 15 s cap and stays the one browser
      if (s.browser) {
        void s.browser.close().catch(() => {});
        if (cached === s.launch) cached = undefined;
      }
      s.slot.release();
    }, graceMs);
  }

  async function withDeadline(html: string): Promise<Buffer> {
    const s: Job = { slot: acquire(), expired: false };
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        expire(s);
        reject(new Error(`PDF render passed ${timeoutMs} ms`));
      }, timeoutMs);
    });
    try {
      return await Promise.race([work(html, s), deadline]);
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    async render(html) {
      try {
        if (closed) throw new Error('the PDF renderer is closed');
        return await withDeadline(html);
      } catch (err) {
        log.error({ err }, 'PDF render failed');
        throw new HttpError(503, PDF_UNAVAILABLE);
      }
    },
    async warm() {
      await browser().catch((err: unknown) => log.error({ err }, 'Chromium launch failed'));
    },
    async close() {
      closed = true;
      const b = await cached?.catch(() => undefined);
      if (!b) return;
      let timer: NodeJS.Timeout | undefined;
      // a wedged Chromium must not hold the shutdown drain; it dies with the process
      const cap = new Promise<void>((resolve) => (timer = setTimeout(resolve, closeMs)));
      await Promise.race([b.close().catch((err: unknown) => log.error({ err }, 'closing Chromium failed')), cap]);
      clearTimeout(timer);
    },
  };
}
