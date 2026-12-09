import { z } from 'zod';
import { decimalString, minChars, orNull, shortTextField, textField } from '../../core/fields.js';
import type { ProductRow } from '../../core/polish.js';
import { blankToNull, photosField, PRODUCT_DECIMALS, productOut } from '../products/schemas.js';

/** Python's PolishCreate, in its key order (the order of the 422 items). Product text is Phase 5's (btree-indexed, 255 code points). */
export const polishBody = z.object({
  walkin_buyback_id: textField,
  name_en: shortTextField.pipe(minChars(1)),
  name_ar: shortTextField.default(''),
  category: shortTextField.pipe(minChars(1)),
  // ruling 12: Phase 5's field; '' means none (Python stored '' and 500'd on the foreign key)
  category_id: z.preprocess(blankToNull, shortTextField.nullable().default(null)),
  margin_percent: decimalString(PRODUCT_DECIMALS.margin_percent),
  making_charge: decimalString(PRODUCT_DECIMALS.making_charge),
  photos: photosField.default([]),
  override_weight_grams: orNull(decimalString(PRODUCT_DECIMALS.weight_grams)),
  override_karat: orNull(textField),
  notes: orNull(textField),
});

/** Python's PolishOut. */
export const polishOut = (walkinBuybackId: string, product: ProductRow) => ({ walkin_buyback_id: walkinBuybackId, product: productOut(product) });
