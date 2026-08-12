/**
 * Response shapes for the shopping cart API.
 *
 * Totals always use the LIVE offer price; `priceAtAddMinorCents` is a
 * snapshot used only to flag `PRICE_CHANGED` (see docs/adr/0004-cart-design).
 * `currency` is `string`, not the Prisma `Currency` enum, matching
 * `types/catalog.ts` — this package must not depend on `@prisma/client`.
 */

import type { CART_ITEM_STATUSES } from '../schemas/cart';

/** Derived from the runtime tuple in `schemas/cart.ts`, single source of truth. */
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
