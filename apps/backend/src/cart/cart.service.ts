import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  MAX_CART_ITEM_QUANTITY,
  MAX_CART_LINES,
  type AddCartItemInput,
  type CartItemStatus,
  type CartItemView,
  type CartView,
  type UpdateCartItemInput,
} from '@eshop/shared';
import { PrismaService } from '@app/prisma/prisma.service';

/**
 * Everything a cart line needs to be projected into a `CartItemView`.
 * `rawPayload` is NEVER selected (same rule as the catalog service).
 */
const CART_LINE_SELECT = {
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
 * The FK `CartItem.offerId` is NOT NULL and cascades on delete, so at runtime
 * `offer` is always present. We still model it as nullable and handle it: the
 * UNAVAILABLE rule is specified in terms of "offer missing OR inactive", and a
 * future soft-delete of offers must degrade to a status, never to a crash.
 */
type CartLineRow = Omit<CartLinePayload, 'offer'> & {
  offer: CartLinePayload['offer'] | null;
};

/**
 * Any Prisma client that can run the cart queries — the injected service or an
 * interactive-transaction client. `Prisma.TransactionClient` is a subset of
 * `PrismaClient`, so `PrismaService` is assignable to it.
 */
type CartClient = Prisma.TransactionClient;

@Injectable()
export class CartService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------------------------------------------------------------------
  // Reads
  // ---------------------------------------------------------------------

  /**
   * Never throws for stale, inactive or deleted offers, and never auto-deletes
   * a line. Problems are REPORTED as a per-line status; the user decides what
   * to do about them. This is the single most important behaviour of the cart.
   */
  public async getCart(userId: string): Promise<CartView> {
    return this.loadCart(userId, this.prisma);
  }

  // ---------------------------------------------------------------------
  // Mutations — every one of them returns the full recomputed cart, so the
  // frontend never has to re-fetch. They all delegate to `loadCart` rather
  // than re-deriving the projection.
  // ---------------------------------------------------------------------

  public async addItem(
    userId: string,
    input: AddCartItemInput,
  ): Promise<CartView> {
    // Two parallel adds of the same offer race on @@unique([userId, offerId]):
    // both read "no existing line" and both try to create. The loser gets
    // P2002. Re-running the read-modify-write once resolves it, because the
    // second attempt now SEES the row and takes the increment path instead.
    try {
      return await this.runAddItem(userId, input);
    } catch (error) {
      if (!this.isUniqueViolation(error)) {
        throw error;
      }
      try {
        return await this.runAddItem(userId, input);
      } catch (retryError) {
        if (!this.isUniqueViolation(retryError)) {
          throw retryError;
        }
        // Losing the same race twice means sustained contention, not a bug.
        // Surface it as a retryable 409 rather than a raw Prisma 500.
        throw new ConflictException(
          'Cart was modified concurrently, please retry',
        );
      }
    }
  }

  /**
   * Sets an ABSOLUTE quantity (unlike `addItem`, which increments).
   * The price/currency snapshot is deliberately left untouched.
   */
  public async updateItem(
    userId: string,
    itemId: string,
    input: UpdateCartItemInput,
  ): Promise<CartView> {
    return this.prisma.$transaction(async (tx) => {
      // Scoping the lookup by userId means another user's item id is simply
      // "not found": 404, never 403 — a 403 would confirm the id exists.
      const line = await tx.cartItem.findFirst({
        where: { id: itemId, userId },
        select: { id: true, offer: { select: { stock: true } } },
      });

      if (!line) {
        throw new NotFoundException('Cart item not found');
      }

      if (line.offer && input.quantity > line.offer.stock) {
        throw new ConflictException(
          `Only ${line.offer.stock} in stock for this offer`,
        );
      }

      await tx.cartItem.update({
        where: { id: line.id },
        data: { quantity: input.quantity },
      });

      return this.loadCart(userId, tx);
    });
  }

  public async removeItem(userId: string, itemId: string): Promise<CartView> {
    return this.prisma.$transaction(async (tx) => {
      // Same 404-on-foreign-id rule as updateItem.
      //
      // Deliberate choice: removal is NOT idempotent. Removing an id that is
      // already gone returns 404, exactly like removing an id that never
      // existed. Making it a silent 200 would require distinguishing "yours,
      // already deleted" from "someone else's", which is precisely the
      // information we refuse to leak. The client treats 404 on DELETE as
      // "it is not in the cart" — the state it wanted either way.
      const line = await tx.cartItem.findFirst({
        where: { id: itemId, userId },
        select: { id: true },
      });

      if (!line) {
        throw new NotFoundException('Cart item not found');
      }

      await tx.cartItem.delete({ where: { id: line.id } });

      return this.loadCart(userId, tx);
    });
  }

  /** Emptying an already-empty cart is a no-op, not an error. */
  public async clear(userId: string): Promise<CartView> {
    return this.prisma.$transaction(async (tx) => {
      await tx.cartItem.deleteMany({ where: { userId } });
      return this.loadCart(userId, tx);
    });
  }

  // ---------------------------------------------------------------------
  // Internals
  // ---------------------------------------------------------------------

  private async runAddItem(
    userId: string,
    input: AddCartItemInput,
  ): Promise<CartView> {
    const { offerId, quantity } = input;

    // The whole read-modify-write runs in one transaction so the line count,
    // currency and quantity checks are decided against a consistent snapshot.
    return this.prisma.$transaction(async (tx) => {
      const offer = await tx.offer.findUnique({
        where: { id: offerId },
        select: {
          priceMinorCents: true,
          currency: true,
          stock: true,
          isActive: true,
        },
      });

      // 404 rather than 400: to a client, a deactivated offer is
      // indistinguishable from one that never existed.
      if (!offer || !offer.isActive) {
        throw new NotFoundException('Offer not available');
      }

      const lines = await tx.cartItem.findMany({
        where: { userId },
        orderBy: { createdAt: 'asc' },
        select: {
          id: true,
          offerId: true,
          quantity: true,
          currencyAtAdd: true,
        },
      });

      // PRODUCT DECISION: a cart holds exactly ONE currency. There are no FX
      // rates in this system, so a mixed-currency cart could not be totalled.
      const cartCurrency = lines[0]?.currencyAtAdd ?? null;
      if (cartCurrency !== null && offer.currency !== cartCurrency) {
        throw new ConflictException(
          `Cart is in ${cartCurrency}; this offer is priced in ${offer.currency}`,
        );
      }

      const existing = lines.find((line) => line.offerId === offerId);
      // Adding an offer that is already in the cart INCREMENTS its line.
      const newQuantity = (existing?.quantity ?? 0) + quantity;

      // The zod schema caps a single request at MAX_CART_ITEM_QUANTITY, but an
      // increment can still push an existing line over the ceiling.
      if (newQuantity > MAX_CART_ITEM_QUANTITY) {
        throw new ConflictException(
          `Cannot have more than ${MAX_CART_ITEM_QUANTITY} units of one offer in the cart`,
        );
      }

      if (newQuantity > offer.stock) {
        throw new ConflictException(
          `Only ${offer.stock} in stock for this offer`,
        );
      }

      if (!existing && lines.length >= MAX_CART_LINES) {
        throw new ConflictException(
          `Cart cannot hold more than ${MAX_CART_LINES} distinct offers`,
        );
      }

      if (existing) {
        // SNAPSHOT SEMANTICS: priceAtAddMinorCents / currencyAtAdd are set on
        // CREATE and deliberately PRESERVED here. PRICE_CHANGED therefore
        // means "the price moved since this offer first entered the cart",
        // not "since the last time you bumped the quantity". Refreshing the
        // snapshot on increment would silently clear a price warning the user
        // has not acknowledged.
        await tx.cartItem.update({
          where: { id: existing.id },
          data: { quantity: newQuantity },
        });
      } else {
        await tx.cartItem.create({
          data: {
            userId,
            offerId,
            quantity: newQuantity,
            priceAtAddMinorCents: offer.priceMinorCents,
            currencyAtAdd: offer.currency,
          },
        });
      }

      return this.loadCart(userId, tx);
    });
  }

  /** The single cart-loading + projection routine every entry point shares. */
  private async loadCart(
    userId: string,
    client: CartClient,
  ): Promise<CartView> {
    // Deterministic order: unordered output makes the e2e suite flaky.
    const rows = await client.cartItem.findMany({
      where: { userId },
      orderBy: { createdAt: 'asc' },
      select: CART_LINE_SELECT,
    });

    return this.project(rows);
  }

  private project(rows: CartLineRow[]): CartView {
    const items = rows.map((row) => this.projectLine(row));

    return {
      items,
      // Taken from the snapshot rather than the live offer so the cart still
      // has a readable currency when its only line is UNAVAILABLE.
      currency: items[0]?.currency ?? null,
      totalMinorCents: items.reduce(
        (sum, item) => sum + item.lineTotalMinorCents,
        0,
      ),
      itemCount: items.length,
      unitCount: items.reduce((sum, item) => sum + item.quantity, 0),
      hasIssues: items.some((item) => item.status !== 'OK'),
    };
  }

  private projectLine(row: CartLineRow): CartItemView {
    const { offer } = row;
    const status = this.statusOf(row);
    // Only OK and PRICE_CHANGED lines are purchasable — a price change is a
    // notice, not a blocker — so only they contribute to the totals.
    const purchasable = status === 'OK' || status === 'PRICE_CHANGED';
    // Live price drives every total. Falling back to the snapshot only
    // matters for a vanished offer, whose line total is 0 regardless.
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

  /**
   * Status precedence, highest first. AVAILABILITY OUTRANKS PRICE on purpose:
   * a line that is both out of stock AND price-changed reports OUT_OF_STOCK,
   * because the user cannot buy it at any price. This looks like a missing
   * case to a casual reader — it is not.
   */
  private statusOf(row: CartLineRow): CartItemStatus {
    const { offer } = row;

    if (!offer || !offer.isActive) {
      return 'UNAVAILABLE';
    }
    if (offer.stock === 0) {
      return 'OUT_OF_STOCK';
    }
    if (offer.stock < row.quantity) {
      return 'INSUFFICIENT_STOCK';
    }
    if (offer.priceMinorCents !== row.priceAtAddMinorCents) {
      return 'PRICE_CHANGED';
    }
    return 'OK';
  }

  private isUniqueViolation(error: unknown): boolean {
    return (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === 'P2002'
    );
  }
}
