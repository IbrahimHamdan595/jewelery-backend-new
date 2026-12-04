import { count, desc, eq, inArray } from 'drizzle-orm';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { beirutDate } from '../../core/daterange.js';
import { postEntry, RESERVED_SOURCE_TYPES, reverseEntry, SOURCE, type PostedEntry } from '../../core/gl.js';
import { verifyGlChain } from '../../core/gl-chain.js';
import { HttpError } from '../../core/http-errors.js';
import { readSnapshot, type Db, type DbOrTx } from '../../db/client.js';
import { glJournalEntries, glJournalLines } from '../../db/schema.js';
import { signedIn, type AuthHooks } from '../../plugins/auth.js';
import { pageOffset } from '../query.js';
import { entryOut, journalEntryBody, journalListQuery, journalParams, type JournalEntryBody } from './schemas.js';

/** [SCALE] One page of entries, newest first; id breaks ties and lets (occurred_at, id) serve the order as a backward index scan. */
export const entriesPage = (q: DbOrTx, size: number, offset: number) =>
  q.select().from(glJournalEntries).orderBy(desc(glJournalEntries.occurredAt), desc(glJournalEntries.id)).limit(size).offset(offset);

/** The entries with their lines (one query for all of them), in the order given. */
async function withLines(q: DbOrTx, entries: (typeof glJournalEntries.$inferSelect)[]): Promise<PostedEntry[]> {
  if (entries.length === 0) return [];
  const lines = await q
    .select()
    .from(glJournalLines)
    .where(inArray(glJournalLines.entryId, entries.map((e) => e.id)))
    .orderBy(glJournalLines.entryId, glJournalLines.lineNo);
  return entries.map((entry) => ({ entry, lines: lines.filter((l) => l.entryId === entry.id) }));
}

function refuseReserved(sourceType: string): void {
  // Python's str.strip() also strips \x1c-\x1f and \x85; \s covers the rest (U+FEFF included)
  // eslint-disable-next-line no-control-regex -- the control characters are the point (Python strip)
  const trimmed = sourceType.replace(/^[\s\x1c-\x1f\x85]+|[\s\x1c-\x1f\x85]+$/g, '');
  // repr(trimmed) is always '…' here: a reserved name has no quote, backslash or control character
  if (RESERVED_SOURCE_TYPES.has(trimmed.toUpperCase())) {
    throw new HttpError(422, `source_type '${trimmed}' is reserved for entries the system posts itself. Post manual entries as ${SOURCE.MANUAL}.`);
  }
}

const lineIn = (l: JournalEntryBody['lines'][number]) => ({
  accountId: l.account_id,
  moneyDebit: l.money_debit,
  moneyCredit: l.money_credit,
  currency: l.currency,
  fxRate: l.fx_rate,
  baseDebit: l.base_debit,
  baseCredit: l.base_credit,
  metalDebitGrams: l.metal_debit_grams,
  metalCreditGrams: l.metal_credit_grams,
  karat: l.karat,
  memo: l.memo,
});

export const journalRoutes: FastifyPluginAsyncZod<{ db: Db; auth: AuthHooks }> = async (app, { db, auth }) => {
  const accounting = { preValidation: auth.requireAccounting };

  app.get('/journal-entries', { ...accounting, schema: { querystring: journalListQuery } }, async (req) => {
    const { page, page_size } = req.query;
    return readSnapshot(db, async (tx) => {
      const [total] = await tx.select({ n: count() }).from(glJournalEntries);
      const items = await withLines(tx, await entriesPage(tx, page_size, pageOffset(page, page_size)));
      return { items: items.map(entryOut), total: total?.n ?? 0, page, page_size };
    });
  });

  app.get('/journal-entries/:id', { ...accounting, schema: { params: journalParams } }, async (req) => {
    const [entry] = await db.select().from(glJournalEntries).where(eq(glJournalEntries.id, req.params.id));
    if (!entry) throw new HttpError(404, 'Entry not found');
    return entryOut((await withLines(db, [entry]))[0]!);
  });

  app.post('/journal-entries', { ...accounting, schema: { body: journalEntryBody } }, async (req) => {
    const b = req.body;
    refuseReserved(b.source_type);
    const actorId = signedIn(req).id;
    // source_type is stored as sent, untrimmed, as in Python
    const posted = await db.transaction((tx) =>
      postEntry(tx, { entryDate: b.entry_date, memo: b.memo, sourceType: b.source_type, sourceId: b.source_id, lines: b.lines.map(lineIn), actorId }),
    );
    return entryOut(posted);
  });

  app.post('/journal-entries/:id/reverse', { ...accounting, schema: { params: journalParams } }, async (req) => {
    const actorId = signedIn(req).id;
    // G9: Beirut's today, not the server's. No openPeriod, as in Python.
    const entryDate = beirutDate(new Date());
    return entryOut(await db.transaction((tx) => reverseEntry(tx, { originalId: req.params.id, actorId, entryDate, memo: '' })));
  });

  app.get('/ledger/verify', { ...accounting }, async () => verifyGlChain(db));
};
