import cookie from '@fastify/cookie';
import cors from '@fastify/cors';
import rateLimit from '@fastify/rate-limit';
import Fastify, { type FastifyInstance } from 'fastify';
import type { Writable } from 'node:stream';
import { serializerCompiler } from 'fastify-type-provider-zod';
import type { Config } from './config.js';
import { createGoldFeed } from './core/gold-feed.js';
import { createRateCache, lastLiveRate, readRateRow, type RateCache } from './core/gold-rate.js';
import { registerErrorHandling, validatorCompiler } from './core/http-errors.js';
import { createJwt } from './core/jwt.js';
import { errSerializer } from './core/log-serializers.js';
import { createNotifier } from './core/notify.js';
import { createPdfRenderer, type PdfRenderer } from './core/pdf-renderer.js';
import { pgRateLimitStore } from './core/rate-limit-store.js';
import { createImageStore } from './core/r2.js';
import { createDb } from './db/client.js';
import { startChainHeadExport } from './jobs/chain-heads.js';
import { goldPoller } from './jobs/gold-poller.js';
import { authHooks } from './plugins/auth.js';
import { accountingRoutes } from './routes/accounting/routes.js';
import { arRoutes } from './routes/ar/routes.js';
import { customerRoutes } from './routes/customers/routes.js';
import { bankImportRoutes } from './routes/bank/import.js';
import { bankRoutes } from './routes/bank/routes.js';
import { expenseRoutes } from './routes/expenses/routes.js';
import { pdfRoutes } from './routes/pdf/routes.js';
import { authAuditRoutes } from './routes/auth-audit/routes.js';
import { authRoutes } from './routes/auth/routes.js';
import { buybackRoutes } from './routes/buybacks/routes.js';
import { orderRoutes } from './routes/orders/routes.js';
import { COIN_KIND, OUNCE_KIND, unitTypeRoutes } from './routes/catalog/unit-types.js';
import { categoryRoutes } from './routes/categories/routes.js';
import { goldPriceRoutes } from './routes/gold-price/routes.js';
import { inventoryRoutes } from './routes/inventory/routes.js';
import { dashboardRoutes } from './routes/dashboard/routes.js';
import { adjustmentRoutes } from './routes/adjustments/routes.js';
import { stockTakeRoutes } from './routes/stock-takes/routes.js';
import { ledgerRoutes } from './routes/ledger/routes.js';
import { lotRoutes } from './routes/lots/routes.js';
import { meltRoutes } from './routes/melts/routes.js';
import { polishRoutes } from './routes/polish/routes.js';
import { healthRoutes } from './routes/health.js';
import { productLookupRoutes } from './routes/products/lookup.js';
import { productRoutes } from './routes/products/routes.js';
import { productUploadRoutes } from './routes/products/upload.js';
import { settingsRoutes } from './routes/settings/routes.js';
import { staffRoutes } from './routes/staff/routes.js';
import { apRoutes } from './routes/ap/routes.js';
import { accountsPayableRoutes, supplierRoutes } from './routes/suppliers/routes.js';
import { taxRoutes } from './routes/tax/routes.js';
import { zakatRoutes } from './routes/zakat/routes.js';

declare module 'fastify' {
  interface FastifyInstance {
    /** The 1 s rate read; tests that write rates straight to the database call goldRates.invalidate(). */
    goldRates: RateCache;
    /** The Chromium PDF renderer; tests pass fakePdf() through buildApp. */
    pdf: PdfRenderer;
  }
}

// slowapi sends no rate-limit headers, so neither does Node
const NO_LIMIT_HEADERS = { 'x-ratelimit-limit': false, 'x-ratelimit-remaining': false, 'x-ratelimit-reset': false } as const;

// The frontend sends Content-Type: application/json on every call, with a body or not (logout has none). An empty
// body is no body here, so a route with a body schema answers FastAPI's 422 "Field required" at ["body"].
function acceptEmptyJson(app: FastifyInstance): void {
  const json = app.getDefaultJsonParser('error', 'error');
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
    if (body === '') done(null, undefined);
    else json(req, body as string, done); // parseAs: 'string'
  });
}

