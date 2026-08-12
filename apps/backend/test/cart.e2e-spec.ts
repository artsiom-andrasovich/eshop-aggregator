import { INestApplication } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import type { Currency } from '@prisma/client';
import request from 'supertest';
import cookieParser from 'cookie-parser';
import type { CartView } from '@eshop/shared';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/prisma/prisma.service';

/**
 * End-to-end suite for the shopping cart, driven through the real HTTP API
 * with real JWTs obtained from the auth endpoints.
 *
 * Offers are seeded DIRECTLY through Prisma (seller -> product -> offer). The
 * cart has nothing to do with the sync engine, so this suite deliberately does
 * not touch the docker mock sellers: coupling to them would make it slow and
 * flaky for no coverage gain.
 *
 * Runs SERIALLY (maxWorkers=1) against the same database as the other e2e
 * suites, so every row created here is removed again in afterEach/afterAll.
 */

const USER_A = { email: 'cart-a@example.com', password: 'CartUserA123!' };
const USER_B = { email: 'cart-b@example.com', password: 'CartUserB123!' };

interface SeededOffer {
  offerId: string;
  productId: string;
  sellerId: string;
  productName: string;
  sellerName: string;
  priceMinorCents: number;
  currency: Currency;
  stock: number;
}

interface ErrorBody {
  statusCode: number;
  message: string | string[];
}

