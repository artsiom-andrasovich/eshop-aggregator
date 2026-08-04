import type { Server } from 'node:http';
import { INestApplication } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import request from 'supertest';
import { SellerProductPageSchema, SellerProductSchema } from '@eshop/shared';
import { SELLER_CONFIG } from './config';
import type { SellerConfig } from './config';
import { CatalogService } from './catalog.service';
import { FailModeService } from './fail-mode';
import { ProductsController } from './products.controller';

const cfg = (over: Partial<SellerConfig> = {}): SellerConfig => ({
  sellerId: 'mock-a',
  sliceStart: 0,
  sliceSize: 100,
  port: 4001,
  failMode: 'none',
  flakyFailures: 2,
  ...over,
});

// 100 shared (pool slice) + 20 private products.
const CATALOG_SIZE = 120;

interface PageBody {
  items: Array<Record<string, unknown>>;
  total: number;
}

// supertest parses `application/json` eagerly and would surface the deliberate
// syntax error as a request failure; grab the raw text instead.
const raw = (req: request.Test): request.Test =>
  req.buffer(true).parse((res, callback) => {
    let data = '';
    res.on('data', (chunk: Buffer | string) => (data += String(chunk)));
    res.on('end', () => callback(null, data));
  });

const bootstrap = async (
  config: SellerConfig,
): Promise<{ app: INestApplication; failMode: FailModeService }> => {
  const moduleRef: TestingModule = await Test.createTestingModule({
    controllers: [ProductsController],
    providers: [
      { provide: SELLER_CONFIG, useValue: config },
      CatalogService,
      FailModeService,
    ],
  }).compile();
  const app = moduleRef.createNestApplication();
  await app.init();
  return { app, failMode: moduleRef.get(FailModeService) };
};

