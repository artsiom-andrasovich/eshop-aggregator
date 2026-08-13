import { ConflictException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Seller } from '@prisma/client';
import { PrismaService } from '@app/prisma/prisma.service';
import { CircuitBreakerService } from './circuit-breaker.service';
import { SellerApiClient, type RawSellerPage } from './seller-api.client';
import {
  DEACTIVATION_GUARD_MIN_ACTIVE_OFFERS,
  RUN_BUDGET_MS,
  STALE_RUN_MS,
} from './sync.constants';
import { SyncService } from './sync.service';

const SELLER_ID = 'seller-1';

interface OfferRow {
  id: string;
  sellerId: string;
  productId: string;
  externalId: string;
  priceMinorCents: number;
  currency: string;
  stock: number;
  isActive: boolean;
}

interface ProductRow {
  id: string;
  gtin: string | null;
  name: string;
  description: string | null;
  categoryPath: string | null;
  images: string[];
  offerCount: number;
  deleted?: boolean;
}

interface RunRow {
  id: string;
  sellerId: string;
  status: string;
  startedAt: Date;
  finishedAt: Date | null;
  pagesFetched: number;
  processed: number;
  created: number;
  updated: number;
  deactivated: number;
  quarantined: number;
  error: string | null;
}

/**
 * In-memory stand-in for the slice of PrismaService the sync engine touches.
 * The same object is handed back as the transaction client, so `$transaction`
 * is a pass-through: these tests are about control flow, not about rollback.
 */
class FakePrisma {
  readonly offers = new Map<string, OfferRow>(); // key: sellerId|externalId
  readonly products = new Map<string, ProductRow>();
  readonly runs = new Map<string, RunRow>();
  readonly quarantine: Array<{ externalId: string | null }> = [];
  /** Set to make the next offer lookup explode, simulating a database error. */
  failNextOfferLookup = false;
  private seq = 0;

  private id(prefix: string): string {
    this.seq += 1;
    return `${prefix}-${this.seq}`;
  }

  /** Every `offer.updateMany` id list, in order — used to assert chunking. */
  readonly deactivationBatches: string[][] = [];

  seedProduct(over: Partial<ProductRow> = {}): ProductRow {
    const row: ProductRow = {
      id: this.id('product'),
      gtin: null,
      name: 'seeded',
      description: null,
      categoryPath: null,
      images: [],
      offerCount: 0,
      ...over,
    };
    this.products.set(row.id, row);
    return row;
  }

  seedOffer(externalId: string): OfferRow {
    const product = this.seedProduct();
    const row: OfferRow = {
      id: this.id('offer'),
      sellerId: SELLER_ID,
      productId: product.id,
      externalId,
      priceMinorCents: 1000,
      currency: 'PLN',
      stock: 1,
      isActive: true,
    };
    this.offers.set(`${SELLER_ID}|${externalId}`, row);
    return row;
  }

  activeOfferCount(): number {
    return [...this.offers.values()].filter((o) => o.isActive).length;
  }

  lastRun(): RunRow {
    const rows = [...this.runs.values()];
    const last = rows[rows.length - 1];
    if (!last) throw new Error('no sync run was created');
    return last;
  }

  $transaction<T>(fn: (tx: FakePrisma) => Promise<T>): Promise<T> {
    return fn(this);
  }

  $executeRaw(): Promise<number> {
    return Promise.resolve(0);
  }

  readonly seller = {
    findUnique: (): Promise<Seller & { health: unknown }> =>
      Promise.resolve({
        id: SELLER_ID,
        name: 'mock',
        baseUrl: 'http://localhost:4001',
        apiKey: null,
        enabled: true,
        createdAt: new Date(),
        updatedAt: new Date(),
        health: { sellerId: SELLER_ID, circuitState: 'CLOSED' },
      } as unknown as Seller & { health: unknown }),
  };

