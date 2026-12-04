// Stryker runs vitest in worker threads, where setting process.env.TZ does not change the zone Date reads local time in,
// so a zone-independence test checks the text handed to Date instead: a text without a zone would read as local time.
export const ZONED = /(?:Z|[+-]\d{2}:\d{2})$/;

/** Every string `run` passes to `new Date(...)`. */
export function dateTexts(run: () => unknown): string[] {
  const RealDate = Date;
  const seen: string[] = [];
  globalThis.Date = new Proxy(RealDate, {
    construct(target, args: unknown[]) {
      if (typeof args[0] === 'string') seen.push(args[0]);
      return Reflect.construct(target, args) as object;
    },
  });
  try {
    run();
  } finally {
    globalThis.Date = RealDate;
  }
  return seen;
}