const hops = (n: number) => (_address: string, hop: number): boolean => hop < n;

/** `logStream` is for tests, which capture the log; the default is stdout. `pdf` is for tests too. */
export async function buildApp(opts: { config: Config; logStream?: Writable; pdf?: PdfRenderer }): Promise<FastifyInstance> {
  const { config } = opts;
  // a key setup that could not accept its own tokens stops the start here, as Python's check at import does
  const jwt = await createJwt(config.jwt);
  const app = Fastify({
    logger: {
      level: config.environment.trim().toLowerCase() === 'test' ? 'silent' : config.logLevel,
      serializers: { err: errSerializer },
      // @fastify/multipart logs the request headers at trace level
      redact: ['busboyOptions.headers.cookie', 'busboyOptions.headers.authorization'],
      stream: opts.logStream,
    },
    // Fastify treats a bare number as "trust no one"; a count n means the n nearest hops
    trustProxy: typeof config.trustProxy === 'number' ? hops(config.trustProxy) : config.trustProxy,
  });

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  registerErrorHandling(app);
  acceptEmptyJson(app);

  // Shutdown (server.ts calls close() on SIGTERM), in order:
  //   preClose: mark closing; stop the gold poller and the chain-head export; close Chromium (a render in flight answers 503)
  //   Fastify stops listening and waits for the requests in flight
  //   onClose, last registered first: flush Discord alerts; end the pool
  let closing = false;
  app.addHook('preClose', async () => {
    closing = true;
  });

  // ZAP 10021: no answer may be sniffed into another content type, error pages included
  app.addHook('onSend', async (_req, reply) => {
    reply.header('x-content-type-options', 'nosniff');
    // a request in flight at close() ends its keep-alive socket with its answer, or the drain waits out the keep-alive timeout
    if (closing) reply.header('connection', 'close');
  });

  // Match Starlette's CORSMiddleware: a preflight from an unlisted origin is 400 with no allow-origin.
  app.addHook('onRequest', async (req, reply) => {
    const origin = req.headers.origin;
    if (req.method === 'OPTIONS' && origin && req.headers['access-control-request-method'] && !config.corsOrigins.includes(origin)) {
      return reply.code(400).type('text/plain').send('Disallowed CORS origin');
    }
  });
  await app.register(cors, { origin: config.corsOrigins, credentials: true });
  await app.register(cookie);
  const { db, pool } = createDb(config.databaseUrl);
  app.addHook('onClose', async () => {
    await pool.end();
  });
  // only on the routes that ask for it (login, change-password); counted in preHandler, after validation, like slowapi.
  // Fails closed: skipOnError stays false, so a store error is a 500, not an unlimited login.
  await app.register(rateLimit, {
    global: false,
    hook: 'preHandler',
    store: pgRateLimitStore(db),
    skipOnError: false,
    addHeadersOnExceeding: NO_LIMIT_HEADERS,
    addHeaders: { ...NO_LIMIT_HEADERS, 'retry-after': false },
  });
  const rates = createRateCache(() => readRateRow(db)); // the one cache: routes, the poller and tests (goldRates) share it
  app.decorate('goldRates', rates);
  const notify = createNotifier(config.discord, app.log);
  // the refresh route reuses this feed; ±20% against the last live rate (owner decision 3)
  const feed = createGoldFeed(config.gold, { reference: () => lastLiveRate(db), log: app.log });
  if (config.gold.pollerEnabled) {
    const poller = goldPoller({ db, feed, notify, gold: config.gold, log: app.log, onNewRate: rates.invalidate });
    app.addHook('onReady', async () => poller.start());
    // preClose runs before the onClose that ends the pool, so a tick in flight never writes to an ended pool
    app.addHook('preClose', async () => {
      await poller.stop();
    });
  }
  if (config.isProduction) {
    let heads: { stop(): void } | undefined;
    app.addHook('onReady', async () => {
      heads = startChainHeadExport({ db, notify, log: app.log });
    });
    // stopped with the poller, before the flush, so its last post is sent with Discord's
    app.addHook('preClose', async () => heads?.stop());
  }
  const pdf = opts.pdf ?? createPdfRenderer({ log: app.log });
  app.decorate('pdf', pdf);
  // warming never throws and does not hold boot: a hung launch must not stop listen()
  if (config.isProduction) app.addHook('onReady', async () => void pdf.warm());
  // preClose, before the drain: closing the browser fails a render in flight at once, so the drain never waits out its 20 s deadline
  app.addHook('preClose', async () => {
    await pdf.close();
  });
  // reconcile alerts too, so the flush is not tied to the poller; onClose runs after the drain, so a request finishing
  // during close() still has its alert sent, and before the pool's onClose (registered earlier, so run later)
  app.addHook('onClose', async () => {
    await notify.flush();
  });
  await app.register(healthRoutes);

  const auth = authHooks(db, jwt);
  app.decorateRequest('user', null);
  await app.register(authRoutes, { prefix: '/api/auth', db, jwt, config, auth });
  await app.register(authAuditRoutes, { prefix: '/api/auth-audit', db, auth });
  await app.register(ledgerRoutes, { prefix: '/api/ledger', db, auth });
  await app.register(adjustmentRoutes, { prefix: '/api/adjustments', db, auth });
  await app.register(stockTakeRoutes, { prefix: '/api/stock-takes', db, auth });
  await app.register(zakatRoutes, { prefix: '/api/zakat', db, auth, gold: config.gold });
  await app.register(goldPriceRoutes, { prefix: '/api/gold-price', db, auth, gold: config.gold, feed, rates });
  await app.register(settingsRoutes, { prefix: '/api/settings', db, auth, gold: config.gold });
  await app.register(staffRoutes, { prefix: '/api/staff', db, auth });
  await app.register(categoryRoutes, { prefix: '/api/categories', db, auth });
  await app.register(lotRoutes, { prefix: '/api/lots', db, auth });
  await app.register(inventoryRoutes, { prefix: '/api/inventory', db, auth, notify });
  const images = createImageStore(config.r2, { log: (msg) => app.log.error(msg) });
  await app.register(productRoutes, { prefix: '/api/products', db, auth });
  await app.register(productLookupRoutes, { prefix: '/api/products', db, auth, rates, gold: config.gold });
  await app.register(productUploadRoutes, { prefix: '/api/products', auth, images });
  await app.register(accountingRoutes, { prefix: '/api/accounting', db, auth });
  await app.register(arRoutes, { prefix: '/api/accounting/ar', db, auth });
  await app.register(bankRoutes, { prefix: '/api/accounting/bank', db, auth });
  await app.register(bankImportRoutes, { prefix: '/api/accounting/bank', db, auth });
  await app.register(expenseRoutes, { prefix: '/api/accounting/expenses', db, auth });
  await app.register(pdfRoutes, { prefix: '/api/accounting', db, auth });
  await app.register(taxRoutes, { prefix: '/api/accounting/tax', db, auth });
  await app.register(unitTypeRoutes, { prefix: '/api/coins', db, auth, kind: COIN_KIND, rates, gold: config.gold });
  await app.register(unitTypeRoutes, { prefix: '/api/ounces', db, auth, kind: OUNCE_KIND, rates, gold: config.gold });
  await app.register(buybackRoutes, { prefix: '/api/buybacks', db, auth, rates, gold: config.gold });
  await app.register(orderRoutes, { prefix: '/api/orders', db, auth, gold: config.gold });
  await app.register(customerRoutes, { prefix: '/api/customers', db, auth });
  await app.register(meltRoutes, { prefix: '/api/melts', db, auth });
  await app.register(polishRoutes, { prefix: '/api/polish', db, auth });
  await app.register(supplierRoutes, { prefix: '/api/suppliers', db, auth });
  await app.register(apRoutes, { prefix: '/api/accounting/ap', db, auth });
  await app.register(accountsPayableRoutes, { prefix: '/api/accounts-payable', db, auth });
  await app.register(dashboardRoutes, { prefix: '/api/reports', db, auth, gold: config.gold });
  return app;
}