  readonly syncRun = {
    findFirst: (args: {
      where: { sellerId: string; status: string };
    }): Promise<RunRow | null> =>
      Promise.resolve(
        [...this.runs.values()].find(
          (r) =>
            r.sellerId === args.where.sellerId &&
            r.status === args.where.status,
        ) ?? null,
      ),
    create: (args: { data: Partial<RunRow> }): Promise<RunRow> => {
      const row: RunRow = {
        id: this.id('run'),
        sellerId: SELLER_ID,
        status: 'IN_PROGRESS',
        startedAt: new Date(),
        finishedAt: null,
        pagesFetched: 0,
        processed: 0,
        created: 0,
        updated: 0,
        deactivated: 0,
        quarantined: 0,
        error: null,
        ...args.data,
      };
      this.runs.set(row.id, row);
      return Promise.resolve(row);
    },
    update: (args: {
      where: { id: string };
      data: Partial<RunRow>;
    }): Promise<RunRow> => {
      const row = this.runs.get(args.where.id);
      if (!row) return Promise.reject(new Error('run not found'));
      Object.assign(row, args.data);
      return Promise.resolve(row);
    },
  };

  readonly offer = {
    findUnique: (args: {
      where: { sellerId_externalId: { sellerId: string; externalId: string } };
    }): Promise<OfferRow | null> => {
      if (this.failNextOfferLookup) {
        this.failNextOfferLookup = false;
        return Promise.reject(
          new Error('Transaction already closed: 5000ms timeout exceeded'),
        );
      }
      const { sellerId, externalId } = args.where.sellerId_externalId;
      return Promise.resolve(
        this.offers.get(`${sellerId}|${externalId}`) ?? null,
      );
    },
    create: (args: {
      data: {
        sellerId: string;
        productId: string;
        externalId: string;
        priceMinorCents: number;
        currency: string;
        stock: number;
      };
    }): Promise<OfferRow> => {
      const row: OfferRow = {
        id: this.id('offer'),
        sellerId: args.data.sellerId,
        productId: args.data.productId,
        externalId: args.data.externalId,
        priceMinorCents: args.data.priceMinorCents,
        currency: args.data.currency,
        stock: args.data.stock,
        isActive: true,
      };
      this.offers.set(`${row.sellerId}|${row.externalId}`, row);
      return Promise.resolve(row);
    },
    update: (args: {
      where: { id: string };
      data: Record<string, unknown>;
    }): Promise<OfferRow> => {
      const row = [...this.offers.values()].find((o) => o.id === args.where.id);
      if (!row) return Promise.reject(new Error('offer not found'));
      Object.assign(row, args.data);
      return Promise.resolve(row);
    },
    findMany: (args: {
      where: {
        sellerId?: string;
        productId?: string;
        isActive?: boolean;
        externalId?: { notIn: string[] };
      };
    }): Promise<OfferRow[]> => {
      const { sellerId, productId, isActive, externalId } = args.where;
      const notIn = externalId ? new Set(externalId.notIn) : null;
      return Promise.resolve(
        [...this.offers.values()].filter(
          (o) =>
            (sellerId === undefined || o.sellerId === sellerId) &&
            (productId === undefined || o.productId === productId) &&
            (isActive === undefined || o.isActive === isActive) &&
            (notIn === null || !notIn.has(o.externalId)),
        ),
      );
    },
    updateMany: (args: {
      where: { id: { in: string[] } };
      data: Record<string, unknown>;
    }): Promise<{ count: number }> => {
      this.deactivationBatches.push([...args.where.id.in]);
      const ids = new Set(args.where.id.in);
      let count = 0;
      for (const row of this.offers.values()) {
        if (ids.has(row.id)) {
          Object.assign(row, args.data);
          count++;
        }
      }
      return Promise.resolve({ count });
    },
    count: (args: { where: { productId: string } }): Promise<number> =>
      Promise.resolve(
        [...this.offers.values()].filter(
          (o) => o.productId === args.where.productId,
        ).length,
      ),
  };

