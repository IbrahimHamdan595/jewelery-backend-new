import { and, asc, eq } from 'drizzle-orm';
import { z } from 'zod';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { fieldDiff } from '../../core/field-diff.js';
import { HttpError } from '../../core/http-errors.js';
import { newId } from '../../core/ids.js';
import { INVENTORY_EVENT, appendInventoryEvent } from '../../core/inventory-ledger.js';
import { pgError } from '../../core/pg-error.js';
import type { Db, Tx } from '../../db/client.js';
import { categories, products } from '../../db/schema.js';
import { signedIn, type AuthHooks } from '../../plugins/auth.js';
import { queryBool } from '../query.js';
import { categoryCreateBody, categoryOut, categoryParams, categoryUpdateBody, type CategoryUpdate } from './schemas.js';

const NOT_FOUND = 'Category not found';
const SLUG_TAKEN = 'Category slug already exists';
const NAME_TAKEN = 'Category name already exists';
const IN_USE = 'Cannot permanently delete: this category is used by products. Reassign or deactivate instead.';

type Row = typeof categories.$inferSelect;
const isEmpty = (b: CategoryUpdate): boolean => Object.values(b).every((v) => v === undefined);

/** The 409 a unique violation means, or null when the error is something else. */
function duplicate(e: unknown): HttpError | null {
  const pg = pgError(e);
  if (pg?.code !== '23505') return null;
  return new HttpError(409, pg.constraint === 'categories_slug_key' ? SLUG_TAKEN : NAME_TAKEN);
}

/** What a PATCH changes: the diff for the ledger and the columns to write. Pure. */
function categoryChange(row: Row, body: CategoryUpdate) {
  const diff = fieldDiff(
    { name_en: row.nameEn, name_ar: row.nameAr, slug: row.slug, is_active: row.isActive },
    {
      name_en: body.name_en ?? row.nameEn,
      name_ar: body.name_ar ?? row.nameAr,
      slug: body.slug ?? row.slug,
      is_active: body.is_active ?? row.isActive,
    },
  );
  const set: Partial<Row> = {};
  if (diff.name_en) set.nameEn = body.name_en as string;
  if (diff.name_ar) set.nameAr = body.name_ar as string;
  if (diff.slug) set.slug = body.slug as string;
  if (diff.is_active) set.isActive = body.is_active as boolean;
  return { diff, set };
}

async function applyUpdate(db: Db, id: string, body: CategoryUpdate, actorId: string): Promise<Row> {
  return db.transaction(async (tx: Tx) => {
    // NO KEY UPDATE: a product insert's KEY SHARE on this row must not deadlock with the ledger head
    const [row] = await tx.select().from(categories).where(eq(categories.id, id)).for('no key update');
    if (!row) throw new HttpError(404, NOT_FOUND);
    const { diff, set } = categoryChange(row, body);
    if (Object.keys(diff).length === 0) return row;
    const [updated] = await tx.update(categories).set(set).where(eq(categories.id, id)).returning();
    if (!updated) throw new HttpError(404, NOT_FOUND);
    await appendInventoryEvent(tx, { eventType: INVENTORY_EVENT.CATEGORY_UPDATED, actorUserId: actorId, refType: 'category', refId: id, payload: { diff } });
    return updated;
  });
}

async function softDelete(tx: Tx, id: string, actorId: string): Promise<void> {
  const [done] = await tx
    .update(categories)
    .set({ isActive: false })
    .where(and(eq(categories.id, id), eq(categories.isActive, true)))
    .returning({ id: categories.id });
  if (done) {
    await appendInventoryEvent(tx, { eventType: INVENTORY_EVENT.CATEGORY_DELETED, actorUserId: actorId, refType: 'category', refId: id, payload: { soft_delete: true } });
    return;
  }
  const [there] = await tx.select({ id: categories.id }).from(categories).where(eq(categories.id, id));
  if (!there) throw new HttpError(404, NOT_FOUND);
}

async function hardDelete(tx: Tx, id: string, actorId: string): Promise<void> {
  // FOR UPDATE: the DELETE needs this lock anyway; taking it first avoids an upgrade after the ledger head is held
  const [row] = await tx.select().from(categories).where(eq(categories.id, id)).for('update');
  if (!row) throw new HttpError(404, NOT_FOUND);
  const [ref] = await tx.select({ id: products.id }).from(products).where(eq(products.categoryId, id)).limit(1);
  if (ref) throw new HttpError(409, IN_USE);
  await appendInventoryEvent(tx, {
    eventType: INVENTORY_EVENT.CATEGORY_HARD_DELETED,
    actorUserId: actorId,
    refType: 'category',
    refId: id,
    payload: { name_en: row.nameEn, name_ar: row.nameAr, slug: row.slug },
  });
  await tx.delete(categories).where(eq(categories.id, id));
}

export const categoryRoutes: FastifyPluginAsyncZod<{ db: Db; auth: AuthHooks }> = async (app, { db, auth }) => {
  const admin = { preValidation: auth.requireAdmin };

  app.get('/', { prefixTrailingSlash: 'no-slash', preValidation: auth.requireUser, schema: { querystring: z.object({ include_inactive: queryBool(false) }) } }, async (req) => {
    const rows = await db
      .select()
      .from(categories)
      .where(req.query.include_inactive ? undefined : eq(categories.isActive, true))
      .orderBy(asc(categories.nameEn));
    return rows.map(categoryOut);
  });

  app.post('/', { prefixTrailingSlash: 'no-slash', ...admin, schema: { body: categoryCreateBody } }, async (req, reply) => {
    const { name_en, name_ar, slug } = req.body;
    const created = await db.transaction(async (tx) => {
      // one race-safe statement; both unique keys are covered
      const [row] = await tx
        .insert(categories)
        .values({ id: newId(), nameEn: name_en, nameAr: name_ar, slug, isActive: true })
        .onConflictDoNothing()
        .returning();
      if (!row) {
        const [bySlug] = await tx.select({ id: categories.id }).from(categories).where(eq(categories.slug, slug));
        throw new HttpError(409, bySlug ? SLUG_TAKEN : NAME_TAKEN);
      }
      await appendInventoryEvent(tx, {
        eventType: INVENTORY_EVENT.CATEGORY_CREATED,
        actorUserId: signedIn(req).id,
        refType: 'category',
        refId: row.id,
        payload: { name_en: row.nameEn, slug: row.slug },
      });
      return row;
    });
    return reply.code(201).send(categoryOut(created));
  });

  app.patch('/:id', { ...admin, schema: { params: categoryParams, body: categoryUpdateBody } }, async (req) => {
    const { id } = req.params;
    if (isEmpty(req.body)) {
      const [row] = await db.select().from(categories).where(eq(categories.id, id));
      if (!row) throw new HttpError(404, NOT_FOUND);
      return categoryOut(row);
    }
    try {
      return categoryOut(await applyUpdate(db, id, req.body, signedIn(req).id));
    } catch (e) {
      throw duplicate(e) ?? e;
    }
  });

  app.delete(
    '/:id',
    { ...admin, schema: { params: categoryParams, querystring: z.object({ hard: queryBool(false) }) } },
    async (req, reply) => {
      const { id } = req.params;
      const actorId = signedIn(req).id;
      try {
        await db.transaction((tx) => (req.query.hard ? hardDelete(tx, id, actorId) : softDelete(tx, id, actorId)));
      } catch (e) {
        // backstop for a foreign key the guard above does not know about
        if (pgError(e)?.code === '23503') throw new HttpError(409, IN_USE);
        throw e;
      }
      return reply.code(204).send();
    },
  );
};
