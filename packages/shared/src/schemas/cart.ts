import { z } from 'zod';

import { MAX_CART_ITEM_QUANTITY } from '../constants/limits';

export const CART_ITEM_STATUSES = [
  'OK',
  'PRICE_CHANGED',
  'INSUFFICIENT_STOCK',
  'OUT_OF_STOCK',
  'UNAVAILABLE',
] as const;

/** Body for POST /cart/items. A JSON body, so nothing is coerced — a string
 * `quantity` is rejected (400), never clamped. */
export const addCartItemSchema = z
  .object({
    offerId: z.uuid(),
    quantity: z.number().int().min(1).max(MAX_CART_ITEM_QUANTITY).default(1),
  })
  .meta({ id: 'AddCartItemInput' });

export type AddCartItemInput = z.infer<typeof addCartItemSchema>;

/** Body for PATCH /cart/items/:id. `quantity` is required — an absent
 * quantity has no sensible meaning for an update. */
export const updateCartItemSchema = z
  .object({
    quantity: z.number().int().min(1).max(MAX_CART_ITEM_QUANTITY),
  })
  .meta({ id: 'UpdateCartItemInput' });

export type UpdateCartItemInput = z.infer<typeof updateCartItemSchema>;
