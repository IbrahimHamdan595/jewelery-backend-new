import { eq, sql } from 'drizzle-orm';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { Config } from '../../config.js';
import { assertReadyForAutoPost } from '../../core/auto-post.js';
import { fieldDiff, type DiffValue } from '../../core/field-diff.js';
import { HttpError } from '../../core/http-errors.js';
import { INVENTORY_EVENT, appendInventoryEvent } from '../../core/inventory-ledger.js';
import { Dec } from '../../core/money.js';
import { getSettings, settingsOut, type SettingsRow } from '../../core/settings.js';
import type { Db, Tx } from '../../db/client.js';
import { settings } from '../../db/schema.js';
import { seesCost, signedIn, type AuthHooks } from '../../plugins/auth.js';
import { SETTINGS_DECIMALS, settingsPatchBody, type SettingsPatch } from './schemas.js';

const NOT_FOUND = 'Settings not found';
const BY_VALUE = new Set(Object.keys(SETTINGS_DECIMALS));

// A typed map: a field added to the body without a column here fails tsc
const COLUMN: Record<keyof SettingsPatch, keyof SettingsRow> = {
  store_name: 'storeName',
  store_name_ar: 'storeNameAr',
  logo_url: 'logoUrl',
  address: 'address',
  phone: 'phone',
  vat_number: 'vatNumber',
  default_margin_pct: 'defaultMarginPct',
  default_making_charge: 'defaultMakingCharge',
  markup_k18: 'markupK18',
  markup_k21: 'markupK21',
  markup_k24: 'markupK24',
  vat_percent: 'vatPercent',
  lbp_exchange_rate: 'lbpExchangeRate',
  receipt_footer: 'receiptFooter',
  default_buyback_margin_mode: 'defaultBuybackMarginMode',
  default_buyback_margin_value: 'defaultBuybackMarginValue',
  buyback_rate_drift_pct_max: 'buybackRateDriftPctMax',
  nisab_grams: 'nisabGrams',
  max_discount_percent: 'maxDiscountPercent',
  accounting_auto_post_enabled: 'accountingAutoPostEnabled',
};

type Patch = Partial<Record<keyof SettingsPatch, DiffValue>>;

/** The body's keys that carry a value: absent (or dropped by the schema) means unchanged. */
const patchOf = (body: SettingsPatch): Patch =>
  Object.fromEntries(Object.entries(body).filter(([, v]) => v !== undefined)) as Patch;

/** Owner decision 2: a PERCENT margin must stay under 100, whichever of mode and value arrives. 422 echoes the string as normalised or stored. */
function assertBuybackMargin(row: SettingsRow, patch: Patch): void {
  // a save that sends neither is not judged on the stored pair (Python allowed PERCENT >= 100, so such a row can exist)
  if (patch.default_buyback_margin_mode === undefined && patch.default_buyback_margin_value === undefined) return;
  const mode = patch.default_buyback_margin_mode ?? row.defaultBuybackMarginMode;
  const value = (patch.default_buyback_margin_value ?? row.defaultBuybackMarginValue) as string;
  if (mode !== 'PERCENT' || new Dec(value).lt(100)) return;
  throw new HttpError(422, [
    {
      type: 'less_than',
      loc: ['body', 'default_buyback_margin_value'],
      msg: 'Input should be less than 100',
      input: value,
      ctx: { lt: 100 },
    },
  ]);
}

async function checkPatch(tx: Tx, row: SettingsRow, patch: Patch): Promise<void> {
  // switching it off is never checked
  if (patch.accounting_auto_post_enabled === true && !row.accountingAutoPostEnabled) await assertReadyForAutoPost(tx);
  assertBuybackMargin(row, patch);
}

/** The columns to write: only those the diff names. */
function setOf(diff: Record<string, unknown>, patch: Patch): Partial<SettingsRow> {
  return Object.fromEntries(Object.keys(diff).map((k) => [COLUMN[k as keyof SettingsPatch], patch[k as keyof SettingsPatch]]));
}

async function applyPatch(db: Db, patch: Patch, actorId: string) {
  return db.transaction(async (tx) => {
    // [SCALE] two admins saving at once queue here, so every `from` is the value the other one wrote
    const [row] = await tx.select().from(settings).where(eq(settings.id, 'singleton')).for('update');
    if (!row) throw new HttpError(404, NOT_FOUND);
    await checkPatch(tx, row, patch);
    const before: Record<string, unknown> = settingsOut(row);
    const keys = Object.keys(patch);
    const diff = fieldDiff(Object.fromEntries(keys.map((k) => [k, (before[k] ?? null) as DiffValue])), patch as Record<string, DiffValue>, BY_VALUE);
    if (Object.keys(diff).length === 0) return row;
    const [updated] = await tx.update(settings).set({ ...setOf(diff, patch), updatedAt: sql`now()` }).where(eq(settings.id, 'singleton')).returning();
    if (!updated) throw new HttpError(404, NOT_FOUND);
    await appendInventoryEvent(tx, {
      eventType: INVENTORY_EVENT.SETTINGS_CHANGED,
      actorUserId: actorId,
      refType: 'settings',
      refId: 'singleton',
      payload: { diff },
    });
    return updated;
  });
}

export const settingsRoutes: FastifyPluginAsyncZod<{ db: Db; auth: AuthHooks; gold: Config['gold'] }> = async (app, { db, auth, gold }) => {
  // The poller runs on GOLD_REFRESH_MINUTES; the column is never read, so it would show a number nothing obeys.
  const out = (row: SettingsRow) => ({ ...settingsOut(row), gold_refresh_minutes: gold.refreshMinutes });
  const read = async () => {
    const row = await getSettings(db);
    if (!row) throw new HttpError(404, NOT_FOUND);
    return out(row);
  };
  app.get('/', { prefixTrailingSlash: 'no-slash', preValidation: auth.requireUser }, async (req) => {
    const all = await read();
    if (seesCost(signedIn(req).role)) return all;
    // the margins, and the markups that are part of them, are confidential from the counter (CASHIER, SALES)
    const hidden = { default_margin_pct: null, markup_k18: null, markup_k21: null, markup_k24: null, default_buyback_margin_mode: null, default_buyback_margin_value: null };
    return { ...all, ...hidden };
  });
  app.patch('/', { prefixTrailingSlash: 'no-slash', preValidation: auth.requireAdmin, schema: { body: settingsPatchBody } }, async (req) => {
    const patch = patchOf(req.body);
    // [SCALE] an empty patch is a plain read: no transaction, lock or write
    if (Object.keys(patch).length === 0) return read();
    return out(await applyPatch(db, patch, signedIn(req).id));
  });
};
