import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyBaseLogger } from 'fastify';
import { chromium, type Browser } from 'playwright-core';
import { afterAll, describe, expect, it, vi, type Mock } from 'vitest';
import { buildApp } from '../../../src/app.js';
import type { StatementOut } from '../../../src/core/ar.js';
import { statementHtml } from '../../../src/core/pdf-documents.js';
import { createPdfRenderer, type LaunchBrowser } from '../../../src/core/pdf-renderer.js';
import { sendPdf } from '../../../src/routes/download.js';
import { TEST_JWT_SECRET, testConfig } from '../../helpers/app.js';
import { fakePdf } from '../../helpers/pdf.js';

const UNAVAILABLE = { status: 503, detail: 'PDF export is not available on this server.' };
const SIMPLE = '<!DOCTYPE html><html><body><h1>Account Statement</h1><p>Opening balance 0.00</p></body></html>';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const log = () => ({ info: vi.fn(), error: vi.fn() }) as unknown as FastifyBaseLogger & { error: Mock };
const isPdf = (b: Buffer) => b.subarray(0, 5).toString('latin1') === '%PDF-';
const pages = (b: Buffer) => (b.toString('latin1').match(/\/Type \/Page(?!s)/g) ?? []).length;
const TWO_PAGES = '<style>.b{break-before:page}</style><div>a</div><div class="b">b</div>';

// CI installs fonts-noto-core. fc-list is an accurate signal on Linux only: on macOS it lists the font before CoreText,
// which Chromium draws with, has it registered.
const hasNotoNaskh = (() => {
  try {
    return execFileSync('fc-list', { encoding: 'utf8' }).includes('Noto Naskh Arabic');
  } catch {
    return false;
  }
})();

