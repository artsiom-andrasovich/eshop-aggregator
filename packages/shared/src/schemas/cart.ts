import { z } from 'zod';

import { MAX_CART_ITEM_QUANTITY } from '../constants/limits';

export const CART_ITEM_STATUSES = [
  'OK',
  'PRICE_CHANGED',
  'INSUFFICIENT_STOCK',
  'OUT_OF_STOCK',
  'UNAVAILABLE',
] as const;

/**
 * Body schema for POST /cart/items.
 *
 * This is a JSON body, not a query string, so nothing is coerced: a string
 * `quantity` is a type error and REJECTED (the global ZodValidationPipe turns
 * a rejection into HTTP 400). We never silently clamp out-of-range values.
 */
export const addCartItemSchema = z
  .object({
    offerId: z.uuid(),
    quantity: z.number().int().min(1).max(MAX_CART_ITEM_QUANTITY).default(1),
  })
  .meta({ id: 'AddCartItemInput' });

export type AddCartItemInput = z.infer<typeof addCartItemSchema>;

/**
 * Body schema for PATCH /cart/items/:id.
 *
 * `quantity` is required here — there is no default, because an absent
 * quantity has no sensible meaning for an update. Same no-coercion,
 * reject-never-clamp rule as above.
 */
export const updateCartItemSchema = z
  .object({
    quantity: z.number().int().min(1).max(MAX_CART_ITEM_QUANTITY),
  })
  .meta({ id: 'UpdateCartItemInput' });

export type UpdateCartItemInput = z.infer<typeof updateCartItemSchema>;
