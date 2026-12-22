import type { FastifyBaseLogger } from 'fastify';
import { expect, it, vi } from 'vitest';
import { createPdfRenderer } from '../../../src/core/pdf-renderer.js';

// playwright-core mocked: the default launch's options are read from the call, and no Chromium starts
const launch = vi.hoisted(() => vi.fn(async () => ({ on: () => {} })));
vi.mock('playwright-core', () => ({ chromium: { launch } }));

it("the default launch passes Chromium --disable-dev-shm-usage, leaves SIGINT, SIGTERM and SIGHUP to server.ts, and caps the launch at 15 s", async () => {
  const r = createPdfRenderer({ log: { error: vi.fn() } as unknown as FastifyBaseLogger });
  await r.warm();
  expect(launch).toHaveBeenCalledTimes(1);
  expect(launch).toHaveBeenCalledWith({
    args: ['--disable-dev-shm-usage'],
    handleSIGINT: false,
    handleSIGTERM: false,
    handleSIGHUP: false,
    timeout: 15_000,
  });
});