describe('real Chromium', () => {
  const real = createPdfRenderer({ log: log() });
  afterAll(() => real.close());

  it('renders a PDF: the buffer starts with %PDF- and is over 1500 bytes', async () => {
    const buf = await real.render(SIMPLE);
    expect(isPdf(buf)).toBe(true);
    expect(buf.length).toBeGreaterThan(1500);
  });

  it.skipIf(!process.env.CI && !hasNotoNaskh)('Arabic text is drawn with Noto Naskh Arabic: the PDF names NotoNaskhArabic', async () => {
    const s: StatementOut = {
      customer_id: 'c1', from: '2026-06-01', until: '2026-06-30', currency: 'USD', opening_balance: '0.00',
      events: [{ date: '2026-06-05', kind: 'invoice', ref: 'INV-1', debit: '1000.00', credit: '0.00', balance: '1000.00' }],
      closing_balance: '1000.00',
    };
    const buf = await real.render(statementHtml(s, 'محمد العامل', 'ar'));
    expect(buf.includes('NotoNaskhArabic')).toBe(true);
  });

  it('nothing is fetched: an img, a stylesheet and a script pointing at a local HTTP server leave its hit count at 0, and the PDF still renders', async () => {
    const hits: string[] = [];
    const server = createServer((req, res) => {
      hits.push(req.url ?? '');
      res.end('x');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const u = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      // raw HTML without pdfDocument's CSP: the renderer alone must stop every fetch
      const buf = await real.render(`<!DOCTYPE html><html><head>
        <link rel="stylesheet" href="${u}/link.css">
        <style>@import url("${u}/import.css"); body { background: url("${u}/bg.png"); }</style>
        <script src="${u}/script.js"></script>
        </head><body><img src="${u}/img.png"><iframe src="${u}/frame.html"></iframe>
        <script>fetch('${u}/f')</script><p>body</p></body></html>`);
      expect(hits).toEqual([]);
      expect(isPdf(buf)).toBe(true);
    } finally {
      await new Promise((r) => server.close(r));
    }
  });

  it('a file:// stylesheet is not applied', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pdf-css-'));
    writeFileSync(join(dir, 'x.css'), '.b{break-before:page}');
    try {
      const inline = await real.render(TWO_PAGES);
      expect(pages(inline)).toBe(2); // the control: the rule applied breaks the page
      const linked = await real.render(`<link rel=stylesheet href="file://${dir}/x.css"><div>a</div><div class="b">b</div>`);
      expect(pages(linked)).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('JavaScript is off: an inline script that would add a second page leaves one', async () => {
    expect(pages(await real.render(TWO_PAGES))).toBe(2); // the control: the markup the script writes breaks the page
    expect(pages(await real.render(`<div>a</div><script>document.write(${JSON.stringify(TWO_PAGES)})</script>`))).toBe(1);
  });

  it('one browser serves many renders: three renders, one launch', async () => {
    const launch = vi.fn(() => chromium.launch());
    const r = createPdfRenderer({ log: log(), launch, maxConcurrent: 2 }); // two wait on the one launch together
    try {
      const bufs = await Promise.all([r.render(SIMPLE), r.render(SIMPLE), r.render(SIMPLE)]);
      expect(bufs.every(isPdf)).toBe(true);
      expect(launch).toHaveBeenCalledTimes(1);
    } finally {
      await r.close();
    }
  });

  it('warm() launches before the first render; the render does not launch again', async () => {
    const launch = vi.fn(() => chromium.launch());
    const r = createPdfRenderer({ log: log(), launch });
    try {
      await r.warm();
      expect(launch).toHaveBeenCalledTimes(1);
      expect(isPdf(await r.render(SIMPLE))).toBe(true);
      expect(launch).toHaveBeenCalledTimes(1);
    } finally {
      await r.close();
    }
  });
});

const PDF = Buffer.from('%PDF-fake');
type Plan = 'auto' | 'manual' | 'wedged';

/**
 * A launch whose browsers hand out one context per render, by plan (default auto):
 * - auto: pdf() resolves at once;
 * - manual: pdf() resolves when its `finish` entry is called, and rejects as Playwright does when its context or browser closes;
 * - wedged: pdf() and the context's close() settle only when the browser closes, as when Chromium's process is killed.
 */
function fakeChromium(plans: Plan[] = []) {
  const finish: Array<() => void> = [];
  let newContexts = 0;

  function context(plan: Plan) {
    let kill = (): void => {};
    const killed = new Promise<never>((_, reject) => {
      kill = () => reject(new Error('Target page, context or browser has been closed'));
    });
    killed.catch(() => {});
    const pdf = (): Promise<Buffer> => {
      if (plan === 'auto') return Promise.resolve(PDF);
      if (plan === 'wedged') return killed;
      return Promise.race([new Promise<Buffer>((resolve) => finish.push(() => resolve(PDF))), killed]);
    };
    const close = vi.fn(() => {
      if (plan === 'wedged') return killed.catch(() => {});
      kill();
      return Promise.resolve();
    });
    const page = { setContent: vi.fn(async () => {}), pdf: vi.fn(pdf) };
    return { kill, close, page, route: vi.fn(async () => {}), newPage: async () => page };
  }

  const browsers: Array<EventEmitter & { newContext: Mock; close: Mock; contexts: ReturnType<typeof context>[] }> = [];
  function browser() {
    const contexts: ReturnType<typeof context>[] = [];
    const b = Object.assign(new EventEmitter(), {
      contexts,
      newContext: vi.fn(async () => {
        newContexts++;
        const c = context(plans.shift() ?? 'auto');
        contexts.push(c);
        return c;
      }),
      // the browser process goes, and every pending call with it
      close: vi.fn(async () => contexts.forEach((c) => c.kill())),
    });
    browsers.push(b);
    return b;
  }

  return {
    finish,
    browsers,
    browser,
    get newContexts() {
      return newContexts;
    },
    launch: vi.fn(async () => browser() as unknown as Browser),
  };
}

describe('fakes', () => {
  it('by default one document renders at a time: the second starts only after the first finishes', async () => {
    const c = fakeChromium(['manual', 'manual']);
    const r = createPdfRenderer({ log: log(), launch: c.launch });
    const renders = [r.render('a'), r.render('b')];
    await vi.waitFor(() => expect(c.finish.length).toBeGreaterThan(0), { interval: 5 });
    await sleep(30);
    expect(c.newContexts).toBe(1);
    c.finish[0]!();
    await vi.waitFor(() => expect(c.finish).toHaveLength(2), { interval: 5 });
    c.finish[1]!();
    expect(await Promise.all(renders)).toEqual([PDF, PDF]);
  });

  it('at most two documents render at once; the third waits, then renders', async () => {
    const c = fakeChromium(['manual', 'manual', 'manual']);
    const r = createPdfRenderer({ log: log(), launch: c.launch, maxConcurrent: 2 });
    const renders = [r.render('a'), r.render('b'), r.render('c')];
    await vi.waitFor(() => expect(c.finish).toHaveLength(2));
    await sleep(30);
    expect(c.newContexts).toBe(2);
    c.finish[0]!();
    await vi.waitFor(() => expect(c.newContexts).toBe(3));
    await vi.waitFor(() => expect(c.finish).toHaveLength(3));
    c.finish[1]!();
    c.finish[2]!();
    expect(await Promise.all(renders)).toEqual([PDF, PDF, PDF]);
  });

  it('a render whose pdf() never resolves → 503 after timeoutMs (50); context.close() is called; with maxConcurrent 1 the next render gets the slot and returns a PDF', async () => {
    const c = fakeChromium(['manual', 'auto']);
    const lg = log();
    // a grace of a minute: only closing the context can free the slot within the test
    const r = createPdfRenderer({ log: lg, launch: c.launch, maxConcurrent: 1, timeoutMs: 50, graceMs: 60_000 });
    const t = Date.now();
    await expect(r.render('a')).rejects.toMatchObject(UNAVAILABLE);
    expect(Date.now() - t).toBeGreaterThanOrEqual(45);
    expect(c.browsers[0]!.contexts[0]!.close).toHaveBeenCalled();
    expect(lg.error).toHaveBeenCalledTimes(1);
    expect(lg.error).toHaveBeenCalledWith({ err: expect.objectContaining({ message: 'PDF render passed 50 ms' }) }, 'PDF render failed');
    await expect(r.render('b')).resolves.toEqual(PDF);
    expect(c.launch).toHaveBeenCalledTimes(1);
    expect(c.browsers[0]!.close).not.toHaveBeenCalled();
  });

  it('a render that finishes leaves no deadline behind: past timeoutMs (50) and graceMs (20) its browser stays open and serves the next render', async () => {
    const c = fakeChromium();
    const r = createPdfRenderer({ log: log(), launch: c.launch, timeoutMs: 50, graceMs: 20 });
    await expect(r.render('a')).resolves.toEqual(PDF);
    await sleep(150);
    expect(c.browsers[0]!.close).not.toHaveBeenCalled();
    await expect(r.render('b')).resolves.toEqual(PDF);
    expect(c.launch).toHaveBeenCalledTimes(1);
  });

  it('a timed-out render that settles when its context closes leaves no grace behind: 150 ms later its browser is still open and the only one', async () => {
    const c = fakeChromium(['manual', 'auto']);
    const r = createPdfRenderer({ log: log(), launch: c.launch, timeoutMs: 50, graceMs: 20 });
    await expect(r.render('a')).rejects.toMatchObject(UNAVAILABLE);
    await expect(r.render('b')).resolves.toEqual(PDF);
    await sleep(150);
    expect(c.browsers[0]!.close).not.toHaveBeenCalled();
    expect(c.launch).toHaveBeenCalledTimes(1);
  });

  it('context.close() that never settles: after graceMs (20) browser.close() is called, the slot is free, and the next render launches again (launch count 2)', async () => {
    const c = fakeChromium(['wedged', 'auto']);
    const r = createPdfRenderer({ log: log(), launch: c.launch, maxConcurrent: 1, timeoutMs: 50, graceMs: 20 });
    await expect(r.render('a')).rejects.toMatchObject(UNAVAILABLE);
    expect(c.browsers[0]!.close).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(c.browsers[0]!.close).toHaveBeenCalledTimes(1));
    await expect(r.render('b')).resolves.toEqual(PDF);
    expect(c.launch).toHaveBeenCalledTimes(2);
  });

  it('close() gives up on a browser.close() that never settles after closeMs (30)', async () => {
    const c = fakeChromium();
    const r = createPdfRenderer({ log: log(), launch: c.launch, closeMs: 30 });
    await r.warm();
    c.browsers[0]!.close.mockImplementation(() => new Promise(() => {}));
    const t0 = Date.now();
    await r.close();
    expect(c.browsers[0]!.close).toHaveBeenCalledTimes(1);
    expect(Date.now() - t0).toBeLessThan(500);
  });

  it('a wedged render that settles when its browser is closed, after the grace freed its slot, does not free it twice: with maxConcurrent 1, two later renders run one at a time', async () => {
    const c = fakeChromium(['wedged', 'manual', 'manual']);
    // a 500 ms deadline, so the later renders finish well inside theirs
    const r = createPdfRenderer({ log: log(), launch: c.launch, maxConcurrent: 1, timeoutMs: 500, graceMs: 20 });
    await expect(r.render('a')).rejects.toMatchObject(UNAVAILABLE);
    await vi.waitFor(() => expect(c.browsers[0]!.close).toHaveBeenCalled(), { interval: 5 });
    await sleep(10); // the wedged render's work settles now, after its slot was freed
    const later = [r.render('b'), r.render('c')];
    await vi.waitFor(() => expect(c.finish.length).toBeGreaterThan(0), { interval: 5 });
    await sleep(30);
    expect(c.finish).toHaveLength(1);
    c.finish[0]!();
    await vi.waitFor(() => expect(c.finish).toHaveLength(2), { interval: 5 });
    c.finish[1]!();
    expect(await Promise.all(later)).toEqual([PDF, PDF]);
  });

  it('a launch that resolves after the deadline renders nothing: the context it opens is closed at once', async () => {
    const c = fakeChromium(['manual']);
    let done: (b: Browser) => void = () => {};
    const r = createPdfRenderer({ log: log(), launch: () => new Promise((resolve) => { done = resolve; }), timeoutMs: 50 });
    await expect(r.render('a')).rejects.toMatchObject(UNAVAILABLE);
    const b = c.browser();
    done(b as unknown as Browser);
    await vi.waitFor(() => expect(b.contexts[0]?.close).toHaveBeenCalled());
    expect(c.finish).toHaveLength(0); // pdf() was never called
  });

  it('a waiter that times out in the queue never renders: maxConcurrent 1, the first render holds the slot past the second\'s deadline → the second 503s and newContext was called once', async () => {
    const c = fakeChromium(['wedged']);
    const r = createPdfRenderer({ log: log(), launch: c.launch, maxConcurrent: 1, timeoutMs: 50, graceMs: 100 });
    const first = expect(r.render('a')).rejects.toMatchObject(UNAVAILABLE); // handled from the start: it rejects before the second does
    await vi.waitFor(() => expect(c.newContexts).toBe(1));
    await expect(r.render('b')).rejects.toMatchObject(UNAVAILABLE);
    await first;
    await vi.waitFor(() => expect(c.browsers[0]!.close).toHaveBeenCalled()); // the first's grace frees the slot
    await sleep(30);
    expect(c.newContexts).toBe(1);
    expect(c.launch).toHaveBeenCalledTimes(1);
  });

  it('a launch failure → 503 and one error log; the next render launches again', async () => {
    const c = fakeChromium();
    const lg = log();
    const launch = vi.fn<LaunchBrowser>().mockRejectedValueOnce(new Error("Executable doesn't exist")).mockImplementation(c.launch);
    const r = createPdfRenderer({ log: lg, launch });
    await expect(r.render('a')).rejects.toMatchObject(UNAVAILABLE);
    expect(lg.error).toHaveBeenCalledTimes(1);
    expect(String((lg.error.mock.calls[0]?.[0] as { err: unknown }).err)).toContain("Executable doesn't exist");
    await expect(r.render('b')).resolves.toEqual(PDF);
    expect(launch).toHaveBeenCalledTimes(2);
  });

  it('a browser that disconnects is relaunched on the next render', async () => {
    const c = fakeChromium();
    const r = createPdfRenderer({ log: log(), launch: c.launch });
    await r.render('a');
    await r.render('b');
    expect(c.launch).toHaveBeenCalledTimes(1);
    c.browsers[0]!.emit('disconnected');
    await expect(r.render('c')).resolves.toEqual(PDF);
    expect(c.launch).toHaveBeenCalledTimes(2);
  });

  it('a late disconnect from a replaced browser does not trigger a third launch', async () => {
    const c = fakeChromium(['wedged']);
    const r = createPdfRenderer({ log: log(), launch: c.launch, timeoutMs: 50, graceMs: 20 });
    await expect(r.render('a')).rejects.toMatchObject(UNAVAILABLE);
    await vi.waitFor(() => expect(c.browsers[0]!.close).toHaveBeenCalled()); // dropped after the grace
    await r.render('b');
    expect(c.launch).toHaveBeenCalledTimes(2);
    c.browsers[0]!.emit('disconnected'); // the old browser's close completes late
    await r.render('c');
    expect(c.launch).toHaveBeenCalledTimes(2);
  });

  it('a render waiting on a hung launch answers 503 at timeoutMs; after the launch rejects, the next render launches again', async () => {
    const c = fakeChromium();
    let fail: (e: Error) => void = () => {};
    const launch = vi
      .fn<LaunchBrowser>()
      .mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }))
      .mockImplementation(c.launch);
    const r = createPdfRenderer({ log: log(), launch, timeoutMs: 50, graceMs: 20 });
    const t = Date.now();
    await expect(r.render('a')).rejects.toMatchObject(UNAVAILABLE);
    expect(Date.now() - t).toBeLessThan(1000);
    await sleep(40); // past the grace: the pending launch is kept, not started a second time
    const b = expect(r.render('b')).rejects.toMatchObject(UNAVAILABLE);
    await sleep(10);
    expect(launch).toHaveBeenCalledTimes(1);
    fail(new Error('Timeout 15000ms exceeded.'));
    await b;
    await expect(r.render('c')).resolves.toEqual(PDF);
    expect(launch).toHaveBeenCalledTimes(2);
  });

  it('after close(), render → 503 and nothing launches', async () => {
    const c = fakeChromium();
    const lg = log();
    const r = createPdfRenderer({ log: lg, launch: c.launch });
    await r.close();
    await expect(r.render('a')).rejects.toMatchObject(UNAVAILABLE);
    expect(c.launch).not.toHaveBeenCalled();
    expect(lg.error).toHaveBeenCalledTimes(1);
    expect(lg.error).toHaveBeenCalledWith({ err: expect.objectContaining({ message: 'the PDF renderer is closed' }) }, 'PDF render failed');
  });

  it('a render after close() is refused at once, not queued: with the one slot held by a render waiting on a hung launch, it logs "the PDF renderer is closed", not its deadline', async () => {
    const c = fakeChromium();
    const lg = log();
    let done: (b: Browser) => void = () => {};
    const launch = vi.fn<LaunchBrowser>(() => new Promise((resolve) => { done = resolve; }));
    const r = createPdfRenderer({ log: lg, launch, maxConcurrent: 1, timeoutMs: 50, graceMs: 100 });
    const first = expect(r.render('a')).rejects.toMatchObject(UNAVAILABLE);
    await vi.waitFor(() => expect(launch).toHaveBeenCalledTimes(1), { interval: 5 });
    const closing = r.close(); // waits on the pending launch
    await expect(r.render('b')).rejects.toMatchObject(UNAVAILABLE);
    await first;
    const messages = lg.error.mock.calls.map((call) => (call[0] as { err: Error }).err.message);
    expect(messages).toEqual(['the PDF renderer is closed', 'PDF render passed 50 ms']);
    done(c.browser() as unknown as Browser);
    await closing;
  });

  it('warm() after close() launches nothing and logs the refusal as a failed launch', async () => {
    const c = fakeChromium();
    const lg = log();
    const r = createPdfRenderer({ log: lg, launch: c.launch });
    await r.close();
    await r.warm();
    expect(c.launch).not.toHaveBeenCalled();
    expect(lg.error).toHaveBeenCalledWith({ err: expect.objectContaining({ message: 'the PDF renderer is closed' }) }, 'Chromium launch failed');
  });

  it('a browser.close() that fails on close() is logged, and close() still resolves', async () => {
    const c = fakeChromium();
    const lg = log();
    const r = createPdfRenderer({ log: lg, launch: c.launch });
    await r.warm();
    c.browsers[0]!.close.mockRejectedValueOnce(new Error('Target closed'));
    await expect(r.close()).resolves.toBeUndefined();
    expect(lg.error).toHaveBeenCalledWith({ err: expect.objectContaining({ message: 'Target closed' }) }, 'closing Chromium failed');
  });

  it('close() whose browser.close() settles leaves no cap timer behind', async () => {
    const c = fakeChromium();
    const r = createPdfRenderer({ log: log(), launch: c.launch });
    await r.warm();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await r.close();
      expect(c.browsers[0]!.close).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('each render routes every request (**/*) to abort, waits for load within timeoutMs, and prints with the CSS page size and backgrounds', async () => {
    const c = fakeChromium();
    const r = createPdfRenderer({ log: log(), launch: c.launch, timeoutMs: 1234 });
    await expect(r.render('<p>x</p>')).resolves.toEqual(PDF);
    const ctx = c.browsers[0]!.contexts[0]!;
    expect(c.browsers[0]!.newContext).toHaveBeenCalledWith({ javaScriptEnabled: false });
    expect(ctx.route).toHaveBeenCalledWith('**/*', expect.any(Function));
    const abort = vi.fn();
    (ctx.route.mock.calls[0] as unknown as [string, (r: { abort: () => void }) => void])[1]({ abort });
    expect(abort).toHaveBeenCalledTimes(1);
    expect(ctx.page.setContent).toHaveBeenCalledWith('<p>x</p>', { waitUntil: 'load', timeout: 1234 });
    expect(ctx.page.pdf).toHaveBeenCalledWith({ preferCSSPageSize: true, printBackground: true });
  });

  it('a timed-out render whose browser was already replaced does not drop the replacement when its grace closes the old one', async () => {
    const c = fakeChromium(['wedged', 'auto', 'auto']);
    const r = createPdfRenderer({ log: log(), launch: c.launch, maxConcurrent: 2, timeoutMs: 50, graceMs: 100 });
    const first = expect(r.render('a')).rejects.toMatchObject(UNAVAILABLE);
    await vi.waitFor(() => expect(c.newContexts).toBe(1), { interval: 5 });
    c.browsers[0]!.emit('disconnected'); // the next render launches a second browser
    await expect(r.render('b')).resolves.toEqual(PDF);
    expect(c.launch).toHaveBeenCalledTimes(2);
    await first;
    await vi.waitFor(() => expect(c.browsers[0]!.close).toHaveBeenCalled(), { interval: 5 }); // the first's grace
    await expect(r.render('c')).resolves.toEqual(PDF);
    expect(c.launch).toHaveBeenCalledTimes(2);
  });

  it('close() with a render in flight and one queued: both answer 503, and nothing launches again', async () => {
    const c = fakeChromium(['manual']);
    const r = createPdfRenderer({ log: log(), launch: c.launch, maxConcurrent: 1 });
    const inFlight = expect(r.render('a')).rejects.toMatchObject(UNAVAILABLE);
    const queued = expect(r.render('b')).rejects.toMatchObject(UNAVAILABLE);
    await vi.waitFor(() => expect(c.finish).toHaveLength(1), { interval: 5 });
    await r.close();
    await inFlight;
    await queued;
    expect(c.launch).toHaveBeenCalledTimes(1);
    expect(c.browsers[0]!.close).toHaveBeenCalledTimes(1);
  });

  it('close() during a pending launch: when the launch resolves, its browser is closed', async () => {
    const c = fakeChromium();
    let done: (b: Browser) => void = () => {};
    const r = createPdfRenderer({ log: log(), launch: () => new Promise((resolve) => { done = resolve; }) });
    const warming = r.warm();
    const closing = r.close();
    const b = c.browser();
    done(b as unknown as Browser);
    await closing;
    await warming;
    expect(b.close).toHaveBeenCalledTimes(1);
  });

  it('warm() resolves even when the launch fails', async () => {
    const lg = log();
    const r = createPdfRenderer({ log: lg, launch: () => Promise.reject(new Error("Executable doesn't exist")) });
    await expect(r.warm()).resolves.toBeUndefined();
    expect(lg.error).toHaveBeenCalledTimes(1);
  });
});

describe('app wiring', () => {
  const env = (ENVIRONMENT: string) => ({ ENVIRONMENT, JWT_SECRET: TEST_JWT_SECRET.padEnd(32, 'x'), LOG_LEVEL: 'silent' });

  it('buildApp warms the renderer when ready in production, not in development', async () => {
    const prod = fakePdf();
    const a = await buildApp({ config: testConfig(env('production')), pdf: prod });
    await a.ready();
    expect(prod.warmed).toBe(1);
    await a.close();
    const dev = fakePdf();
    const b = await buildApp({ config: testConfig(env('development')), pdf: dev });
    await b.ready();
    expect(dev.warmed).toBe(0);
    await b.close();
  });

  it('a launch that never resolves does not delay app.ready() in production (resolves within 1 s)', async () => {
    let fail: (e: Error) => void = () => {};
    const launch = vi.fn<LaunchBrowser>(() => new Promise((_, reject) => { fail = reject; }));
    const app = await buildApp({ config: testConfig(env('production')), pdf: createPdfRenderer({ log: log(), launch }) });
    try {
      const first = await Promise.race([app.ready().then(() => 'ready'), sleep(1000).then(() => 'still waiting')]);
      expect(first).toBe('ready');
      expect(launch).toHaveBeenCalledTimes(1);
    } finally {
      fail(new Error('Timeout 15000ms exceeded.'));
      await app.close();
    }
  });

  it('app.close() closes the renderer once', async () => {
    const pdf = fakePdf();
    const app = await buildApp({ config: testConfig(), pdf });
    expect(app.pdf).toBe(pdf);
    await app.ready();
    // before close(), answers keep their connection: only a request in flight at close() is told to close it
    expect((await app.inject({ url: '/nope' })).headers.connection).not.toBe('close');
    await app.close();
    expect(pdf.closed).toBe(1);
  });

  it('app.close() with a render in flight: the render answers 503 at once, and close() does not wait out timeoutMs', async () => {
    const c = fakeChromium(['manual']);
    const app = await buildApp({ config: testConfig(), pdf: createPdfRenderer({ log: log(), launch: c.launch, timeoutMs: 15_000 }) });
    app.get('/pdf', async (_req, reply) => sendPdf(reply, await app.pdf.render(SIMPLE), 'x'));
    await app.listen({ port: 0, host: '127.0.0.1' });
    const res = fetch(`http://127.0.0.1:${(app.server.address() as AddressInfo).port}/pdf`);
    await vi.waitFor(() => expect(c.finish).toHaveLength(1));
    const t = Date.now();
    await app.close();
    expect(Date.now() - t).toBeLessThan(2000);
    const r = await res;
    expect(r.status).toBe(503);
    expect(r.headers.get('connection')).toBe('close'); // the in-flight answer ends its keep-alive socket
    expect(await r.json()).toEqual({ detail: 'PDF export is not available on this server.' });
  });
});
