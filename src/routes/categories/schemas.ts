import { z } from 'zod';
import { pydanticJsonOrNull } from '../../core/datetime-out.js';
import { keep, shortTextField, textField } from '../../core/fields.js';

/** Python's `_slugify`: lower-case, runs outside [a-z0-9] become one `-`, none at the ends. */
const slugify = (v: string): string =>
  v
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');

// A blank or omitted slug comes from the name (planned difference); unknown keys are stripped
export const categoryCreateBody = z
  .object({ name_en: shortTextField, name_ar: shortTextField.default(''), slug: shortTextField.optional() })
  .transform((b) => ({ name_en: b.name_en, name_ar: b.name_ar, slug: slugify(b.slug || b.name_en) }));

// every column is NOT NULL, so null means "unchanged"; the slug is stored as given, as in Python
export const categoryUpdateBody = z.object({
  name_en: keep(shortTextField),
  name_ar: keep(shortTextField),
  slug: keep(shortTextField),
  is_active: keep(z.boolean()),
});
export type CategoryUpdate = z.output<typeof categoryUpdateBody>;

export const categoryParams = z.object({ id: textField });

type CategoryRow = { id: string; nameEn: string; nameAr: string; slug: string; isActive: boolean; createdAt: string | null };

/** Python's CategoryOut. */
export const categoryOut = (c: CategoryRow) => ({
  id: c.id,
  name_en: c.nameEn,
  name_ar: c.nameAr,
  slug: c.slug,
  is_active: c.isActive,
  created_at: pydanticJsonOrNull(c.createdAt),
});