describe('Cart (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;

  let userAId: string;
  let userBId: string;
  let tokenA: string;
  let tokenB: string;

  // Everything seeded by the current test, torn down in afterEach.
  const seededSellerIds: string[] = [];
  const seededProductIds: string[] = [];

  let seedCounter = 0;

  const http = () => request(app.getHttpServer());

  const asA = (req: request.Test): request.Test =>
    req.set('Authorization', `Bearer ${tokenA}`);
  const asB = (req: request.Test): request.Test =>
    req.set('Authorization', `Bearer ${tokenB}`);

  const cartOf = (res: request.Response): CartView => res.body as CartView;
  const errorOf = (res: request.Response): ErrorBody => res.body as ErrorBody;

  /** Creates a fresh seller + product + offer triple and tracks it for cleanup. */
  const seedOffer = async (
    overrides: Partial<{
      priceMinorCents: number;
      currency: Currency;
      stock: number;
      isActive: boolean;
      productName: string;
    }> = {},
  ): Promise<SeededOffer> => {
    seedCounter += 1;
    const tag = `cart-e2e-${Date.now()}-${seedCounter}`;

    const priceMinorCents = overrides.priceMinorCents ?? 12999;
    const currency: Currency = overrides.currency ?? 'PLN';
    const stock = overrides.stock ?? 10;
    const isActive = overrides.isActive ?? true;
    const productName = overrides.productName ?? `Cart Test Product ${tag}`;
    const sellerName = `Cart Test Seller ${tag}`;

    const seller = await prisma.seller.create({
      data: { name: sellerName, baseUrl: `http://cart-e2e.invalid/${tag}` },
    });
    seededSellerIds.push(seller.id);

    const product = await prisma.product.create({
      data: {
        name: productName,
        images: [`https://cart-e2e.invalid/${tag}.jpg`],
        categoryPath: 'Electronics > Audio',
        offerCount: 1,
        minPriceMinorCents: priceMinorCents,
        currency,
        hasStock: stock > 0,
      },
    });
    seededProductIds.push(product.id);

    const offer = await prisma.offer.create({
      data: {
        sellerId: seller.id,
        productId: product.id,
        externalId: tag,
        name: productName,
        priceMinorCents,
        currency,
        stock,
        isActive,
        images: [`https://cart-e2e.invalid/${tag}.jpg`],
        lastSeenAt: new Date(),
        rawPayload: {},
      },
    });

    return {
      offerId: offer.id,
      productId: product.id,
      sellerId: seller.id,
      productName,
      sellerName,
      priceMinorCents,
      currency,
      stock,
    };
  };

  const addToCart = (offerId: string, quantity?: number): request.Test =>
    asA(http().post('/api/cart/items')).send(
      quantity === undefined ? { offerId } : { offerId, quantity },
    );

  const registerAndLogin = async (creds: {
    email: string;
    password: string;
  }): Promise<{ id: string; token: string }> => {
    await prisma.user.deleteMany({ where: { email: creds.email } });
    const res = await http()
      .post('/api/auth/register')
      .send({ ...creds, displayName: creds.email })
      .expect(201);
    const body = res.body as { accessToken: string; user: { id: string } };
    return { id: body.user.id, token: body.accessToken };
  };

  const login = async (creds: {
    email: string;
    password: string;
  }): Promise<string> => {
    const res = await http().post('/api/auth/login').send(creds).expect(200);
    return (res.body as { accessToken: string }).accessToken;
  };

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleFixture.createNestApplication();
    app.use(cookieParser());
    app.setGlobalPrefix('api');
    await app.init();

    prisma = app.get(PrismaService);

    const a = await registerAndLogin(USER_A);
    userAId = a.id;
    tokenA = a.token;

    const b = await registerAndLogin(USER_B);
    userBId = b.id;
    tokenB = b.token;
  });

  afterEach(async () => {
    // Cart rows first (they FK to offers), then the seeded catalog rows.
    await prisma.cartItem.deleteMany({
      where: { userId: { in: [userAId, userBId] } },
    });
    if (seededSellerIds.length > 0) {
      await prisma.offer.deleteMany({
        where: { sellerId: { in: seededSellerIds } },
      });
      await prisma.product.deleteMany({
        where: { id: { in: seededProductIds } },
      });
      await prisma.seller.deleteMany({
        where: { id: { in: seededSellerIds } },
      });
      seededSellerIds.length = 0;
      seededProductIds.length = 0;
    }
  });

  afterAll(async () => {
    // Cascades remove the users' refresh tokens and any stray cart rows.
    await prisma.user.deleteMany({
      where: { email: { in: [USER_A.email, USER_B.email] } },
    });
    await prisma.$disconnect();
    await app.close();
  });

  // -------------------------------------------------------------------
  // Auth + empty cart
  // -------------------------------------------------------------------

  it('rejects an unauthenticated request with 401', async () => {
    await http().get('/api/cart').expect(401);
    await http().post('/api/cart/items').send({ offerId: 'x' }).expect(401);
    await http().delete('/api/cart').expect(401);
    await http()
      .get('/api/cart')
      .set('Authorization', 'Bearer nope')
      .expect(401);
  });

  // The shared exception filter used to stamp every body that lacked an
  // `error` key as "Internal Server Error", which made these client errors
  // look like server crashes. These two cases pin the envelope end-to-end.
  it('labels a 401 as Unauthorized, not Internal Server Error', async () => {
    const res = await http().get('/api/cart').expect(401);
    const body = res.body as { statusCode: number; error: string };

    expect(body.statusCode).toBe(401);
    expect(body.error).toBe('Unauthorized');
  });

  it('labels a validation 400 as Bad Request and names the bad fields', async () => {
    const res = await asA(
      http()
        .post('/api/cart/items')
        .send({ offerId: 'not-a-uuid', quantity: 0 }),
    ).expect(400);
    const body = res.body as { error: string; message: string | string[] };

    expect(body.error).toBe('Bad Request');
    expect(Array.isArray(body.message)).toBe(true);
    expect(body.message).toEqual(
      expect.arrayContaining([
        expect.stringContaining('offerId'),
        expect.stringContaining('quantity'),
      ]),
    );
  });

  it('returns an empty cart for a user who never added anything', async () => {
    const res = await asA(http().get('/api/cart')).expect(200);
    const cart = cartOf(res);

    expect(cart).toEqual({
      items: [],
      currency: null,
      totalMinorCents: 0,
      itemCount: 0,
      unitCount: 0,
      hasIssues: false,
    });
  });

  // -------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------

  it('handles the full lifecycle: add -> read -> patch -> remove line -> clear', async () => {
    const first = await seedOffer({ priceMinorCents: 2499, stock: 10 });
    const second = await seedOffer({ priceMinorCents: 1000, stock: 5 });

    // add -> the mutation itself answers with the FULL cart
    const addRes = await addToCart(first.offerId, 2).expect(200);
    const afterAdd = cartOf(addRes);
    expect(afterAdd.items).toHaveLength(1);
    expect(afterAdd.items[0]).toEqual({
      id: expect.any(String) as string,
      offerId: first.offerId,
      productId: first.productId,
      productName: first.productName,
      productImage: expect.stringContaining('cart-e2e.invalid') as string,
      sellerId: first.sellerId,
      sellerName: first.sellerName,
      quantity: 2,
      unitPriceMinorCents: 2499,
      priceAtAddMinorCents: 2499,
      currency: 'PLN',
      lineTotalMinorCents: 4998,
      availableStock: 10,
      status: 'OK',
    });
    expect(afterAdd.currency).toBe('PLN');
    expect(afterAdd.totalMinorCents).toBe(4998);
    expect(afterAdd.itemCount).toBe(1);
    expect(afterAdd.unitCount).toBe(2);
    expect(afterAdd.hasIssues).toBe(false);

    // a second, different offer becomes a second line
    const addSecond = await addToCart(second.offerId, 3).expect(200);
    const twoLines = cartOf(addSecond);
    expect(twoLines.items).toHaveLength(2);
    expect(twoLines.totalMinorCents).toBe(4998 + 3000);
    expect(twoLines.unitCount).toBe(5);

    // GET reflects exactly what the mutation returned
    const readRes = await asA(http().get('/api/cart')).expect(200);
    expect(cartOf(readRes)).toEqual(twoLines);

    // PATCH sets an ABSOLUTE quantity and returns the whole cart
    const lineId = twoLines.items[0].id;
    const patchRes = await asA(http().patch(`/api/cart/items/${lineId}`))
      .send({ quantity: 4 })
      .expect(200);
    const afterPatch = cartOf(patchRes);
    expect(afterPatch.items).toHaveLength(2);
    expect(afterPatch.items[0].quantity).toBe(4);
    expect(afterPatch.items[0].lineTotalMinorCents).toBe(4 * 2499);
    expect(afterPatch.totalMinorCents).toBe(4 * 2499 + 3000);
    expect(afterPatch.unitCount).toBe(7);

    // DELETE one line -> full cart minus that line
    const removeRes = await asA(
      http().delete(`/api/cart/items/${lineId}`),
    ).expect(200);
    const afterRemove = cartOf(removeRes);
    expect(afterRemove.items).toHaveLength(1);
    expect(afterRemove.items[0].offerId).toBe(second.offerId);
    expect(afterRemove.totalMinorCents).toBe(3000);
    expect(afterRemove.itemCount).toBe(1);

    // removing the same id again is a 404 (removal is not idempotent)
    await asA(http().delete(`/api/cart/items/${lineId}`)).expect(404);

    // DELETE the whole cart
    const clearRes = await asA(http().delete('/api/cart')).expect(200);
    expect(cartOf(clearRes)).toEqual({
      items: [],
      currency: null,
      totalMinorCents: 0,
      itemCount: 0,
      unitCount: 0,
      hasIssues: false,
    });

    // clearing an already-empty cart is a no-op, not an error
    await asA(http().delete('/api/cart')).expect(200);
    expect(
      cartOf(await asA(http().get('/api/cart')).expect(200)).items,
    ).toEqual([]);
  });

  it('increments the existing line when the same offer is added twice', async () => {
    const offer = await seedOffer({ priceMinorCents: 500, stock: 20 });

    const firstAdd = cartOf(await addToCart(offer.offerId, 2).expect(200));
    expect(firstAdd.items).toHaveLength(1);
    const lineId = firstAdd.items[0].id;

    const secondAdd = cartOf(await addToCart(offer.offerId, 3).expect(200));
    expect(secondAdd.items).toHaveLength(1);
    expect(secondAdd.items[0].id).toBe(lineId); // same line, not a new one
    expect(secondAdd.items[0].quantity).toBe(5);
    expect(secondAdd.itemCount).toBe(1);
    expect(secondAdd.unitCount).toBe(5);
    expect(secondAdd.totalMinorCents).toBe(2500);

    // and only one row exists in the database
    expect(
      await prisma.cartItem.count({
        where: { userId: userAId, offerId: offer.offerId },
      }),
    ).toBe(1);

    // quantity defaults to 1 when omitted
    const thirdAdd = cartOf(await addToCart(offer.offerId).expect(200));
    expect(thirdAdd.items[0].quantity).toBe(6);
  });

  it('persists the cart across a fresh login / new request cycle', async () => {
    const offer = await seedOffer({ priceMinorCents: 3300, stock: 7 });
    await addToCart(offer.offerId, 2).expect(200);

    // A brand-new token from a fresh login sees the same cart. (The JWT string
    // itself may be byte-identical when both are minted in the same second —
    // what matters is that the cart survives a new authentication.)
    const freshToken = await login(USER_A);
    expect(freshToken).toEqual(expect.any(String));

    const res = await request(app.getHttpServer())
      .get('/api/cart')
      .set('Authorization', `Bearer ${freshToken}`)
      .expect(200);
    const cart = cartOf(res);
    expect(cart.items).toHaveLength(1);
    expect(cart.items[0].offerId).toBe(offer.offerId);
    expect(cart.items[0].quantity).toBe(2);
    expect(cart.totalMinorCents).toBe(6600);
  });

  // -------------------------------------------------------------------
  // Guards: currency, stock, validation
  // -------------------------------------------------------------------

  it('rejects an offer priced in a different currency with 409', async () => {
    const pln = await seedOffer({ currency: 'PLN', priceMinorCents: 1000 });
    const eur = await seedOffer({ currency: 'EUR', priceMinorCents: 1000 });

    await addToCart(pln.offerId, 1).expect(200);

    const res = await addToCart(eur.offerId, 1).expect(409);
    expect(errorOf(res).message).toContain('PLN');

    // the cart is untouched by the rejected add
    const cart = cartOf(await asA(http().get('/api/cart')).expect(200));
    expect(cart.items).toHaveLength(1);
    expect(cart.currency).toBe('PLN');

    // ...but the same currency still goes in fine
    const alsoPln = await seedOffer({ currency: 'PLN', priceMinorCents: 250 });
    const ok = cartOf(await addToCart(alsoPln.offerId, 1).expect(200));
    expect(ok.items).toHaveLength(2);
    expect(ok.currency).toBe('PLN');
  });

  it('rejects a quantity above the available stock with 409', async () => {
    const offer = await seedOffer({ stock: 3, priceMinorCents: 100 });

    const overAdd = await addToCart(offer.offerId, 4).expect(409);
    expect(errorOf(overAdd).message).toContain('3');
    expect(await prisma.cartItem.count({ where: { userId: userAId } })).toBe(0);

    // within stock is fine; an increment that would cross the ceiling is not
    const lineId = cartOf(await addToCart(offer.offerId, 3).expect(200))
      .items[0].id;
    await addToCart(offer.offerId, 1).expect(409);

    // PATCH is guarded by the same rule
    await asA(http().patch(`/api/cart/items/${lineId}`))
      .send({ quantity: 4 })
      .expect(409);

    const cart = cartOf(await asA(http().get('/api/cart')).expect(200));
    expect(cart.items[0].quantity).toBe(3);
  });

  it('rejects a zero, negative or non-integer quantity with 400 (never clamps)', async () => {
    const offer = await seedOffer({ stock: 10 });

    for (const quantity of [0, -1, 1.5, 100]) {
      await addToCart(offer.offerId, quantity).expect(400);
    }
    await asA(http().post('/api/cart/items'))
      .send({ offerId: offer.offerId, quantity: '2' })
      .expect(400);
    await asA(http().post('/api/cart/items'))
      .send({ offerId: 'not-a-uuid', quantity: 1 })
      .expect(400);

    // nothing was silently created or clamped
    expect(await prisma.cartItem.count({ where: { userId: userAId } })).toBe(0);

    const lineId = cartOf(await addToCart(offer.offerId, 1).expect(200))
      .items[0].id;
    for (const quantity of [0, -1, 2.5]) {
      await asA(http().patch(`/api/cart/items/${lineId}`))
        .send({ quantity })
        .expect(400);
    }
    // quantity is required on PATCH — there is no sensible default
    await asA(http().patch(`/api/cart/items/${lineId}`))
      .send({})
      .expect(400);

    const cart = cartOf(await asA(http().get('/api/cart')).expect(200));
    expect(cart.items[0].quantity).toBe(1);
  });

  it('rejects a malformed (non-UUID) cart item id with 400', async () => {
    await asA(http().patch('/api/cart/items/not-a-uuid'))
      .send({ quantity: 1 })
      .expect(400);
    await asA(http().delete('/api/cart/items/not-a-uuid')).expect(400);
  });

  it('returns 404 when adding an unknown or deactivated offer', async () => {
    const inactive = await seedOffer({ isActive: false });

    await addToCart('00000000-0000-4000-8000-000000000000', 1).expect(404);
    await addToCart(inactive.offerId, 1).expect(404);
  });

  // -------------------------------------------------------------------
  // Stale-offer statuses — the cart must degrade, never fail
  // -------------------------------------------------------------------

  it('flags a deactivated offer as UNAVAILABLE without failing or dropping the line', async () => {
    const offer = await seedOffer({ priceMinorCents: 4000, stock: 5 });
    const good = await seedOffer({ priceMinorCents: 1000, stock: 5 });

    await addToCart(offer.offerId, 2).expect(200);
    await addToCart(good.offerId, 1).expect(200);

    // Sync deactivates the offer underneath the filled cart.
    await prisma.offer.update({
      where: { id: offer.offerId },
      data: { isActive: false },
    });

    const cart = cartOf(await asA(http().get('/api/cart')).expect(200));

    const stale = cart.items.find((item) => item.offerId === offer.offerId);
    expect(stale).toBeDefined();
    expect(stale?.status).toBe('UNAVAILABLE');
    expect(stale?.quantity).toBe(2); // still there, not silently removed
    expect(stale?.lineTotalMinorCents).toBe(0); // excluded from the total
    expect(cart.itemCount).toBe(2);
    expect(cart.unitCount).toBe(3);
    expect(cart.totalMinorCents).toBe(1000); // only the healthy line
    expect(cart.hasIssues).toBe(true);
    // The cart still knows its currency from the snapshot.
    expect(cart.currency).toBe('PLN');

    // The line is still individually addressable: it can be removed by hand.
    const afterRemove = cartOf(
      await asA(http().delete(`/api/cart/items/${stale!.id}`)).expect(200),
    );
    expect(afterRemove.items).toHaveLength(1);
    expect(afterRemove.hasIssues).toBe(false);
  });

  it('flags PRICE_CHANGED and totals from the LIVE price, not the snapshot', async () => {
    const offer = await seedOffer({ priceMinorCents: 2000, stock: 10 });
    await addToCart(offer.offerId, 3).expect(200);

    await prisma.offer.update({
      where: { id: offer.offerId },
      data: { priceMinorCents: 2500 },
    });

    const cart = cartOf(await asA(http().get('/api/cart')).expect(200));
    const line = cart.items[0];

    expect(line.status).toBe('PRICE_CHANGED');
    expect(line.priceAtAddMinorCents).toBe(2000); // snapshot preserved
    expect(line.unitPriceMinorCents).toBe(2500); // live price
    expect(line.lineTotalMinorCents).toBe(7500); // 3 * live price
    expect(cart.totalMinorCents).toBe(7500); // price change is a notice, not a blocker
    expect(cart.hasIssues).toBe(true);

    // Bumping the quantity must NOT refresh the snapshot (and thus not clear
    // a price warning the user has not acknowledged).
    const afterPatch = cartOf(
      await asA(http().patch(`/api/cart/items/${line.id}`))
        .send({ quantity: 4 })
        .expect(200),
    );
    expect(afterPatch.items[0].priceAtAddMinorCents).toBe(2000);
    expect(afterPatch.items[0].status).toBe('PRICE_CHANGED');
    expect(afterPatch.totalMinorCents).toBe(10000);
  });

  it('flags INSUFFICIENT_STOCK and OUT_OF_STOCK when stock drops underneath the cart', async () => {
    const offer = await seedOffer({ priceMinorCents: 1500, stock: 10 });
    await addToCart(offer.offerId, 4).expect(200);

    // stock drops below the cart quantity, but is not yet zero
    await prisma.offer.update({
      where: { id: offer.offerId },
      data: { stock: 2 },
    });

    let cart = cartOf(await asA(http().get('/api/cart')).expect(200));
    expect(cart.items[0].status).toBe('INSUFFICIENT_STOCK');
    expect(cart.items[0].availableStock).toBe(2);
    expect(cart.items[0].quantity).toBe(4);
    expect(cart.items[0].lineTotalMinorCents).toBe(0);
    expect(cart.totalMinorCents).toBe(0);
    expect(cart.hasIssues).toBe(true);

    // stock hits exactly zero
    await prisma.offer.update({
      where: { id: offer.offerId },
      data: { stock: 0 },
    });

    cart = cartOf(await asA(http().get('/api/cart')).expect(200));
    expect(cart.items[0].status).toBe('OUT_OF_STOCK');
    expect(cart.items[0].availableStock).toBe(0);
    expect(cart.totalMinorCents).toBe(0);
    expect(cart.hasIssues).toBe(true);

    // Availability outranks price: a line that is both out of stock and
    // price-changed reports OUT_OF_STOCK.
    await prisma.offer.update({
      where: { id: offer.offerId },
      data: { priceMinorCents: 9999 },
    });
    cart = cartOf(await asA(http().get('/api/cart')).expect(200));
    expect(cart.items[0].status).toBe('OUT_OF_STOCK');

    // ...and deactivation outranks everything.
    await prisma.offer.update({
      where: { id: offer.offerId },
      data: { isActive: false },
    });
    cart = cartOf(await asA(http().get('/api/cart')).expect(200));
    expect(cart.items[0].status).toBe('UNAVAILABLE');
  });

  // -------------------------------------------------------------------
  // Isolation between users
  // -------------------------------------------------------------------

  it("keeps carts isolated: user B cannot see or mutate user A's line", async () => {
    const offer = await seedOffer({ priceMinorCents: 700, stock: 10 });

    const aCart = cartOf(await addToCart(offer.offerId, 2).expect(200));
    const aLineId = aCart.items[0].id;

    // B's cart is empty and unaffected.
    const bCart = cartOf(await asB(http().get('/api/cart')).expect(200));
    expect(bCart.items).toEqual([]);
    expect(bCart.currency).toBeNull();

    // B cannot touch A's line: 404, never 403 (a 403 would confirm it exists).
    await asB(http().patch(`/api/cart/items/${aLineId}`))
      .send({ quantity: 9 })
      .expect(404);
    await asB(http().delete(`/api/cart/items/${aLineId}`)).expect(404);

    // B adding the same offer creates B's OWN line.
    const bAdd = cartOf(
      await asB(http().post('/api/cart/items'))
        .send({ offerId: offer.offerId, quantity: 1 })
        .expect(200),
    );
    expect(bAdd.items).toHaveLength(1);
    expect(bAdd.items[0].id).not.toBe(aLineId);
    expect(bAdd.items[0].quantity).toBe(1);

    // B clearing their cart does not touch A's.
    await asB(http().delete('/api/cart')).expect(200);

    // A's cart is genuinely unchanged throughout.
    const aAfter = cartOf(await asA(http().get('/api/cart')).expect(200));
    expect(aAfter).toEqual(aCart);
    expect(
      await prisma.cartItem.findUniqueOrThrow({ where: { id: aLineId } }),
    ).toMatchObject({ userId: userAId, quantity: 2 });
  });

  // -------------------------------------------------------------------
  // Stock ownership — Epic 10, not the cart
  // -------------------------------------------------------------------

  it('never reserves or decrements offer stock', async () => {
    const offer = await seedOffer({ priceMinorCents: 1200, stock: 8 });

    const lineId = cartOf(await addToCart(offer.offerId, 3).expect(200))
      .items[0].id;
    await addToCart(offer.offerId, 2).expect(200);
    await asA(http().patch(`/api/cart/items/${lineId}`))
      .send({ quantity: 6 })
      .expect(200);

    const after = await prisma.offer.findUniqueOrThrow({
      where: { id: offer.offerId },
    });
    expect(after.stock).toBe(8); // untouched — stock movement belongs to checkout

    await asA(http().delete('/api/cart')).expect(200);
    const afterClear = await prisma.offer.findUniqueOrThrow({
      where: { id: offer.offerId },
    });
    expect(afterClear.stock).toBe(8);
  });
});
