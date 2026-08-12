import { Prisma } from '@prisma/client';
import type { CartItemStatus, CartItemView, CartView } from '@eshop/shared';

/** Everything a cart line needs to be projected. `rawPayload` is never selected. */
export const CART_LINE_SELECT = {
  id: true,
  offerId: true,
  quantity: true,
  priceAtAddMinorCents: true,
  currencyAtAdd: true,
  offer: {
    select: {
      priceMinorCents: true,
      currency: true,
      stock: true,
      isActive: true,
      productId: true,
      sellerId: true,
      product: { select: { name: true, images: true } },
      seller: { select: { name: true } },
    },
  },
} satisfies Prisma.CartItemSelect;

type CartLinePayload = Prisma.CartItemGetPayload<{
  select: typeof CART_LINE_SELECT;
}>;

/**
 * `CartItem.offerId` is NOT NULL with onDelete: Cascade, so `offer` is always
 * present today. Modelled as nullable anyway so a future soft-delete of
 * offers degrades to UNAVAILABLE instead of a crash.
 */
export type CartLineRow = Omit<CartLinePayload, 'offer'> & {
  offer: CartLinePayload['offer'] | null;
};

/** Rows must already be in the order the caller wants reflected in `items`. */
export function toCartView(rows: CartLineRow[]): CartView {
  const items = rows.map(toCartItemView);

  return {
    items,
    currency: items[0]?.currency ?? null,
    totalMinorCents: items.reduce((sum, i) => sum + i.lineTotalMinorCents, 0),
    itemCount: items.length,
    unitCount: items.reduce((sum, i) => sum + i.quantity, 0),
    hasIssues: items.some((i) => i.status !== 'OK'),
  };
}

function toCartItemView(row: CartLineRow): CartItemView {
  const { offer } = row;
  const status = statusOf(row);
  const purchasable = status === 'OK' || status === 'PRICE_CHANGED';
  const unitPriceMinorCents =
    offer?.priceMinorCents ?? row.priceAtAddMinorCents;

  return {
    id: row.id,
    offerId: row.offerId,
    productId: offer?.productId ?? '',
    productName: offer?.product.name ?? '',
    productImage: offer?.product.images[0] ?? null,
    sellerId: offer?.sellerId ?? '',
    sellerName: offer?.seller.name ?? '',
    quantity: row.quantity,
    unitPriceMinorCents,
    priceAtAddMinorCents: row.priceAtAddMinorCents,
    currency: row.currencyAtAdd,
    lineTotalMinorCents: purchasable ? unitPriceMinorCents * row.quantity : 0,
    availableStock: offer?.stock ?? 0,
    status,
  };
}

/** Precedence, highest first: availability outranks price on purpose — a line
 * that is both out of stock and price-changed reports OUT_OF_STOCK. */
function statusOf(row: CartLineRow): CartItemStatus {
  const { offer } = row;

  if (!offer || !offer.isActive) return 'UNAVAILABLE';
  if (offer.stock === 0) return 'OUT_OF_STOCK';
  if (offer.stock < row.quantity) return 'INSUFFICIENT_STOCK';
  if (offer.priceMinorCents !== row.priceAtAddMinorCents)
    return 'PRICE_CHANGED';
  return 'OK';
}