describe('ProductsController (HTTP)', () => {
  let app: INestApplication;
  let failMode: FailModeService;

  const http = () => request(app.getHttpServer() as Server);

  beforeAll(async () => {
    ({ app, failMode } = await bootstrap(cfg()));
  });

  afterAll(async () => {
    await app.close();
  });

  afterEach(() => {
    // FAIL_MODE is global + persistent; setMode also clears the flaky counter.
    failMode.setMode('none');
  });

  describe('pagination boundaries', () => {
    it('defaults to page=1 limit=50 and reports the FULL catalog as total', async () => {
      const res = await http().get('/products').expect(200);
      const body = res.body as PageBody;
      expect(body.items).toHaveLength(50);
      expect(body.total).toBe(CATALOG_SIZE);
      expect(SellerProductPageSchema.safeParse(body).success).toBe(true);
    });

    it('slices consecutive, non-overlapping windows across pages', async () => {
      const ids: string[] = [];
      for (const page of [1, 2, 3]) {
        const res = await http()
          .get(`/products?page=${page}&limit=50`)
          .expect(200);
        const body = res.body as PageBody;
        ids.push(...body.items.map((i) => i.externalId as string));
      }
      // 50 + 50 + 20, every id distinct: no item dropped, none served twice.
      expect(ids).toHaveLength(CATALOG_SIZE);
      expect(new Set(ids).size).toBe(CATALOG_SIZE);
    });

    it('the last partial page and the first empty page are 200, not errors', async () => {
      const last = await http().get('/products?page=2&limit=100').expect(200);
      expect((last.body as PageBody).items).toHaveLength(20);

      const past = await http().get('/products?page=3&limit=100').expect(200);
      expect((past.body as PageBody).items).toEqual([]);
      expect((past.body as PageBody).total).toBe(CATALOG_SIZE);
    });

    it('serves limit=100 exactly, the largest accepted page', async () => {
      const res = await http().get('/products?limit=100').expect(200);
      expect((res.body as PageBody).items).toHaveLength(100);
    });

    // Regression: limit used to be silently clamped with Math.min(limit, 100),
    // so ?limit=1000 answered 200 with 100 items. A client paginating with
    // `items.length < limit -> stop` (exactly what the sync engine does) would
    // then treat the truncated page as the end of the catalog and import a
    // partial catalog under a SUCCESS run. Over-large limits must 400.
    it.each(['limit=101', 'limit=150', 'limit=1000'])(
      '400 on ?%s — an over-large limit is rejected, never clamped',
      async (qs) => {
        await http().get(`/products?${qs}`).expect(400);
      },
    );

    it.each([
      'page=0',
      'page=-1',
      'page=abc',
      'page=',
      'limit=0',
      'limit=-5',
      'limit=1.5',
      'limit=',
    ])('400 on ?%s instead of coercing or crashing', async (qs) => {
      await http().get(`/products?${qs}`).expect(400);
    });
  });

  describe('fault modes on GET /products', () => {
    it('400 on an unknown ?fail value', async () => {
      await http().get('/products?fail=bogus').expect(400);
    });

    // Regression: `?fail=` (a URL builder appending an unset param) used to be
    // treated as an unknown mode and 400'd, which looks like a fault-injection
    // failure rather than "no override supplied".
    it('an EMPTY ?fail= counts as absent and falls back to the runtime mode', async () => {
      await http().get('/products?fail=').expect(200);

      failMode.setMode('503');
      await http().get('/products?fail=').expect(503);
      failMode.setMode('none');
    });

    it.each([
      ['500', 500],
      ['503', 503],
    ] as const)('?fail=%s returns HTTP %i', async (mode, status) => {
      await http().get(`/products?fail=${mode}`).expect(status);
    });

    it('?fail=malformed returns 200 with a PAGE-shaped body that is NOT valid JSON', async () => {
      const res = await raw(http().get('/products?fail=malformed')).expect(200);
      expect(res.headers['content-type']).toContain('application/json');
      const text = res.body as string;
      expect(() => JSON.parse(text) as unknown).toThrow();
      // Shaped like the envelope this endpoint would otherwise return.
      expect(text).toContain('"items"');
    });

    it('?fail=invalid-schema returns 200 with a contract-violating envelope', async () => {
      const res = await http().get('/products?fail=invalid-schema').expect(200);
      expect(SellerProductPageSchema.safeParse(res.body).success).toBe(false);
    });

    it('?fail=partial corrupts exactly ONE item per page and leaves the rest valid', async () => {
      for (const [page, size] of [
        [1, 50],
        [3, 20],
      ] as const) {
        const res = await http()
          .get(`/products?page=${page}&limit=50&fail=partial`)
          .expect(200);
        const body = res.body as PageBody;
        expect(body.items).toHaveLength(size);
        expect(body.total).toBe(CATALOG_SIZE);
        const invalid = body.items.filter(
          (item) => !SellerProductSchema.safeParse(item).success,
        );
        expect(invalid).toHaveLength(1);
      }
    });

    it('?fail=flaky fails FLAKY_FAILURES times, then succeeds, then repeats', async () => {
      await http().get('/products?fail=flaky').expect(503);
      await http().get('/products?fail=flaky').expect(503);
      await http().get('/products?fail=flaky').expect(200);
      await http().get('/products?fail=flaky').expect(503);
    });

    // Regression: the flaky counter used to be shared across endpoints, so
    // interleaved traffic to /products and /products/:externalId spent the
    // same N-failure budget. One failing request per endpoint must NOT
    // exhaust a shared window -- both endpoints independently need
    // FLAKY_FAILURES failures before they succeed.
    it('/products and /products/:externalId track independent flaky windows', async () => {
      // One failure on the list endpoint...
      await http().get('/products?fail=flaky').expect(503);
      // ...must not count toward the detail endpoint's own window: the
      // detail endpoint still needs its own two failures.
      await http().get('/products/mock-a-P0000?fail=flaky').expect(503);
      await http().get('/products/mock-a-P0000?fail=flaky').expect(503);
      await http().get('/products/mock-a-P0000?fail=flaky').expect(200);
      // And the list endpoint's window still only had ONE failure recorded
      // against it, so it needs exactly one more before it succeeds.
      await http().get('/products?fail=flaky').expect(503);
      await http().get('/products?fail=flaky').expect(200);
    });

    it('the runtime fail-mode applies with no ?fail override', async () => {
      failMode.setMode('500');
      await http().get('/products').expect(500);
      failMode.setMode('none');
      await http().get('/products').expect(200);
    });
  });

  describe('GET /products/:externalId', () => {
    it('serves a known product and 404s an unknown one', async () => {
      const res = await http().get('/products/mock-a-P0000').expect(200);
      expect(SellerProductSchema.safeParse(res.body).success).toBe(true);
      await http().get('/products/does-not-exist').expect(404);
    });

    it('400 on an unknown ?fail value', async () => {
      await http().get('/products/mock-a-P0000?fail=bogus').expect(400);
    });

    it('an EMPTY ?fail= counts as absent and falls back to the runtime mode', async () => {
      await http().get('/products/mock-a-P0000?fail=').expect(200);

      failMode.setMode('503');
      await http().get('/products/mock-a-P0000?fail=').expect(503);
      failMode.setMode('none');
    });

    it.each([
      ['500', 500],
      ['503', 503],
    ] as const)('?fail=%s returns HTTP %i', async (mode, status) => {
      await http().get(`/products/mock-a-P0000?fail=${mode}`).expect(status);
    });

    // Regression: this endpoint used to serve the broken PAGE envelope, handing
    // the client a body of the wrong SHAPE on top of the syntax error. It must
    // stay invalid JSON (that is the mode) but be item-shaped, like the
    // SellerProduct this route otherwise returns.
    it('?fail=malformed returns 200 with an ITEM-shaped body that is NOT valid JSON', async () => {
      const res = await raw(
        http().get('/products/mock-a-P0000?fail=malformed'),
      ).expect(200);
      expect(res.headers['content-type']).toContain('application/json');
      const text = res.body as string;
      expect(() => JSON.parse(text) as unknown).toThrow();
      expect(text).not.toContain('"items"');
      expect(text).toContain('"externalId"');
    });

    // Regression: `partial` used to be unhandled here, so the endpoint answered
    // with a perfectly valid product — a fault mode you could set but never
    // observe. A detail response holds exactly one item, so "one corrupted
    // item" must corrupt it.
    it.each(['invalid-schema', 'partial'] as const)(
      '?fail=%s returns a contract-violating product',
      async (mode) => {
        const res = await http()
          .get(`/products/mock-a-P0000?fail=${mode}`)
          .expect(200);
        expect(SellerProductSchema.safeParse(res.body).success).toBe(false);
      },
    );
  });
});

describe('ProductsController with a clamped slice', () => {
  let app: INestApplication;

  beforeAll(async () => {
    // 140 + 100 overruns the 150-product pool: only 10 shared products exist.
    ({ app } = await bootstrap(cfg({ sliceStart: 140, sliceSize: 100 })));
  });

  afterAll(async () => {
    await app.close();
  });

  it('serves only the products that exist inside the pool, plus the private ones', async () => {
    const res = await request(app.getHttpServer() as Server)
      .get('/products?limit=100')
      .expect(200);
    const body = res.body as PageBody;
    expect(body.total).toBe(10 + 20);
    expect(body.items).toHaveLength(30);
    expect(body.items.filter((i) => i.gtin !== null)).toHaveLength(10);
  });
});
