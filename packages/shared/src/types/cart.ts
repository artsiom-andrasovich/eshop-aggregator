/**
 * Response shapes for the shopping cart API.
 *
 * Price rule (the least obvious part of this contract): a cart line stores a
 * snapshot of the offer price at the moment it was added
 * (`priceAtAddMinorCents`), but every total is computed from the LIVE offer
 * price (`unitPriceMinorCents`). The snapshot is never used for money — it
 * exists only so a line whose live price drifted away from it can be flagged
 * `PRICE_CHANGED` and shown to the user. `lineTotalMinorCents` is
 * `unitPriceMinorCents * quantity`, and 0 when the line is not purchasable;
 * `CartView.totalMinorCents` sums only lines with status OK or PRICE_CHANGED.
 *
 * Currency is typed as `string` rather than a union of the Prisma `Currency`
 * enum members: this package must not import `@prisma/client`, and it is the
 * convention already used by `types/catalog.ts`.
 */

import type { CART_ITEM_STATUSES } from '../schemas/cart';

/**
 * Derived from the runtime tuple in `schemas/cart.ts` (same single-source
 * pattern as `PRODUCT_SORTS` / `ProductSort` in the catalog domain).
 */
export type CartItemStatus = (typeof CART_ITEM_STATUSES)[number];

export interface CartItemView {
  id: string;
  offerId: string;
  productId: string;
  productName: string;
  productImage: string | null;
  sellerId: string;
  sellerName: string;
  quantity: number;
  /** Live offer price, not the snapshot. */
  unitPriceMinorCents: number;
  /** Snapshot taken when the line was added; used only to flag PRICE_CHANGED. */
  priceAtAddMinorCents: number;
  currency: string;
  /** unitPriceMinorCents * quantity; 0 when the line is not purchasable. */
  lineTotalMinorCents: number;
  availableStock: number;
  status: CartItemStatus;
}

export interface CartView {
  items: CartItemView[];
  /** null for an empty cart; a cart never mixes currencies. */
  currency: string | null;
  /** Sums ONLY lines with status OK or PRICE_CHANGED. */
  totalMinorCents: number;
  /** Number of lines. */
  itemCount: number;
  /** Sum of quantity across lines. */
  unitCount: number;
  /** True when any line is not OK. */
  hasIssues: boolean;
}
