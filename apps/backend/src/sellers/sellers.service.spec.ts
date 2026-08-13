import { ConflictException, NotFoundException } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { PrismaService } from '@app/prisma/prisma.service';
import { SellersService } from './sellers.service';
import { resetDb, seedOffer } from './test-utils';

describe('SellersService (DB-backed)', () => {
  let prisma: PrismaClient;
  let service: SellersService;

  beforeAll(async () => {
    prisma = new PrismaClient();
    await prisma.$connect();
    service = new SellersService(prisma as unknown as PrismaService);
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  beforeEach(async () => {
    await resetDb(prisma);
  });

  describe('create', () => {
    it('creates EXACTLY one Seller and one SellerHealth row (CLOSED)', async () => {
      await service.create({ name: 'Acme', baseUrl: 'http://x:4001' });

      const sellers = await prisma.seller.findMany();
      const health = await prisma.sellerHealth.findMany();
      expect(sellers).toHaveLength(1);
      expect(health).toHaveLength(1);
      expect(health[0].sellerId).toBe(sellers[0].id);
      expect(health[0].circuitState).toBe('CLOSED');
      expect(health[0].consecutiveFailures).toBe(0);
    });

    it('stores the normalized baseUrl (trailing slashes stripped happens in DTO)', async () => {
      // The DTO transform strips slashes; the service stores what it receives.
      const created = await service.create({
        name: 'Acme',
        baseUrl: 'http://x:4001',
      });
      expect(created.baseUrl).toBe('http://x:4001');
    });

    it('duplicate baseUrl -> 409 ConflictException (not a raw Prisma error)', async () => {
      await service.create({ name: 'A', baseUrl: 'http://x:4001' });
      await expect(
        service.create({ name: 'B', baseUrl: 'http://x:4001' }),
      ).rejects.toBeInstanceOf(ConflictException);
    });

    it('never returns apiKey in the create response', async () => {
      const created = await service.create({
        name: 'Acme',
        baseUrl: 'http://x:4001',
        apiKey: 'super-secret-key',
      });
      expect(JSON.stringify(created)).not.toContain('super-secret-key');
      expect('apiKey' in created).toBe(false);
      // ...but it WAS persisted (write-only, not dropped).
      const row = await prisma.seller.findUniqueOrThrow({
        where: { id: created.id },
      });
      expect(row.apiKey).toBe('super-secret-key');
    });
  });

  describe('findAll', () => {
    it('never leaks apiKey and returns offerCount + lastSyncRun summary', async () => {
      const a = await service.create({
        name: 'A',
        baseUrl: 'http://a:4001',
        apiKey: 'secret-a',
      });
      await service.create({
        name: 'B',
        baseUrl: 'http://b:4001',
        apiKey: 'secret-b',
      });
      await seedOffer(prisma, a.id, 'ext-1');
      await seedOffer(prisma, a.id, 'ext-2');
      await prisma.syncRun.create({
        data: { sellerId: a.id, status: 'SUCCESS', finishedAt: new Date() },
      });

      const list = await service.findAll();
      expect(JSON.stringify(list)).not.toContain('secret-a');
      expect(JSON.stringify(list)).not.toContain('secret-b');

      const itemA = list.find((s) => s.id === a.id)!;
      expect(itemA.offerCount).toBe(2);
      expect(itemA.circuitState).toBe('CLOSED');
      expect(itemA.lastSyncRun?.status).toBe('SUCCESS');
      const itemB = list.find((s) => s.name === 'B')!;
      expect(itemB.offerCount).toBe(0);
      expect(itemB.lastSyncRun).toBeNull();
    });

    it('computes offerCount with a SINGLE grouped query (no N+1 across sellers)', async () => {
      const logged = new PrismaClient({
        log: [{ emit: 'event', level: 'query' }],
      });
      const queries: string[] = [];
      // Prisma's `$on('query', ...)` is only available when the client is
      // constructed with an event-emitting log config (above). Type the
      // event-emitter surface explicitly so `.$on` isn't called on `any`.
      const emitter = logged as unknown as {
        $on(event: 'query', cb: (e: { query: string }) => void): void;
      };
      emitter.$on('query', (e) => {
        queries.push(e.query);
      });
      const loggedService = new SellersService(
        logged as unknown as PrismaService,
      );

      // Seed 5 sellers each with offers — an N+1 impl would scale with this.
      for (let i = 0; i < 5; i++) {
        const s = await loggedService.create({
          name: `S${i}`,
          baseUrl: `http://s${i}:4001`,
        });
        await seedOffer(prisma, s.id, `ext-${i}`);
      }

      queries.length = 0;
      await loggedService.findAll();
      await logged.$disconnect();

      const selects = queries.filter((q) => /^SELECT/i.test(q.trim()));
      const groupByOffers = selects.filter(
        (q) => /FROM "public"\."offers"/i.test(q) && /GROUP BY/i.test(q),
      );

      console.log(
        '\n===== findAll query log (5 sellers, 5 offers) =====\n' +
          queries.map((q, i) => `[${i + 1}] ${q}`).join('\n') +
          `\nTotal SELECTs: ${selects.length}; offer GROUP BY queries: ${groupByOffers.length}\n`,
      );

      // Exactly one grouped offer query regardless of seller count.
      expect(groupByOffers).toHaveLength(1);
      // Whole listing is a small CONSTANT number of queries, not O(sellers):
      // sellers + batched health(IN) + batched syncRuns(IN) + offer groupBy = 4.
      expect(selects.length).toBeLessThanOrEqual(4);
    });
  });

  describe('findOne', () => {
    it('returns detail with last 10 sync runs (no apiKey) and 404 for missing', async () => {
      const s = await service.create({
        name: 'A',
        baseUrl: 'http://a:4001',
        apiKey: 'secret-a',
      });
      for (let i = 0; i < 12; i++) {
        await prisma.syncRun.create({
          data: {
            sellerId: s.id,
            status: 'SUCCESS',
            startedAt: new Date(Date.now() + i * 1000),
          },
        });
      }
      const detail = await service.findOne(s.id);
      expect(detail.recentSyncRuns).toHaveLength(10);
      expect(detail.health?.circuitState).toBe('CLOSED');
      expect(JSON.stringify(detail)).not.toContain('secret-a');

      await expect(
        service.findOne('00000000-0000-0000-0000-000000000000'),
      ).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('update', () => {
    it('updates fields, clears apiKey, never leaks it, 404 for missing', async () => {
      const s = await service.create({
        name: 'A',
        baseUrl: 'http://a:4001',
        apiKey: 'secret-a',
      });
      const updated = await service.update(s.id, {
        name: 'A2',
        enabled: false,
        apiKey: 'rotated-secret',
      });
      expect(updated.name).toBe('A2');
      expect(updated.enabled).toBe(false);
      expect(JSON.stringify(updated)).not.toContain('rotated-secret');
      expect('apiKey' in updated).toBe(false);

      const cleared = await service.update(s.id, { apiKey: null });
      const row = await prisma.seller.findUniqueOrThrow({
        where: { id: s.id },
      });
      expect(row.apiKey).toBeNull();
      expect('apiKey' in cleared).toBe(false);

      await expect(
        service.update('00000000-0000-0000-0000-000000000000', { name: 'x' }),
      ).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('remove', () => {
    it('soft-deletes by default (enabled=false, row kept)', async () => {
      const s = await service.create({ name: 'A', baseUrl: 'http://a:4001' });
      await service.remove(s.id, false);
      const row = await prisma.seller.findUniqueOrThrow({
        where: { id: s.id },
      });
      expect(row.enabled).toBe(false);
    });

    it('force=true with offers -> 409, row NOT deleted', async () => {
      const s = await service.create({ name: 'A', baseUrl: 'http://a:4001' });
      await seedOffer(prisma, s.id, 'ext-1');
      await expect(service.remove(s.id, true)).rejects.toBeInstanceOf(
        ConflictException,
      );
      expect(await prisma.seller.count({ where: { id: s.id } })).toBe(1);
    });

    it('force=true with zero offers -> hard deletes the row', async () => {
      const s = await service.create({ name: 'A', baseUrl: 'http://a:4001' });
      await service.remove(s.id, true);
      expect(await prisma.seller.count({ where: { id: s.id } })).toBe(0);
      // health cascade-deleted too
      expect(await prisma.sellerHealth.count()).toBe(0);
    });

    it('404 for a missing seller', async () => {
      await expect(
        service.remove('00000000-0000-0000-0000-000000000000', false),
      ).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('probe', () => {
    // Minimal shape of the Response the service reads (`status`, `json()`), plus
    // the fetch init arg so `calls[0][1].headers` is typed rather than `any`.
    interface MockResponse {
      status: number;
      json: () => Promise<unknown>;
    }
    type FetchArgs = [url: string, init: { headers?: Record<string, string> }];

    const originalFetch = global.fetch;
    afterEach(() => {
      global.fetch = originalFetch;
    });

    it('reports reachable + contractValid + sampleItemCount and sends X-API-Key', async () => {
      const s = await service.create({
        name: 'A',
        baseUrl: 'http://a:4001',
        apiKey: 'secret-a',
      });
      const fetchMock = jest.fn<Promise<MockResponse>, FetchArgs>();
      fetchMock.mockResolvedValue({
        status: 200,
        json: () =>
          Promise.resolve({
            items: [
              {
                externalId: '1',
                name: 'X',
                price: { priceMinorCents: 100, currency: 'PLN' },
                stock: 1,
              },
            ],
            total: 1,
          }),
      });
      global.fetch = fetchMock as unknown as typeof fetch;

      const result = await service.probe(s.id);
      expect(result).toMatchObject({
        reachable: true,
        httpStatus: 200,
        contractValid: true,
        sampleItemCount: 1,
        error: null,
      });
      const [url, init] = fetchMock.mock.calls[0];
      expect(url).toBe('http://a:4001/products?page=1&limit=1');
      expect(init.headers).toEqual({ 'X-API-Key': 'secret-a' });
    });

    it('contractValid=false when the body violates the contract', async () => {
      const s = await service.create({ name: 'A', baseUrl: 'http://a:4001' });
      const fetchMock = jest.fn<Promise<MockResponse>, FetchArgs>();
      fetchMock.mockResolvedValue({
        status: 200,
        json: () => Promise.resolve({ nonsense: true }),
      });
      global.fetch = fetchMock as unknown as typeof fetch;

      const result = await service.probe(s.id);
      expect(result.reachable).toBe(true);
      expect(result.contractValid).toBe(false);
      expect(result.error).toBeTruthy();
    });

    it('reachable=false on a network/timeout error, no writes', async () => {
      const s = await service.create({ name: 'A', baseUrl: 'http://a:4001' });
      global.fetch = jest
        .fn()
        .mockRejectedValue(new Error('connect ECONNREFUSED'));

      const result = await service.probe(s.id);
      expect(result.reachable).toBe(false);
      expect(result.httpStatus).toBeNull();
      expect(result.error).toContain('ECONNREFUSED');

      // Probe must not create sync runs or offers, nor touch circuit state.
      expect(await prisma.syncRun.count()).toBe(0);
      expect(await prisma.offer.count()).toBe(0);
      const health = await prisma.sellerHealth.findUniqueOrThrow({
        where: { sellerId: s.id },
      });
      expect(health.circuitState).toBe('CLOSED');
      expect(health.consecutiveFailures).toBe(0);
    });

    it('404 for a missing seller', async () => {
      await expect(
        service.probe('00000000-0000-0000-0000-000000000000'),
      ).rejects.toBeInstanceOf(NotFoundException);
    });
  });
});
