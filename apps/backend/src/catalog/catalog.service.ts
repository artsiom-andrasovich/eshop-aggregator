import { Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type {
  ListProductsQuery,
  ProductDetail,
  ProductListResult,
  ProductSort,
} from '@eshop/shared';
import { PrismaService } from '@app/prisma/prisma.service';
import { UUID_RE } from './catalog.constants';

// Only products with at least one active offer are ever visible.
const VISIBLE: Prisma.ProductWhereInput = {
  offers: { some: { isActive: true } },
};

@Injectable()
export class CatalogService {
  constructor(private readonly prisma: PrismaService) {}

  private orderBy(
    sort: ProductSort,
  ):
    | Prisma.ProductOrderByWithRelationInput
    | Prisma.ProductOrderByWithRelationInput[] {
    switch (sort) {
      case 'price_asc':
        return { minPriceMinorCents: { sort: 'asc', nulls: 'last' } };
      case 'price_desc':
        return { minPriceMinorCents: { sort: 'desc', nulls: 'last' } };
      case 'name_asc':
        return { name: 'asc' };
      case 'newest':
      default:
        return { createdAt: 'desc' };
    }
  }

  public async listProducts(
    query: ListProductsQuery,
  ): Promise<ProductListResult> {
    const { page, limit, category, minPrice, maxPrice, inStock, sort } = query;

    // Filtering uses the DENORMALIZED product columns, never a runtime
    // aggregate over the offers relation.
    // Prisma ignores `undefined` fields (top-level and nested), so absent
    // filters simply don't constrain the query — no manual presence checks.
    const where: Prisma.ProductWhereInput = {
      ...VISIBLE,
      categoryPath: category,
      minPriceMinorCents: { gte: minPrice, lte: maxPrice },
      hasStock: inStock,
    };

    // Single round-trip: findMany + count. `total` is a real DB count,
    // never items.length. No offers are fetched here, so there is no N+1.
    const [rows, total] = await this.prisma.$transaction([
      this.prisma.product.findMany({
        where,
        orderBy: this.orderBy(sort),
        skip: (page - 1) * limit,
        take: limit,
        select: {
          id: true,
          gtin: true,
          name: true,
          categoryPath: true,
          images: true,
          offerCount: true,
          minPriceMinorCents: true,
          currency: true,
          hasStock: true,
        },
      }),
      this.prisma.product.count({ where }),
    ]);

    return {
      items: rows,
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit),
    };
  }

  public async getProduct(id: string): Promise<ProductDetail> {
    // Treat malformed ids the same as unknown ids: 404, not a 500 from Prisma.
    if (!UUID_RE.test(id)) {
      throw new NotFoundException('Product not found');
    }

    // Single query with a scoped include — active offers only, cheapest first.
    // rawPayload is NEVER selected.
    const product = await this.prisma.product.findFirst({
      where: { id, ...VISIBLE },
      select: {
        id: true,
        gtin: true,
        name: true,
        description: true,
        categoryPath: true,
        images: true,
        offerCount: true,
        minPriceMinorCents: true,
        currency: true,
        hasStock: true,
        offers: {
          where: { isActive: true },
          orderBy: { priceMinorCents: 'asc' },
          select: {
            sellerId: true,
            priceMinorCents: true,
            currency: true,
            stock: true,
            isActive: true,
            lastSeenAt: true,
            seller: { select: { name: true } },
          },
        },
      },
    });

    if (!product) {
      throw new NotFoundException('Product not found');
    }

    const { offers, ...rest } = product;

    return {
      ...rest,
      offers: offers.map((o) => ({
        sellerId: o.sellerId,
        sellerName: o.seller.name,
        priceMinorCents: o.priceMinorCents,
        currency: o.currency,
        stock: o.stock,
        isActive: o.isActive,
        lastSeenAt: o.lastSeenAt,
      })),
    };
  }

  public async listCategories(): Promise<
    { categoryPath: string; count: number }[]
  > {
    // Distinct category paths with product counts, restricted to visible
    // (has-active-offer) products. Grouped in the DB, single query.
    const grouped = await this.prisma.product.groupBy({
      by: ['categoryPath'],
      where: { ...VISIBLE, categoryPath: { not: null } },
      _count: { _all: true },
      orderBy: { categoryPath: 'asc' },
    });

    return grouped
      .filter(
        (g): g is typeof g & { categoryPath: string } =>
          g.categoryPath !== null,
      )
      .map((g) => ({ categoryPath: g.categoryPath, count: g._count._all }));
  }
}
