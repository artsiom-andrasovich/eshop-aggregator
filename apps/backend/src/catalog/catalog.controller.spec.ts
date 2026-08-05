import type { Server } from 'node:http';
import { INestApplication } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { PrismaClient } from '@prisma/client';
import request from 'supertest';
import { AppModule } from '@app/app.module';
import { PrismaService } from '@app/prisma/prisma.service';
import { CatalogModule } from './catalog.module';
import { CatalogService } from './catalog.service';
import { ListProductsQuery } from './dto/list-products.dto';

interface OfferSeed {
  priceMinorCents: number;
  currency?: 'PLN' | 'EUR' | 'USD';
  stock: number;
  isActive?: boolean;
}

// Shapes of the JSON the endpoints return, so the tests read typed bodies
// instead of `any`.
interface ProductListItem {
  id: string;
  gtin: string | null;
  name: string;
  categoryPath: string | null;
  images: string[];
  offerCount: number;
  minPriceMinorCents: number | null;
  currency: string | null;
  hasStock: boolean;
}

interface ProductListResponse {
  items: ProductListItem[];
  page: number;
  limit: number;
  total: number;
  totalPages: number;
}

interface OfferView {
  sellerId: string;
  sellerName: string;
  priceMinorCents: number;
  currency: string;
  stock: number;
  isActive: boolean;
  lastSeenAt: string;
}

interface ProductDetailResponse {
  id: string;
  gtin: string | null;
  name: string;
  description: string | null;
  categoryPath: string | null;
  images: string[];
  offerCount: number;
  minPriceMinorCents: number | null;
  currency: string | null;
  hasStock: boolean;
  offers: OfferView[];
}

interface CategoryCount {
  categoryPath: string;
  count: number;
}

// supertest types res.body as `any`; narrow it once, in one place.
const bodyOf = <T>(res: request.Response): T => res.body as T;

