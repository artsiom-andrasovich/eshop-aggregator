import { ConflictException, NotFoundException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { Prisma } from '@prisma/client';
import { MAX_CART_ITEM_QUANTITY, MAX_CART_LINES } from '@eshop/shared';
import { PrismaService } from '@app/prisma/prisma.service';
import { CartService } from './cart.service';

const USER = 'user-1';

interface OfferShape {
  priceMinorCents: number;
  currency: string;
  stock: number;
  isActive: boolean;
  productId: string;
  sellerId: string;
  product: { name: string; images: string[] };
  seller: { name: string };
}

interface LineShape {
  id: string;
  offerId: string;
  quantity: number;
  priceAtAddMinorCents: number;
  currencyAtAdd: string;
  offer: OfferShape | null;
}

function offer(over: Partial<OfferShape> = {}): OfferShape {
  return {
    priceMinorCents: 1000,
    currency: 'PLN',
    stock: 10,
    isActive: true,
    productId: 'product-1',
    sellerId: 'seller-1',
    product: { name: 'Widget', images: ['http://img/1.png'] },
    seller: { name: 'Acme' },
    ...over,
  };
}

/**
 * First argument of the first call, typed. `jest.Mock.mock.calls` is `any[][]`,
 * which trips `no-unsafe-member-access` on a bare `calls[0][0]`.
 */
function firstArg<T>(mock: jest.Mock): T {
  const calls = mock.mock.calls as unknown as T[][];
  return calls[0][0];
}

function line(over: Partial<LineShape> = {}): LineShape {
  return {
    id: 'line-1',
    offerId: 'offer-1',
    quantity: 1,
    priceAtAddMinorCents: 1000,
    currencyAtAdd: 'PLN',
    offer: offer(),
    ...over,
  };
}

describe('CartService', () => {
  let service: CartService;
  let prisma: {
    cartItem: {
      findMany: jest.Mock;
      findFirst: jest.Mock;
      create: jest.Mock;
      update: jest.Mock;
      delete: jest.Mock;
      deleteMany: jest.Mock;
    };
    offer: { findUnique: jest.Mock };
    $transaction: jest.Mock;
  };

  beforeEach(async () => {
    prisma = {
      cartItem: {
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue(undefined),
        update: jest.fn().mockResolvedValue(undefined),
        delete: jest.fn().mockResolvedValue(undefined),
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      offer: { findUnique: jest.fn().mockResolvedValue(null) },
      // Interactive transactions are a pass-through here: the same mock object
      // is handed back as the transaction client. These are control-flow
      // tests, not rollback tests.
      $transaction: jest.fn((cb: (tx: unknown) => unknown): unknown =>
        cb(prisma),
      ),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [CartService, { provide: PrismaService, useValue: prisma }],
    }).compile();

    service = module.get(CartService);
  });

  /** What `loadCart` will see on its (final) projection query. */
  function withLines(...rows: LineShape[]): void {
    prisma.cartItem.findMany.mockResolvedValue(rows);
  }

  // -------------------------------------------------------------------
  // Status computation
  // -------------------------------------------------------------------

  describe('status', () => {
    it('OK when the offer is active, stocked and unchanged in price', async () => {
      withLines(line());
      const cart = await service.getCart(USER);
      expect(cart.items[0].status).toBe('OK');
      expect(cart.hasIssues).toBe(false);
    });

    it('PRICE_CHANGED when the live price differs from the snapshot', async () => {
      withLines(
        line({
          priceAtAddMinorCents: 900,
          offer: offer({ priceMinorCents: 1000 }),
        }),
      );
      const cart = await service.getCart(USER);
      expect(cart.items[0].status).toBe('PRICE_CHANGED');
      expect(cart.hasIssues).toBe(true);
    });

    it('INSUFFICIENT_STOCK when stock is positive but below the quantity', async () => {
      withLines(line({ quantity: 5, offer: offer({ stock: 2 }) }));
      expect((await service.getCart(USER)).items[0].status).toBe(
        'INSUFFICIENT_STOCK',
      );
    });

    it('OUT_OF_STOCK when stock is zero', async () => {
      withLines(line({ offer: offer({ stock: 0 }) }));
      expect((await service.getCart(USER)).items[0].status).toBe(
        'OUT_OF_STOCK',
      );
    });

    it('UNAVAILABLE when the offer is inactive', async () => {
      withLines(line({ offer: offer({ isActive: false }) }));
      expect((await service.getCart(USER)).items[0].status).toBe('UNAVAILABLE');
    });

    it('UNAVAILABLE when the offer is missing entirely (never throws)', async () => {
      withLines(line({ offer: null }));
      const cart = await service.getCart(USER);
      expect(cart.items[0].status).toBe('UNAVAILABLE');
      expect(cart.items).toHaveLength(1); // reported, NOT auto-deleted
    });

    it('PRECEDENCE: out of stock AND price changed reports OUT_OF_STOCK', async () => {
      withLines(
        line({
          priceAtAddMinorCents: 900,
          offer: offer({ stock: 0, priceMinorCents: 1000 }),
        }),
      );
      expect((await service.getCart(USER)).items[0].status).toBe(
        'OUT_OF_STOCK',
      );
    });

    it('PRECEDENCE: inactive AND price changed reports UNAVAILABLE', async () => {
      withLines(
        line({
          priceAtAddMinorCents: 900,
          offer: offer({ isActive: false, priceMinorCents: 1000 }),
        }),
      );
      expect((await service.getCart(USER)).items[0].status).toBe('UNAVAILABLE');
    });
  });

  // -------------------------------------------------------------------
  // Projection & totals
  // -------------------------------------------------------------------

  describe('projection', () => {
    it('empty cart -> null currency, zeroed counters, no issues', async () => {
      withLines();
      expect(await service.getCart(USER)).toEqual({
        items: [],
        currency: null,
        totalMinorCents: 0,
        itemCount: 0,
        unitCount: 0,
        hasIssues: false,
      });
    });

    it('totals use the LIVE offer price, never the snapshot', async () => {
      withLines(
        line({
          quantity: 3,
          priceAtAddMinorCents: 900,
          offer: offer({ priceMinorCents: 1100 }),
        }),
      );
      const cart = await service.getCart(USER);
      expect(cart.items[0].unitPriceMinorCents).toBe(1100);
      expect(cart.items[0].priceAtAddMinorCents).toBe(900);
      expect(cart.items[0].lineTotalMinorCents).toBe(3300);
      expect(cart.totalMinorCents).toBe(3300);
    });

    it('excludes non-purchasable lines from the total and zeroes their line total', async () => {
      withLines(
        line({ id: 'a', offerId: 'o-a', quantity: 2 }), // OK -> 2000
        line({
          id: 'b',
          offerId: 'o-b',
          quantity: 2,
          priceAtAddMinorCents: 500,
          offer: offer({ priceMinorCents: 600 }),
        }), // PRICE_CHANGED -> 1200
        line({
          id: 'c',
          offerId: 'o-c',
          quantity: 4,
          offer: offer({ stock: 1 }),
        }), // INSUFFICIENT
        line({
          id: 'd',
          offerId: 'o-d',
          quantity: 1,
          offer: offer({ stock: 0 }),
        }), // OUT_OF_STOCK
        line({ id: 'e', offerId: 'o-e', quantity: 1, offer: null }), // UNAVAILABLE
      );

      const cart = await service.getCart(USER);
      const totals = cart.items.map((i) => i.lineTotalMinorCents);
      expect(totals).toEqual([2000, 1200, 0, 0, 0]);
      expect(cart.totalMinorCents).toBe(3200);
      expect(cart.itemCount).toBe(5);
      expect(cart.unitCount).toBe(10);
      expect(cart.hasIssues).toBe(true);
    });

    it('maps product/seller fields and the first image', async () => {
      withLines(line());
      const item = (await service.getCart(USER)).items[0];
      expect(item).toMatchObject({
        productId: 'product-1',
        productName: 'Widget',
        productImage: 'http://img/1.png',
        sellerId: 'seller-1',
        sellerName: 'Acme',
        availableStock: 10,
        currency: 'PLN',
      });
    });

    it('productImage is null when the product has no images', async () => {
      withLines(line({ offer: offer({ product: { name: 'W', images: [] } }) }));
      expect((await service.getCart(USER)).items[0].productImage).toBeNull();
    });

    it('cart currency comes from currencyAtAdd, readable even for an UNAVAILABLE line', async () => {
      withLines(line({ currencyAtAdd: 'EUR', offer: null }));
      expect((await service.getCart(USER)).currency).toBe('EUR');
    });

    it('orders lines by createdAt asc', async () => {
      withLines();
      await service.getCart(USER);
      expect(prisma.cartItem.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { userId: USER },
          orderBy: { createdAt: 'asc' },
        }),
      );
    });

    it('never selects rawPayload', async () => {
      withLines();
      await service.getCart(USER);
      const call = firstArg<unknown>(prisma.cartItem.findMany);
      expect(JSON.stringify(call)).not.toContain('rawPayload');
    });
  });

  // -------------------------------------------------------------------
  // addItem
  // -------------------------------------------------------------------

  describe('addItem', () => {
    it('creates a new line with the current price/currency snapshot', async () => {
      prisma.offer.findUnique.mockResolvedValue(
        offer({ priceMinorCents: 1234, currency: 'PLN' }),
      );
      prisma.cartItem.findMany
        .mockResolvedValueOnce([]) // existing lines inside the transaction
        .mockResolvedValueOnce([line({ quantity: 2 })]); // projection

      const cart = await service.addItem(USER, {
        offerId: 'offer-1',
        quantity: 2,
      });

      expect(prisma.cartItem.create).toHaveBeenCalledWith({
        data: {
          userId: USER,
          offerId: 'offer-1',
          quantity: 2,
          priceAtAddMinorCents: 1234,
          currencyAtAdd: 'PLN',
        },
      });
      expect(cart.itemCount).toBe(1);
    });

    it('adding an offer already in the cart INCREMENTS the line', async () => {
      prisma.offer.findUnique.mockResolvedValue(offer());
      prisma.cartItem.findMany
        .mockResolvedValueOnce([
          {
            id: 'line-1',
            offerId: 'offer-1',
            quantity: 2,
            currencyAtAdd: 'PLN',
          },
        ])
        .mockResolvedValueOnce([line({ quantity: 5 })]);

      await service.addItem(USER, { offerId: 'offer-1', quantity: 3 });

      expect(prisma.cartItem.create).not.toHaveBeenCalled();
      expect(prisma.cartItem.update).toHaveBeenCalledWith({
        where: { id: 'line-1' },
        data: { quantity: 5 },
      });
    });

    it('PRESERVES the price snapshot on increment (no snapshot refresh)', async () => {
      // Live price has moved since the line was created.
      prisma.offer.findUnique.mockResolvedValue(
        offer({ priceMinorCents: 5000 }),
      );
      prisma.cartItem.findMany
        .mockResolvedValueOnce([
          {
            id: 'line-1',
            offerId: 'offer-1',
            quantity: 1,
            currencyAtAdd: 'PLN',
          },
        ])
        .mockResolvedValueOnce([
          line({
            quantity: 2,
            priceAtAddMinorCents: 1000,
            offer: offer({ priceMinorCents: 5000 }),
          }),
        ]);

      const cart = await service.addItem(USER, {
        offerId: 'offer-1',
        quantity: 1,
      });

      const updateArg = firstArg<{ data: Record<string, unknown> }>(
        prisma.cartItem.update,
      );
      expect(updateArg.data).toEqual({ quantity: 2 });
      expect(updateArg.data).not.toHaveProperty('priceAtAddMinorCents');
      expect(updateArg.data).not.toHaveProperty('currencyAtAdd');
      // ...and the preserved snapshot is what flags the line.
      expect(cart.items[0].status).toBe('PRICE_CHANGED');
      expect(cart.items[0].priceAtAddMinorCents).toBe(1000);
    });

    it('404 when the offer does not exist', async () => {
      prisma.offer.findUnique.mockResolvedValue(null);
      await expect(
        service.addItem(USER, { offerId: 'nope', quantity: 1 }),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(prisma.cartItem.create).not.toHaveBeenCalled();
    });

    it('404 (not 400) when the offer is inactive', async () => {
      prisma.offer.findUnique.mockResolvedValue(offer({ isActive: false }));
      await expect(
        service.addItem(USER, { offerId: 'offer-1', quantity: 1 }),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('409 when the offer currency differs from the cart currency', async () => {
      prisma.offer.findUnique.mockResolvedValue(offer({ currency: 'EUR' }));
      prisma.cartItem.findMany.mockResolvedValueOnce([
        { id: 'line-1', offerId: 'other', quantity: 1, currencyAtAdd: 'PLN' },
      ]);

      await expect(
        service.addItem(USER, { offerId: 'offer-1', quantity: 1 }),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(prisma.cartItem.create).not.toHaveBeenCalled();
    });

    it('the currency guard does not fire on an empty cart', async () => {
      prisma.offer.findUnique.mockResolvedValue(offer({ currency: 'EUR' }));
      prisma.cartItem.findMany
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([line({ currencyAtAdd: 'EUR' })]);

      await expect(
        service.addItem(USER, { offerId: 'offer-1', quantity: 1 }),
      ).resolves.toBeDefined();
    });

    it('409 when the requested quantity exceeds stock', async () => {
      prisma.offer.findUnique.mockResolvedValue(offer({ stock: 2 }));
      prisma.cartItem.findMany.mockResolvedValueOnce([]);

      await expect(
        service.addItem(USER, { offerId: 'offer-1', quantity: 3 }),
      ).rejects.toBeInstanceOf(ConflictException);
    });

    it('409 when an INCREMENT crosses MAX_CART_ITEM_QUANTITY', async () => {
      prisma.offer.findUnique.mockResolvedValue(offer({ stock: 1000 }));
      prisma.cartItem.findMany.mockResolvedValueOnce([
        {
          id: 'line-1',
          offerId: 'offer-1',
          quantity: MAX_CART_ITEM_QUANTITY,
          currencyAtAdd: 'PLN',
        },
      ]);

      await expect(
        service.addItem(USER, { offerId: 'offer-1', quantity: 1 }),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(prisma.cartItem.update).not.toHaveBeenCalled();
    });

    it('409 when a NEW line would exceed MAX_CART_LINES', async () => {
      prisma.offer.findUnique.mockResolvedValue(offer());
      prisma.cartItem.findMany.mockResolvedValueOnce(
        Array.from({ length: MAX_CART_LINES }, (_, i) => ({
          id: `line-${i}`,
          offerId: `other-${i}`,
          quantity: 1,
          currencyAtAdd: 'PLN',
        })),
      );

      await expect(
        service.addItem(USER, { offerId: 'offer-1', quantity: 1 }),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(prisma.cartItem.create).not.toHaveBeenCalled();
    });

    it('a full cart can still increment an EXISTING line', async () => {
      prisma.offer.findUnique.mockResolvedValue(offer());
      prisma.cartItem.findMany
        .mockResolvedValueOnce(
          Array.from({ length: MAX_CART_LINES }, (_, i) => ({
            id: `line-${i}`,
            offerId: i === 0 ? 'offer-1' : `other-${i}`,
            quantity: 1,
            currencyAtAdd: 'PLN',
          })),
        )
        .mockResolvedValueOnce([line({ quantity: 2 })]);

      await expect(
        service.addItem(USER, { offerId: 'offer-1', quantity: 1 }),
      ).resolves.toBeDefined();
      expect(prisma.cartItem.update).toHaveBeenCalled();
    });

    it('retries once on the P2002 unique race and then succeeds', async () => {
      prisma.offer.findUnique.mockResolvedValue(offer());
      // 1st attempt: no line -> create -> P2002 (a concurrent add won).
      // 2nd attempt: the line is now visible -> increment path.
      prisma.cartItem.findMany
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([
          {
            id: 'line-1',
            offerId: 'offer-1',
            quantity: 1,
            currencyAtAdd: 'PLN',
          },
        ])
        .mockResolvedValueOnce([line({ quantity: 2 })]);
      prisma.cartItem.create.mockRejectedValueOnce(
        new Prisma.PrismaClientKnownRequestError('unique', {
          code: 'P2002',
          clientVersion: 'test',
        }),
      );

      const cart = await service.addItem(USER, {
        offerId: 'offer-1',
        quantity: 1,
      });

      expect(prisma.cartItem.create).toHaveBeenCalledTimes(1);
      expect(prisma.cartItem.update).toHaveBeenCalledWith({
        where: { id: 'line-1' },
        data: { quantity: 2 },
      });
      expect(cart.itemCount).toBe(1);
    });

    it('a persistent P2002 surfaces as 409, never a raw Prisma error', async () => {
      prisma.offer.findUnique.mockResolvedValue(offer());
      prisma.cartItem.findMany.mockResolvedValue([]);
      prisma.cartItem.create.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('unique', {
          code: 'P2002',
          clientVersion: 'test',
        }),
      );

      await expect(
        service.addItem(USER, { offerId: 'offer-1', quantity: 1 }),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(prisma.cartItem.create).toHaveBeenCalledTimes(2);
    });

    it('does not swallow non-P2002 Prisma errors', async () => {
      prisma.offer.findUnique.mockResolvedValue(offer());
      prisma.cartItem.findMany.mockResolvedValue([]);
      prisma.cartItem.create.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('fk', {
          code: 'P2003',
          clientVersion: 'test',
        }),
      );

      await expect(
        service.addItem(USER, { offerId: 'offer-1', quantity: 1 }),
      ).rejects.toBeInstanceOf(Prisma.PrismaClientKnownRequestError);
      expect(prisma.cartItem.create).toHaveBeenCalledTimes(1);
    });

    it('never touches offer stock (reservation is Epic 10)', async () => {
      prisma.offer.findUnique.mockResolvedValue(offer());
      prisma.cartItem.findMany
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([line()]);

      await service.addItem(USER, { offerId: 'offer-1', quantity: 1 });

      expect(
        Object.keys(prisma.offer).filter((k) => k !== 'findUnique'),
      ).toEqual([]);
    });
  });

  // -------------------------------------------------------------------
  // updateItem
  // -------------------------------------------------------------------

  describe('updateItem', () => {
    it('sets an absolute quantity and returns the recomputed cart', async () => {
      prisma.cartItem.findFirst.mockResolvedValue({
        id: 'line-1',
        offer: { stock: 10 },
      });
      withLines(line({ quantity: 4 }));

      const cart = await service.updateItem(USER, 'line-1', { quantity: 4 });

      expect(prisma.cartItem.update).toHaveBeenCalledWith({
        where: { id: 'line-1' },
        data: { quantity: 4 },
      });
      expect(cart.unitCount).toBe(4);
    });

    it('scopes the lookup by userId so another user id is a 404, never a 403', async () => {
      prisma.cartItem.findFirst.mockResolvedValue(null);

      await expect(
        service.updateItem(USER, 'someone-elses-line', { quantity: 2 }),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(prisma.cartItem.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'someone-elses-line', userId: USER },
        }),
      );
      expect(prisma.cartItem.update).not.toHaveBeenCalled();
    });

    it('409 when the new quantity exceeds live stock', async () => {
      prisma.cartItem.findFirst.mockResolvedValue({
        id: 'line-1',
        offer: { stock: 2 },
      });

      await expect(
        service.updateItem(USER, 'line-1', { quantity: 3 }),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(prisma.cartItem.update).not.toHaveBeenCalled();
    });

    it('leaves the snapshot untouched', async () => {
      prisma.cartItem.findFirst.mockResolvedValue({
        id: 'line-1',
        offer: { stock: 10 },
      });
      withLines(line({ quantity: 2 }));

      await service.updateItem(USER, 'line-1', { quantity: 2 });

      const updateArg = firstArg<{ data: Record<string, unknown> }>(
        prisma.cartItem.update,
      );
      expect(updateArg.data).toEqual({ quantity: 2 });
    });
  });

  // -------------------------------------------------------------------
  // removeItem
  // -------------------------------------------------------------------

  describe('removeItem', () => {
    it('deletes the line and returns the recomputed cart', async () => {
      prisma.cartItem.findFirst.mockResolvedValue({ id: 'line-1' });
      withLines();

      const cart = await service.removeItem(USER, 'line-1');

      expect(prisma.cartItem.delete).toHaveBeenCalledWith({
        where: { id: 'line-1' },
      });
      expect(cart.itemCount).toBe(0);
      expect(cart.currency).toBeNull();
    });

    it("404 for another user's item id (no 403, no existence leak)", async () => {
      prisma.cartItem.findFirst.mockResolvedValue(null);

      await expect(
        service.removeItem(USER, 'someone-elses-line'),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(prisma.cartItem.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'someone-elses-line', userId: USER },
        }),
      );
      expect(prisma.cartItem.delete).not.toHaveBeenCalled();
    });

    it('is deliberately NOT idempotent: removing an already-removed id is a 404', async () => {
      prisma.cartItem.findFirst.mockResolvedValue(null);
      await expect(service.removeItem(USER, 'gone')).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });
  });

  // -------------------------------------------------------------------
  // clear
  // -------------------------------------------------------------------

  describe('clear', () => {
    it('deletes every line for the user and returns the empty cart', async () => {
      withLines();
      const cart = await service.clear(USER);

      expect(prisma.cartItem.deleteMany).toHaveBeenCalledWith({
        where: { userId: USER },
      });
      expect(cart).toEqual({
        items: [],
        currency: null,
        totalMinorCents: 0,
        itemCount: 0,
        unitCount: 0,
        hasIssues: false,
      });
    });

    it('does not throw on an already-empty cart', async () => {
      prisma.cartItem.deleteMany.mockResolvedValue({ count: 0 });
      withLines();
      await expect(service.clear(USER)).resolves.toBeDefined();
    });
  });
});