  readonly product = {
    upsert: (args: {
      where: { gtin: string };
      create: {
        name: string;
        description: string | null;
        categoryPath: string | null;
        images: string[];
      };
    }): Promise<ProductRow> => {
      const found = [...this.products.values()].find(
        (p) => p.gtin === args.where.gtin,
      );
      if (found) return Promise.resolve(found);
      return Promise.resolve(
        this.seedProduct({ gtin: args.where.gtin, ...args.create }),
      );
    },
    create: (): Promise<{ id: string }> =>
      Promise.resolve({ id: this.seedProduct().id }),
    findUnique: (args: { where: { id: string } }): Promise<ProductRow | null> =>
      Promise.resolve(this.products.get(args.where.id) ?? null),
    update: (args: {
      where: { id: string };
      data: Partial<ProductRow>;
    }): Promise<ProductRow> => {
      const row = this.products.get(args.where.id);
      if (!row) return Promise.reject(new Error('product not found'));
      Object.assign(row, args.data);
      return Promise.resolve(row);
    },
    delete: (args: { where: { id: string } }): Promise<ProductRow> => {
      const row = this.products.get(args.where.id);
      if (!row) return Promise.reject(new Error('product not found'));
      // Mirrors ON DELETE RESTRICT on Offer.productId.
      const referencing = [...this.offers.values()].filter(
        (o) => o.productId === args.where.id,
      );
      if (referencing.length > 0) {
        return Promise.reject(
          new Error('Foreign key constraint violated on offers.productId'),
        );
      }
      this.products.delete(args.where.id);
      row.deleted = true;
      return Promise.resolve(row);
    },
  };

  readonly quarantinedItem = {
    create: (args: {
      data: { externalId: string | null };
    }): Promise<{ id: string }> => {
      this.quarantine.push({ externalId: args.data.externalId });
      return Promise.resolve({ id: this.id('quarantine') });
    },
  };
}

/** A schema-valid seller item. */
const validItem = (externalId: string): Record<string, unknown> => ({
  externalId,
  name: `Product ${externalId}`,
  price: { priceMinorCents: 1999, currency: 'PLN' },
  stock: 3,
  images: [],
});

/** Same identity, payload the contract rejects (negative stock, string price). */
const malformedItem = (externalId: string): Record<string, unknown> => ({
  externalId,
  name: `Product ${externalId}`,
  price: { priceMinorCents: '19.99', currency: 'PLN' },
  stock: -5,
  images: [],
});

/** Payload the contract rejects AND that carries no externalId at all. */
const unidentifiableItem = (): Record<string, unknown> => ({
  name: 'Contract-Violating Product',
  price: { priceMinorCents: '19.99', currency: 'PLN' },
  stock: -5,
  images: [],
});

interface BuildOptions {
  /** SYNC_MAX_DEACTIVATION_RATIO for this service instance. */
  ratio?: number;
  /** Lowered so chunking can be exercised without seeding 5000 rows. */
  chunkSize?: number;
}