describe('CatalogController (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let sellerId: string;
  let sellerName: string;

  const truncate = async () => {
    await prisma.offer.deleteMany();
    await prisma.product.deleteMany();
    await prisma.seller.deleteMany();
  };

  // Creates a product plus its offers and sets the denormalized columns to
  // match the ACTIVE offers (mimicking what the sync recompute would do).
  const seedProduct = async (opts: {
    name: string;
    gtin?: string | null;
    categoryPath?: string | null;
    offers: OfferSeed[];
    createdAt?: Date;
  }) => {
    const active = opts.offers.filter((o) => o.isActive !== false);
    const minPrice = active.length
      ? Math.min(...active.map((o) => o.priceMinorCents))
      : null;
    const hasStock = active.some((o) => o.stock > 0);
    const currency = active[0]?.currency ?? 'PLN';

    return prisma.product.create({
      data: {
        name: opts.name,
        gtin: opts.gtin ?? null,
        categoryPath: opts.categoryPath ?? null,
        images: ['https://img/1.png'],
        offerCount: opts.offers.length,
        minPriceMinorCents: minPrice,
        currency: minPrice !== null ? currency : null,
        hasStock,
        ...(opts.createdAt ? { createdAt: opts.createdAt } : {}),
        offers: {
          create: opts.offers.map((o, i) => ({
            sellerId,
            externalId: `${opts.name}-${i}-${Math.random().toString(36).slice(2)}`,
            name: opts.name,
            priceMinorCents: o.priceMinorCents,
            currency: o.currency ?? 'PLN',
            stock: o.stock,
            isActive: o.isActive ?? true,
            lastSeenAt: new Date(),
            rawPayload: { secret: 'DO_NOT_LEAK', source: 'seed' },
          })),
        },
      },
    });
  };

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule, CatalogModule],
    }).compile();

    app = moduleFixture.createNestApplication();
    app.setGlobalPrefix('api');
    await app.init();

    prisma = app.get(PrismaService);

    await truncate();
    const seller = await prisma.seller.create({
      data: { name: 'Acme Store', baseUrl: `https://acme-${Date.now()}.test` },
    });
    sellerId = seller.id;
    sellerName = seller.name;
  });

  afterAll(async () => {
    await truncate();
    await prisma.$disconnect();
    await app.close();
  });

  beforeEach(async () => {
    await prisma.offer.deleteMany();
    await prisma.product.deleteMany();
  });

  const http = () => request(app.getHttpServer() as Server);

  describe('GET /products', () => {
    it('empty DB -> { items: [], total: 0, totalPages: 0 } with 200 (never 404)', async () => {
      const res = await http().get('/api/products').expect(200);
      expect(bodyOf<ProductListResponse>(res)).toEqual({
        items: [],
        page: 1,
        limit: 20,
        total: 0,
        totalPages: 0,
      });
    });

    it('pagination beyond the end returns an empty array, not an error', async () => {
      await seedProduct({
        name: 'A',
        offers: [{ priceMinorCents: 100, stock: 5 }],
      });
      const res = await http().get('/api/products?page=5&limit=20').expect(200);
      const body = bodyOf<ProductListResponse>(res);
      expect(body.items).toEqual([]);
      expect(body.total).toBe(1);
      expect(body.totalPages).toBe(1);
    });

    it('returns a real total via count, not items.length', async () => {
      for (let i = 0; i < 3; i++) {
        await seedProduct({
          name: `P${i}`,
          offers: [{ priceMinorCents: 100 + i, stock: 1 }],
        });
      }
      const res = await http().get('/api/products?limit=2').expect(200);
      const body = bodyOf<ProductListResponse>(res);
      expect(body.items).toHaveLength(2);
      expect(body.total).toBe(3);
      expect(body.totalPages).toBe(2);
    });

    it('rejects invalid pagination/sort with 400 (no silent clamp)', async () => {
      await http().get('/api/products?page=0').expect(400);
      await http().get('/api/products?limit=101').expect(400);
      await http().get('/api/products?limit=500').expect(400);
      await http().get('/api/products?sort=bogus').expect(400);
      await http().get('/api/products?page=abc').expect(400);
      await http().get('/api/products?limit=1.5').expect(400);
    });

    it('hides products whose offers are ALL inactive', async () => {
      await seedProduct({
        name: 'AllInactive',
        offers: [{ priceMinorCents: 100, stock: 5, isActive: false }],
      });
      await seedProduct({
        name: 'Visible',
        offers: [{ priceMinorCents: 200, stock: 5 }],
      });

      const res = await http().get('/api/products').expect(200);
      const body = bodyOf<ProductListResponse>(res);
      expect(body.total).toBe(1);
      expect(body.items.map((p) => p.name)).toEqual(['Visible']);
    });

    it('category filter matches categoryPath exactly', async () => {
      await seedProduct({
        name: 'Phone',
        categoryPath: 'electronics/phones',
        offers: [{ priceMinorCents: 100, stock: 1 }],
      });
      await seedProduct({
        name: 'Shirt',
        categoryPath: 'apparel/shirts',
        offers: [{ priceMinorCents: 100, stock: 1 }],
      });

      const res = await http()
        .get('/api/products?category=electronics/phones')
        .expect(200);
      const body = bodyOf<ProductListResponse>(res);
      expect(body.total).toBe(1);
      expect(body.items[0].name).toBe('Phone');
    });

    it('inStock filter uses the denormalized hasStock column', async () => {
      await seedProduct({
        name: 'InStock',
        offers: [{ priceMinorCents: 100, stock: 3 }],
      });
      await seedProduct({
        name: 'OutOfStock',
        offers: [{ priceMinorCents: 100, stock: 0 }],
      });

      const res = await http().get('/api/products?inStock=true').expect(200);
      expect(bodyOf<ProductListResponse>(res).items.map((p) => p.name)).toEqual(
        ['InStock'],
      );

      const res2 = await http().get('/api/products?inStock=false').expect(200);
      expect(
        bodyOf<ProductListResponse>(res2).items.map((p) => p.name),
      ).toEqual(['OutOfStock']);
    });

    it('price filters are inclusive at both bounds', async () => {
      await seedProduct({
        name: 'Cheap',
        offers: [{ priceMinorCents: 100, stock: 1 }],
      });
      await seedProduct({
        name: 'Mid',
        offers: [{ priceMinorCents: 200, stock: 1 }],
      });
      await seedProduct({
        name: 'Pricey',
        offers: [{ priceMinorCents: 300, stock: 1 }],
      });

      const res = await http()
        .get('/api/products?minPrice=100&maxPrice=200&sort=price_asc')
        .expect(200);
      expect(bodyOf<ProductListResponse>(res).items.map((p) => p.name)).toEqual(
        ['Cheap', 'Mid'],
      );

      const only = await http()
        .get('/api/products?minPrice=200&maxPrice=200')
        .expect(200);
      expect(
        bodyOf<ProductListResponse>(only).items.map((p) => p.name),
      ).toEqual(['Mid']);
    });

    it('sort=price_asc / price_desc order by denormalized minPriceMinorCents', async () => {
      await seedProduct({
        name: 'B',
        offers: [{ priceMinorCents: 200, stock: 1 }],
      });
      await seedProduct({
        name: 'A',
        offers: [{ priceMinorCents: 100, stock: 1 }],
      });
      await seedProduct({
        name: 'C',
        offers: [{ priceMinorCents: 300, stock: 1 }],
      });

      const asc = await http().get('/api/products?sort=price_asc').expect(200);
      expect(
        bodyOf<ProductListResponse>(asc).items.map((p) => p.minPriceMinorCents),
      ).toEqual([100, 200, 300]);

      const desc = await http()
        .get('/api/products?sort=price_desc')
        .expect(200);
      expect(
        bodyOf<ProductListResponse>(desc).items.map(
          (p) => p.minPriceMinorCents,
        ),
      ).toEqual([300, 200, 100]);
    });

    it('never exposes rawPayload in the list response', async () => {
      await seedProduct({
        name: 'X',
        offers: [{ priceMinorCents: 100, stock: 1 }],
      });
      const res = await http().get('/api/products').expect(200);
      expect(JSON.stringify(res.body)).not.toContain('rawPayload');
      expect(JSON.stringify(res.body)).not.toContain('DO_NOT_LEAK');
    });

    it('returns only the documented item fields', async () => {
      await seedProduct({
        name: 'X',
        gtin: '111',
        categoryPath: 'c',
        offers: [{ priceMinorCents: 100, stock: 1 }],
      });
      const res = await http().get('/api/products').expect(200);
      const body = bodyOf<ProductListResponse>(res);
      expect(Object.keys(body.items[0]).sort()).toEqual(
        [
          'currency',
          'gtin',
          'hasStock',
          'id',
          'images',
          'minPriceMinorCents',
          'name',
          'offerCount',
          'categoryPath',
        ].sort(),
      );
    });
  });

  describe('GET /products/:id', () => {
    it('returns product with active offers sorted by ascending price', async () => {
      const p = await seedProduct({
        name: 'Comparable',
        offers: [
          { priceMinorCents: 300, stock: 2 },
          { priceMinorCents: 100, stock: 1 },
          { priceMinorCents: 200, stock: 0 },
        ],
      });

      const res = await http().get(`/api/products/${p.id}`).expect(200);
      const body = bodyOf<ProductDetailResponse>(res);
      expect(body.offers.map((o) => o.priceMinorCents)).toEqual([
        100, 200, 300,
      ]);
      expect(body.offers[0]).toMatchObject({
        sellerId,
        sellerName,
        priceMinorCents: 100,
        currency: 'PLN',
        stock: 1,
        isActive: true,
      });
      expect(body.offers[0].lastSeenAt).toBeDefined();
    });

    it('excludes inactive offers from the detail', async () => {
      const p = await seedProduct({
        name: 'Mixed',
        offers: [
          { priceMinorCents: 100, stock: 1, isActive: false },
          { priceMinorCents: 200, stock: 1, isActive: true },
        ],
      });
      const res = await http().get(`/api/products/${p.id}`).expect(200);
      const body = bodyOf<ProductDetailResponse>(res);
      expect(body.offers).toHaveLength(1);
      expect(body.offers[0].priceMinorCents).toBe(200);
    });

    it('404 for a product whose only offer is inactive', async () => {
      const p = await seedProduct({
        name: 'AllInactive',
        offers: [{ priceMinorCents: 100, stock: 5, isActive: false }],
      });
      const res = await http().get(`/api/products/${p.id}`).expect(404);
      expect(res.body).toMatchObject({
        statusCode: 404,
        path: `/api/products/${p.id}`,
      });
    });

    it('404 for unknown id, with standard error envelope', async () => {
      const res = await http()
        .get('/api/products/00000000-0000-4000-8000-000000000000')
        .expect(404);
      const envelope: Record<string, unknown> = {
        statusCode: 404,
        error: expect.any(String) as unknown,
        message: expect.anything() as unknown,
        path: expect.any(String) as unknown,
        timestamp: expect.any(String) as unknown,
      };
      expect(res.body).toMatchObject(envelope);
    });

    it('404 (not 500) for a malformed id', async () => {
      await http().get('/api/products/not-a-uuid').expect(404);
    });

    it('never exposes rawPayload in the detail response', async () => {
      const p = await seedProduct({
        name: 'X',
        offers: [{ priceMinorCents: 100, stock: 1 }],
      });
      const res = await http().get(`/api/products/${p.id}`).expect(200);
      expect(JSON.stringify(res.body)).not.toContain('rawPayload');
      expect(JSON.stringify(res.body)).not.toContain('DO_NOT_LEAK');
    });
  });

  describe('no N+1 on GET /products', () => {
    it('emits exactly 2 data statements (findMany + count) regardless of product/offer count', async () => {
      // 8 products x 3 offers. A per-product offer fetch would be 8+ queries.
      for (let i = 0; i < 8; i++) {
        await seedProduct({
          name: `P${i}`,
          categoryPath: 'electronics',
          offers: [
            { priceMinorCents: 100 + i, stock: 1 },
            { priceMinorCents: 200 + i, stock: 1 },
            { priceMinorCents: 300 + i, stock: 1 },
          ],
        });
      }

      const sql: string[] = [];
      const logged = new PrismaClient({
        log: [{ emit: 'event', level: 'query' }],
      });
      logged.$on('query', (e) => sql.push(e.query));

      const service = new CatalogService(logged as unknown as PrismaService);
      sql.length = 0;
      const query: ListProductsQuery = {
        page: 1,
        limit: 20,
        sort: 'price_asc',
        category: 'electronics',
        inStock: true,
      };
      const res = await service.listProducts(query);

      const dataStmts = sql.filter(
        (q) => !/^\s*(BEGIN|COMMIT|ROLLBACK|DEALLOCATE)/i.test(q),
      );
      console.log(
        'products returned:',
        res.items.length,
        '| total:',
        res.total,
      );
      dataStmts.forEach((q, i) => console.log(`SQL[${i + 1}] ${q}`));
      console.log('data statement count:', dataStmts.length);

      expect(res.items).toHaveLength(8);
      expect(res.total).toBe(8);
      expect(dataStmts).toHaveLength(2);

      await logged.$disconnect();
    });
  });

  describe('GET /categories', () => {
    it('returns distinct category paths with counts, excluding null & all-inactive products', async () => {
      await seedProduct({
        name: 'P1',
        categoryPath: 'electronics',
        offers: [{ priceMinorCents: 100, stock: 1 }],
      });
      await seedProduct({
        name: 'P2',
        categoryPath: 'electronics',
        offers: [{ priceMinorCents: 100, stock: 1 }],
      });
      await seedProduct({
        name: 'P3',
        categoryPath: 'apparel',
        offers: [{ priceMinorCents: 100, stock: 1 }],
      });
      await seedProduct({
        name: 'P4',
        categoryPath: null,
        offers: [{ priceMinorCents: 100, stock: 1 }],
      });
      await seedProduct({
        name: 'P5',
        categoryPath: 'hidden',
        offers: [{ priceMinorCents: 100, stock: 1, isActive: false }],
      });

      const res = await http().get('/api/categories').expect(200);
      expect(bodyOf<CategoryCount[]>(res)).toEqual([
        { categoryPath: 'apparel', count: 1 },
        { categoryPath: 'electronics', count: 2 },
      ]);
    });
  });
});
