import { PrismaClient } from '@prisma/client';

/**
 * Truncate every table this suite touches. CASCADE + RESTART IDENTITY so tests
 * never depend on ordering or leftover rows.
 */
export async function resetDb(prisma: PrismaClient): Promise<void> {
  await prisma.$executeRawUnsafe(
    'TRUNCATE TABLE ' +
      [
        'quarantined_items',
        'sync_runs',
        'offers',
        'products',
        'seller_health',
        'sellers',
        'refresh_tokens',
        'users',
      ].join(', ') +
      ' RESTART IDENTITY CASCADE',
  );
}

/** Create a product + one offer for a seller, so offer-count paths have data. */
export async function seedOffer(
  prisma: PrismaClient,
  sellerId: string,
  externalId: string,
): Promise<void> {
  const product = await prisma.product.create({
    data: { name: `product-${externalId}` },
  });
  await prisma.offer.create({
    data: {
      sellerId,
      productId: product.id,
      externalId,
      name: `offer-${externalId}`,
      priceMinorCents: 1999,
      currency: 'PLN',
      stock: 5,
      lastSeenAt: new Date(),
      rawPayload: {},
    },
  });
}