describe('SyncService', () => {
  afterEach(() => {
    jest.restoreAllMocks(); // the run-budget test fakes Date.now
  });

  const build = (
    pages: (page: number) => RawSellerPage,
    options: BuildOptions = {},
  ) => {
    const prisma = new FakePrisma();
    const fetchPage = jest
      .fn<Promise<RawSellerPage>, [Seller, number, number]>()
      .mockImplementation((_seller, page) => Promise.resolve(pages(page)));
    const client = { fetchPage } as unknown as SellerApiClient;
    const breaker = {
      decide: jest.fn().mockResolvedValue('attempt-closed'),
      recordSuccess: jest.fn().mockResolvedValue(undefined),
      recordFailure: jest.fn().mockResolvedValue(undefined),
    };
    const config = {
      get: (key: string): unknown =>
        key === 'SYNC_MAX_DEACTIVATION_RATIO'
          ? (options.ratio ?? 1)
          : undefined,
    };
    const service = new SyncService(
      prisma as unknown as PrismaService,
      client,
      breaker as unknown as CircuitBreakerService,
      config as unknown as ConfigService,
    );
    if (options.chunkSize !== undefined) {
      (
        service as unknown as { deactivationChunkSize: number }
      ).deactivationChunkSize = options.chunkSize;
    }
    return { service, prisma, fetchPage, breaker };
  };

  describe('enumeration completeness gates deactivation', () => {
    it('keeps paging when the seller caps its page size below the requested limit', async () => {
      // The seller honours limit=20 even though the engine asks for 50, and
      // says so via the envelope `total`. Stopping at the first short page
      // would enumerate 20 of 60 offers and deactivate the other 40.
      const ids = Array.from({ length: 60 }, (_, i) => `e${i + 1}`);
      const { service, prisma } = build((page) => ({
        items: ids.slice((page - 1) * 20, page * 20).map(validItem),
        total: 60,
      }));
      for (const id of ids) prisma.seedOffer(id);

      const run = await service.syncSeller(SELLER_ID);

      expect(run.pagesFetched).toBe(3);
      expect(run.deactivated).toBe(0);
      expect(run.status).toBe('SUCCESS');
      expect(prisma.activeOfferCount()).toBe(60);
    });

    it('still stops at a genuinely last short page', async () => {
      const { service } = build((page) => ({
        items: page === 1 ? [validItem('a'), validItem('b')] : [],
        total: 2,
      }));

      const run = await service.syncSeller(SELLER_ID);

      expect(run.pagesFetched).toBe(1);
      expect(run.status).toBe('SUCCESS');
      expect(run.created).toBe(2);
    });

    it('does not deactivate anything when the MAX_PAGES runaway guard fires', async () => {
      // A seller whose `total` never runs out: enumeration is truncated by the
      // guard, so the catalog beyond page 200 was never observed and MUST NOT
      // be treated as vanished.
      const { service, prisma } = build((page) => ({
        items: Array.from({ length: 50 }, (_, i) => validItem(`p${page}-${i}`)),
        total: 1_000_000,
      }));
      const legacy = prisma.seedOffer('legacy-1');

      const run = await service.syncSeller(SELLER_ID);

      expect(run.pagesFetched).toBe(200);
      expect(run.deactivated).toBe(0);
      expect(run.status).toBe('PARTIAL');
      expect(run.error).toContain('MAX_PAGES');
      expect(legacy.isActive).toBe(true);
    });
  });

  describe('quarantine is not a deactivation vector', () => {
    it('keeps offers whose payload was quarantined active', async () => {
      // The seller ships a broken serializer: every item fails validation but
      // every item is still on offer. Without counting them as seen, the whole
      // catalog would be deactivated on a run that never saw a page failure.
      const ids = ['e1', 'e2', 'e3'];
      const { service, prisma } = build((page) => ({
        items: page === 1 ? ids.map(malformedItem) : [],
        total: 3,
      }));
      for (const id of ids) prisma.seedOffer(id);

      const run = await service.syncSeller(SELLER_ID);

      expect(run.quarantined).toBe(3);
      expect(run.deactivated).toBe(0);
      expect(run.status).toBe('PARTIAL');
      expect(prisma.activeOfferCount()).toBe(3);
      expect(prisma.quarantine.map((q) => q.externalId)).toEqual(ids);
    });

    it('does not deactivate anything when a quarantined item has no recoverable externalId', async () => {
      // The seller's payload for one item is broken badly enough that we
      // cannot even tell which offer it corresponds to. We must not treat
      // the whole page as cleanly enumerated and deactivate whatever offer
      // happened to sit at that position — that offer may still be on sale.
      const { service, prisma } = build((page) => ({
        items: page === 1 ? [validItem('e1'), unidentifiableItem()] : [],
        total: 2,
      }));
      prisma.seedOffer('e1');
      const other = prisma.seedOffer('e2');

      const run = await service.syncSeller(SELLER_ID);

      expect(run.quarantined).toBe(1);
      expect(run.deactivated).toBe(0);
      expect(run.status).toBe('PARTIAL');
      expect(other.isActive).toBe(true);
    });

    it('still deactivates an offer that really disappeared from the feed', async () => {
      const { service, prisma } = build((page) => ({
        items: page === 1 ? [validItem('e1')] : [],
        total: 1,
      }));
      prisma.seedOffer('e1');
      const gone = prisma.seedOffer('e2');

      const run = await service.syncSeller(SELLER_ID);

      expect(run.deactivated).toBe(1);
      expect(gone.isActive).toBe(false);
    });
  });

  describe('run finalization', () => {
    it('marks the run FAILED instead of leaving it IN_PROGRESS when a page transaction throws', async () => {
      const { service, prisma, breaker } = build(() => ({
        items: [validItem('e1')],
        total: 1,
      }));
      prisma.failNextOfferLookup = true;

      await expect(service.syncSeller(SELLER_ID)).rejects.toThrow(
        'Transaction already closed',
      );

      const run = prisma.lastRun();
      expect(run.status).toBe('FAILED');
      expect(run.finishedAt).not.toBeNull();
      expect(run.error).toContain('internal error');
      // An internal error says nothing about the seller.
      expect(breaker.recordFailure).not.toHaveBeenCalled();
    });

    it('does not wedge the seller after an internal error: the next sync runs', async () => {
      const { service, prisma } = build(() => ({
        items: [validItem('e1')],
        total: 1,
      }));
      prisma.failNextOfferLookup = true;
      await expect(service.syncSeller(SELLER_ID)).rejects.toThrow();

      const run = await service.syncSeller(SELLER_ID);
      expect(run.status).toBe('SUCCESS');
    });
  });

  describe('overlapping runs', () => {
    it('rejects a second run while a fresh one is IN_PROGRESS', async () => {
      const { service, prisma } = build(() => ({ items: [], total: 0 }));
      await prisma.syncRun.create({ data: { status: 'IN_PROGRESS' } });

      await expect(service.syncSeller(SELLER_ID)).rejects.toBeInstanceOf(
        ConflictException,
      );
    });

    it('reclaims a run abandoned by a dead process instead of blocking forever', async () => {
      const { service, prisma } = build(() => ({ items: [], total: 0 }));
      const abandoned = await prisma.syncRun.create({
        data: {
          status: 'IN_PROGRESS',
          startedAt: new Date(Date.now() - STALE_RUN_MS - 1000),
        },
      });

      const run = await service.syncSeller(SELLER_ID);

      expect(run.status).toBe('SUCCESS');
      expect(prisma.runs.get(abandoned.id)?.status).toBe('FAILED');
      expect(prisma.runs.get(abandoned.id)?.error).toContain('abandoned');
    });

    it('bounds the staleness threshold by the worst-case run duration', () => {
      // Must exceed any legitimate run (200 pages x 3 attempts x 5s) and stay
      // well inside a day so a crashed run self-heals without an operator.
      expect(STALE_RUN_MS).toBeGreaterThan(200 * 3 * 5000);
      expect(STALE_RUN_MS).toBeLessThan(24 * 60 * 60 * 1000);
    });
  });

  describe('mass-deactivation guard', () => {
    /** n active offers, of which the feed still returns the first `kept`. */
    const catalogWhereMostVanished = (n: number, kept: number) => {
      const ids = Array.from({ length: n }, (_, i) => `e${i + 1}`);
      return {
        ids,
        pages: (page: number): RawSellerPage => ({
          items: page === 1 ? ids.slice(0, kept).map(validItem) : [],
          total: kept,
        }),
      };
    };

    it('refuses to deactivate more than the configured share and reports PARTIAL', async () => {
      // 12 active offers, the feed suddenly returns 2. An empty replica during
      // a seller deploy looks exactly like this.
      const { ids, pages } = catalogWhereMostVanished(12, 2);
      const { service, prisma } = build(pages, { ratio: 0.5 });
      for (const id of ids) prisma.seedOffer(id);

      const run = await service.syncSeller(SELLER_ID);

      expect(run.deactivated).toBe(0);
      expect(run.status).toBe('PARTIAL');
      expect(run.error).toContain('mass-deactivation guard');
      expect(run.error).toContain('10 of 12');
      expect(prisma.activeOfferCount()).toBe(12);
    });

    it('allows a deactivation that stays under the ratio', async () => {
      // 12 active, 4 vanish -> 33%, below the 50% guard.
      const { ids, pages } = catalogWhereMostVanished(12, 8);
      const { service, prisma } = build(pages, { ratio: 0.5 });
      for (const id of ids) prisma.seedOffer(id);

      const run = await service.syncSeller(SELLER_ID);

      expect(run.deactivated).toBe(4);
      expect(run.status).toBe('SUCCESS');
      expect(prisma.activeOfferCount()).toBe(8);
    });

    it('does not apply the guard below the small-catalog floor', async () => {
      // Deactivating 3 of 4 offers on a tiny catalog is ordinary churn, not an
      // outage, and blocking it would be noise.
      const n = DEACTIVATION_GUARD_MIN_ACTIVE_OFFERS - 1;
      const { ids, pages } = catalogWhereMostVanished(n, 1);
      const { service, prisma } = build(pages, { ratio: 0.5 });
      for (const id of ids) prisma.seedOffer(id);

      const run = await service.syncSeller(SELLER_ID);

      expect(run.deactivated).toBe(n - 1);
      expect(run.status).toBe('SUCCESS');
    });

    it('lets an operator confirm an emptied catalog with force', async () => {
      const { ids, pages } = catalogWhereMostVanished(12, 2);
      const { service, prisma } = build(pages, { ratio: 0.5 });
      for (const id of ids) prisma.seedOffer(id);

      const run = await service.syncSeller(SELLER_ID, { force: true });

      expect(run.deactivated).toBe(10);
      expect(run.status).toBe('SUCCESS');
      expect(prisma.activeOfferCount()).toBe(2);
    });

    it('is disabled entirely at ratio 1', async () => {
      const { ids, pages } = catalogWhereMostVanished(12, 0);
      const { service, prisma } = build(pages, { ratio: 1 });
      for (const id of ids) prisma.seedOffer(id);

      const run = await service.syncSeller(SELLER_ID);

      expect(run.deactivated).toBe(12);
      expect(run.status).toBe('SUCCESS');
    });
  });

  describe('deactivation batching', () => {
    it('deactivates exactly the offers unseen across the WHOLE run, in chunks', async () => {
      // 10 active offers; the feed returns 4 of them spread over two pages, so
      // a per-chunk comparison would wrongly deactivate items seen on the
      // other page. Chunk size 3 forces multiple UPDATE statements.
      const ids = Array.from({ length: 10 }, (_, i) => `e${i + 1}`);
      const stillOffered = ['e1', 'e9', 'e2', 'e10'];
      const { service, prisma } = build(
        (page) => ({
          items:
            page === 1
              ? stillOffered.slice(0, 2).map(validItem)
              : page === 2
                ? stillOffered.slice(2).map(validItem)
                : [],
          total: 4,
        }),
        { ratio: 1, chunkSize: 3 },
      );
      for (const id of ids) prisma.seedOffer(id);

      const run = await service.syncSeller(SELLER_ID);

      expect(run.deactivated).toBe(6);
      // Every chunk respects the limit, and their union is exactly the stale
      // set -- never an offer that was seen on a different page.
      expect(prisma.deactivationBatches.length).toBe(2);
      for (const batch of prisma.deactivationBatches) {
        expect(batch.length).toBeLessThanOrEqual(3);
      }
      const updated = prisma.deactivationBatches.flat();
      expect(new Set(updated).size).toBe(6);

      const inactive = [...prisma.offers.values()]
        .filter((o) => !o.isActive)
        .map((o) => o.externalId)
        .sort();
      expect(inactive).toEqual(
        ids.filter((id) => !stillOffered.includes(id)).sort(),
      );
      for (const id of stillOffered) {
        expect(prisma.offers.get(`${SELLER_ID}|${id}`)?.isActive).toBe(true);
      }
    });

    it('sends no UPDATE at all when nothing went stale', async () => {
      const { service, prisma } = build((page) => ({
        items: page === 1 ? [validItem('e1')] : [],
        total: 1,
      }));
      prisma.seedOffer('e1');

      await service.syncSeller(SELLER_ID);

      expect(prisma.deactivationBatches).toHaveLength(0);
    });

    it('performs the read and every chunked write inside a single transaction with an explicit timeout', async () => {
      const ids = Array.from({ length: 10 }, (_, i) => `e${i + 1}`);
      const stillOffered = ['e1'];
      const { service, prisma } = build(
        (page) => ({
          items: page === 1 ? stillOffered.map(validItem) : [],
          total: 1,
        }),
        { ratio: 1, chunkSize: 3 },
      );
      for (const id of ids) prisma.seedOffer(id);

      // FakePrisma.$transaction passes itself through as `tx` (see its
      // definition above), so `tx.offer` and `prisma.offer` are always the
      // same object here -- the point of this test is to prove the SERVICE
      // code routes the read and every chunked write through one
      // `$transaction` call (spying on `prisma.$transaction` itself proves
      // that call happens and captures the timeout it was given), with
      // `findMany`/`updateMany` called the expected number of times inside
      // that one call.
      const transactionSpy = jest.spyOn(prisma, '$transaction');
      const findManySpy = jest.spyOn(prisma.offer, 'findMany');
      const updateManySpy = jest.spyOn(prisma.offer, 'updateMany');

      const run = await service.syncSeller(SELLER_ID);

      expect(run.deactivated).toBe(9);
      // findMany is also called once per touched product from the separate
      // recomputeProducts step (a different query shape, `where.productId`);
      // filter down to deactivateUnseen's own active-offers read
      // (`where.sellerId` + `where.isActive`) to isolate it.
      const deactivationReads = findManySpy.mock.calls.filter(
        (args) => args[0].where.sellerId,
      );
      expect(deactivationReads).toHaveLength(1);
      // chunkSize=3 over 9 stale offers -> 3 chunked UPDATE batches, all
      // issued from inside the same deactivateUnseen $transaction call.
      expect(updateManySpy).toHaveBeenCalledTimes(3);

      // deactivateUnseen's own $transaction call passed an explicit timeout
      // (sized well above the worst-case chunk count -- see the comment on
      // deactivateUnseen for the math).
      const calls = transactionSpy.mock.calls as unknown as Array<
        [unknown, unknown]
      >;
      const deactivationTransactionCall = calls[calls.length - 1];
      expect(deactivationTransactionCall[1]).toEqual({ timeout: 30_000 });
    });
  });

  describe('run budget', () => {
    it('stops enumerating when the wall-clock budget is exhausted and skips deactivation', async () => {
      let now = Date.now();
      jest.spyOn(Date, 'now').mockImplementation(() => now);
      // Every page costs a tenth of the budget, so the run runs out of time
      // long before MAX_PAGES.
      const { service, prisma } = build((page) => {
        now += RUN_BUDGET_MS / 10;
        return {
          items: Array.from({ length: 50 }, (_, i) =>
            validItem(`p${page}-${i}`),
          ),
          total: 1_000_000,
        };
      });
      const legacy = prisma.seedOffer('legacy-1');

      const run = await service.syncSeller(SELLER_ID);

      expect(run.pagesFetched).toBe(10);
      expect(run.status).toBe('PARTIAL');
      expect(run.error).toContain('run budget');
      expect(run.deactivated).toBe(0);
      expect(legacy.isActive).toBe(true);
    });

    it('cannot fire on a healthy run of a full catalog', () => {
      // A healthy page answers well inside the 5s timeout; the budget allows a
      // full timeout for every one of the 200 pages.
      expect(RUN_BUDGET_MS).toBe(200 * 5000);
      expect(RUN_BUDGET_MS).toBeLessThan(60 * 60 * 1000); // under the hourly cron
    });
  });

  describe('shared product metadata', () => {
    const gtinItem = (
      externalId: string,
      over: Record<string, unknown>,
    ): Record<string, unknown> => ({
      ...validItem(externalId),
      gtin: '4000000000075',
      ...over,
    });

    it('fills fields the first seller left empty without overwriting what is set', async () => {
      const { service, prisma } = build((page) => ({
        items:
          page === 1
            ? [
                // Seller A: name + description only.
                gtinItem('a-1', {
                  name: 'Coffee Grinder',
                  description: 'Burr grinder',
                }),
                // Seller B: no description, but supplies the gaps.
                gtinItem('b-1', {
                  name: 'GRINDER (B)',
                  description: 'Rewritten by B',
                  categoryPath: 'Kitchen > Coffee',
                  images: ['https://cdn.example.com/g.jpg'],
                }),
              ]
            : [],
        total: 2,
      }));

      await service.syncSeller(SELLER_ID);

      const product = [...prisma.products.values()].find(
        (p) => p.gtin === '4000000000075',
      );
      // Held: whoever got there first owns name and description, so a shared
      // product does not flap as sellers sync on their own schedules.
      expect(product?.name).toBe('Coffee Grinder');
      expect(product?.description).toBe('Burr grinder');
      // Filled: these were still empty, so the gap is closed.
      expect(product?.categoryPath).toBe('Kitchen > Coffee');
      expect(product?.images).toEqual(['https://cdn.example.com/g.jpg']);
    });

    it('leaves a field null when nobody supplies it', async () => {
      const { service, prisma } = build((page) => ({
        items: page === 1 ? [gtinItem('a-1', {})] : [],
        total: 1,
      }));

      await service.syncSeller(SELLER_ID);

      const product = [...prisma.products.values()].find(
        (p) => p.gtin === '4000000000075',
      );
      expect(product?.description).toBeNull();
      expect(product?.categoryPath).toBeNull();
    });
  });

  describe('orphaned private products', () => {
    it('deletes the private product left behind when an offer gains a GTIN', async () => {
      const { service, prisma } = build((page) => ({
        items:
          page === 1 ? [{ ...validItem('e1'), gtin: '4000000000075' }] : [],
        total: 1,
      }));
      // Previous run: the same offer had no GTIN, so it got a private product.
      const offer = prisma.seedOffer('e1');
      const privateProductId = offer.productId;

      await service.syncSeller(SELLER_ID);

      expect(prisma.products.has(privateProductId)).toBe(false);
      const shared = [...prisma.products.values()].find(
        (p) => p.gtin === '4000000000075',
      );
      expect(shared).toBeDefined();
      expect(prisma.offers.get(`${SELLER_ID}|e1`)?.productId).toBe(shared?.id);
    });

    it('never deletes a product that still has an inactive offer (FK is RESTRICT)', async () => {
      const { service, prisma } = build((page) => ({
        items: page === 1 ? [validItem('e1')] : [],
        total: 1,
      }));
      prisma.seedOffer('e1');
      // e2 vanishes: it is deactivated but its row (and its FK) survives.
      const gone = prisma.seedOffer('e2');

      await service.syncSeller(SELLER_ID);

      expect(gone.isActive).toBe(false);
      expect(prisma.products.has(gone.productId)).toBe(true);
      expect(prisma.products.get(gone.productId)?.offerCount).toBe(0);
    });

    it('never deletes a shared GTIN product that lost all its offers', async () => {
      const { service, prisma } = build((page) => ({
        items: page === 1 ? [validItem('e1')] : [],
        total: 1,
      }));
      prisma.seedOffer('e1');
      const gone = prisma.seedOffer('e2');
      // e2's product is a shared identity another seller may repopulate.
      const shared = prisma.products.get(gone.productId);
      if (shared) shared.gtin = '4000000000075';

      await service.syncSeller(SELLER_ID);

      expect(prisma.products.has(gone.productId)).toBe(true);
    });
  });
});
