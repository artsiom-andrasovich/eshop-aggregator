import { INestApplication } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { SchedulerRegistry } from '@nestjs/schedule';
import type { SyncStatus } from '@prisma/client';
import request from 'supertest';
import cookieParser from 'cookie-parser';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/prisma/prisma.service';
import { SyncService } from '../src/sync/sync.service';

/**
 * Resilience e2e suite for the seller-sync engine. Exercises the failure paths
 * (partial-page failure, circuit breaker, quarantine, retries) against the
 * three live mock sellers (docker), driven through the real HTTP API.
 *
 * Runs SERIALLY (maxWorkers=1): one app, one shared DB, three shared mocks.
 * The mock fail-mode is GLOBAL + persistent, so every touched mock is reset to
 * `none` in afterEach.
 */

// Mock seller base URLs — overridable for CI (docker network / injected hosts).
const MOCK_A = process.env.MOCK_A_URL ?? 'http://localhost:4001';
const MOCK_B = process.env.MOCK_B_URL ?? 'http://localhost:4002';
const MOCK_C = process.env.MOCK_C_URL ?? 'http://localhost:4003';

type FailMode =
  | 'none'
  | '500'
  | '503'
  | 'timeout'
  | 'slow'
  | 'malformed'
  | 'invalid-schema'
  | 'partial'
  | 'flaky';

// GTIN carried by ALL three mocks. Shared pool index intersection of the three
// slices (mock-a 0..99, mock-b 50..149, mock-c 25..124) is 50..99; GTIN = base
// (4000000000000) + poolIndex. Index 75 is safely inside that intersection.
const SHARED_GTIN = String(4000000000000 + 75);

const ADMIN_EMAIL = 'sync-admin@example.com';
const ADMIN_PASSWORD = 'Admin123!pass';

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

interface SyncRunBody {
  id: string;
  sellerId: string;
  status: SyncStatus;
  pagesFetched: number;
  processed: number;
  created: number;
  updated: number;
  deactivated: number;
  quarantined: number;
  error: string | null;
}

describe('Sync resilience (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let syncService: SyncService;
  let scheduler: SchedulerRegistry;
  let token: string;

  const auth = (req: request.Test): request.Test =>
    req.set('Authorization', `Bearer ${token}`);

  const setFailMode = async (
    baseUrl: string,
    mode: FailMode,
  ): Promise<void> => {
    const res = await fetch(`${baseUrl}/admin/fail-mode`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode }),
    });
    if (!res.ok) {
      throw new Error(
        `could not set fail-mode=${mode} on ${baseUrl} (HTTP ${res.status})`,
      );
    }
  };

  const registerSeller = async (
    baseUrl: string,
    name: string,
  ): Promise<string> => {
    const res = await auth(
      request(app.getHttpServer()).post('/api/admin/sellers'),
    )
      .send({ name, baseUrl })
      .expect(201);
    return (res.body as { id: string }).id;
  };

  const triggerSync = async (sellerId: string): Promise<SyncRunBody> => {
    const res = await auth(
      request(app.getHttpServer()).post(`/api/admin/sellers/${sellerId}/sync`),
    ).expect(201);
    return res.body as SyncRunBody;
  };

  const resetCircuit = async (sellerId: string): Promise<void> => {
    await auth(
      request(app.getHttpServer()).post(
        `/api/admin/sellers/${sellerId}/circuit/reset`,
      ),
    ).expect(201);
  };

  const activeOfferCount = (sellerId: string): Promise<number> =>
    prisma.offer.count({ where: { sellerId, isActive: true } });

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleFixture.createNestApplication();
    app.use(cookieParser());
    app.setGlobalPrefix('api');
    await app.init();

    prisma = app.get(PrismaService);
    syncService = app.get(SyncService);
    scheduler = app.get(SchedulerRegistry);

    // Fresh admin: register a user, promote to ADMIN via Prisma, then login.
    await prisma.user.deleteMany({ where: { email: ADMIN_EMAIL } });
    await request(app.getHttpServer())
      .post('/api/auth/register')
      .send({
        email: ADMIN_EMAIL,
        password: ADMIN_PASSWORD,
        displayName: 'Sync Admin',
      })
      .expect(201);
    await prisma.user.update({
      where: { email: ADMIN_EMAIL },
      data: { role: 'ADMIN' },
    });
    const login = await request(app.getHttpServer())
      .post('/api/auth/login')
      .send({ email: ADMIN_EMAIL, password: ADMIN_PASSWORD })
      .expect(200);
    token = (login.body as { accessToken: string }).accessToken;
  });

  afterAll(async () => {
    await prisma.$disconnect();
    await app.close();
  });

  beforeEach(async () => {
    // FK-safe truncation of sync-related tables only (leave the admin user).
    await prisma.$executeRawUnsafe(
      'TRUNCATE "quarantined_items","sync_runs","offers","products","seller_health","sellers" RESTART IDENTITY CASCADE',
    );
  });

  afterEach(async () => {
    // The mock fail-mode is GLOBAL + persistent — always reset every mock.
    await Promise.all([
      setFailMode(MOCK_A, 'none'),
      setFailMode(MOCK_B, 'none'),
      setFailMode(MOCK_C, 'none'),
    ]);
  });

  // Acceptance criterion: scheduler disabled by default (SYNC_ENABLED unset).
  it('does not register the cron scheduler and creates no SyncRun without an explicit trigger', async () => {
    expect(() => scheduler.getCronJob('seller-sync')).toThrow();

    expect(await prisma.syncRun.count()).toBe(0);
    // Give any (wrongly registered) background job a window to fire.
    await sleep(500);
    expect(await prisma.syncRun.count()).toBe(0);
  });

  // 1. Deactivation safety on partial failure: deactivated === 0 when a page fails.
  it('never deactivates offers when a page fails mid-enumeration (PARTIAL)', async () => {
    const sellerId = await registerSeller(MOCK_A, 'mock-a deactivation');

    // Baseline: full clean sync, everything active.
    const first = await triggerSync(sellerId);
    expect(first.status).toBe('SUCCESS');
    const baselineActive = await activeOfferCount(sellerId);
    expect(baselineActive).toBeGreaterThan(0);

    // Arm the timing trap: page 1 enters while mode=slow (returns 200 after 3s),
    // then we flip to 500 so page 2 fails. Mode is captured at request entry.
    await setFailMode(MOCK_A, 'slow');
    const runPromise = syncService.syncSeller(sellerId); // do NOT await yet
    await sleep(1000);
    await setFailMode(MOCK_A, '500');
    const run = await runPromise;

    expect(run.status).toBe('PARTIAL');
    expect(run.deactivated).toBe(0);
    expect(run.pagesFetched).toBeGreaterThanOrEqual(1);
    // Active-offer count unchanged: nothing was deactivated behind our backs.
    expect(await activeOfferCount(sellerId)).toBe(baselineActive);
  });

  // 2. Circuit opens after 5 failures; the 6th run is SKIPPED.
  it('opens the circuit after 5 consecutive failures and SKIPs the 6th run', async () => {
    const sellerId = await registerSeller(MOCK_A, 'mock-a circuit');
    await setFailMode(MOCK_A, '500');
    await resetCircuit(sellerId);

    for (let i = 1; i <= 5; i++) {
      const run = await triggerSync(sellerId);
      expect(run.status).toBe('FAILED');
      const health = await prisma.sellerHealth.findUniqueOrThrow({
        where: { sellerId },
      });
      expect(health.consecutiveFailures).toBe(i);
      expect(health.circuitState).toBe(i >= 5 ? 'OPEN' : 'CLOSED');
    }

    const sixth = await triggerSync(sellerId);
    expect(sixth.status).toBe('SKIPPED');
    expect(sixth.pagesFetched).toBe(0);
  });

  // 3. Quarantine isolates bad items while good ones import.
  it('quarantines invalid items and still imports the valid ones (PARTIAL)', async () => {
    const sellerId = await registerSeller(MOCK_A, 'mock-a quarantine');
    await setFailMode(MOCK_A, 'partial');

    const run = await triggerSync(sellerId);
    expect(run.status).toBe('PARTIAL');
    expect(run.quarantined).toBeGreaterThan(0);
    // Valid items on every page still imported.
    expect(run.created + run.updated).toBeGreaterThan(0);
    expect(run.created).toBeGreaterThan(0);

    const q = await auth(
      request(app.getHttpServer()).get(
        `/api/admin/sync-runs/${run.id}/quarantine`,
      ),
    ).expect(200);
    const rows = q.body as Array<{ validationErrors: unknown }>;
    expect(rows.length).toBe(run.quarantined);

    // validationErrors must name the offending fields (missing externalId,
    // float-string price, negative stock — see the mock's schemaViolatingProduct).
    const fields = new Set<string>();
    for (const row of rows) {
      for (const issue of row.validationErrors as Array<{
        path?: Array<string | number>;
      }>) {
        fields.add((issue.path ?? []).join('.'));
      }
    }
    const joined = [...fields].join('|');
    expect(joined).toContain('externalId');
    expect(joined).toContain('stock');
    expect(joined).toContain('price.priceMinorCents');
  });

  // 4. Retry succeeds on the third attempt with `flaky`.
  it('absorbs transient 503s via retries and finishes SUCCESS (flaky)', async () => {
    const sellerId = await registerSeller(MOCK_A, 'mock-a flaky');
    // `flaky` fails the first 2 requests per success-window with 503; the
    // client's 3 attempts per page absorb them, so every page eventually 200s.
    await setFailMode(MOCK_A, 'flaky');

    const run = await triggerSync(sellerId);
    expect(run.status).toBe('SUCCESS');
    expect(run.created).toBeGreaterThan(0);
    expect(run.pagesFetched).toBeGreaterThan(0);
  });

  // 5. Idempotent re-sync produces created: 0.
  it('is idempotent: a second clean sync creates nothing new', async () => {
    const sellerId = await registerSeller(MOCK_A, 'mock-a idempotent');

    const first = await triggerSync(sellerId);
    expect(first.status).toBe('SUCCESS');
    expect(first.created).toBeGreaterThan(0);

    const second = await triggerSync(sellerId);
    expect(second.status).toBe('SUCCESS');
    expect(second.created).toBe(0);
    expect(second.updated).toBeGreaterThan(0);
    expect(second.deactivated).toBe(0);
  });

  // 6. GTIN grouping: one product, three offers, cheapest first.
  it('groups a shared GTIN into one product with three offers sorted cheapest-first', async () => {
    const a = await registerSeller(MOCK_A, 'mock-a grouping');
    const b = await registerSeller(MOCK_B, 'mock-b grouping');
    const c = await registerSeller(MOCK_C, 'mock-c grouping');

    expect((await triggerSync(a)).status).toBe('SUCCESS');
    expect((await triggerSync(b)).status).toBe('SUCCESS');
    expect((await triggerSync(c)).status).toBe('SUCCESS');

    const product = await prisma.product.findUnique({
      where: { gtin: SHARED_GTIN },
      include: { offers: { where: { isActive: true } } },
    });
    expect(product).not.toBeNull();
    expect(product?.offers.length).toBe(3);

    const detail = await request(app.getHttpServer())
      .get(`/api/products/${product!.id}`)
      .expect(200);
    const body = detail.body as {
      offers: Array<{ priceMinorCents: number }>;
    };
    expect(body.offers.length).toBe(3);
    const prices = body.offers.map((o) => o.priceMinorCents);
    const sorted = [...prices].sort((x, y) => x - y);
    expect(prices).toEqual(sorted); // ascending, cheapest first
  });

  // 7. One dead seller does not affect the others.
  it('isolates one dead seller: it FAILs while the others SUCCEED and stay in the catalog', async () => {
    const a = await registerSeller(MOCK_A, 'mock-a dead');
    const b = await registerSeller(MOCK_B, 'mock-b alive');
    const c = await registerSeller(MOCK_C, 'mock-c alive');

    await setFailMode(MOCK_A, '500'); // A is dead
    // B and C stay `none`.

    const runA = await triggerSync(a);
    const runB = await triggerSync(b);
    const runC = await triggerSync(c);

    expect(runA.status).toBe('FAILED');
    expect(runB.status).toBe('SUCCESS');
    expect(runC.status).toBe('SUCCESS');

    // The healthy sellers' offers are present in the public catalog.
    expect(await activeOfferCount(b)).toBeGreaterThan(0);
    expect(await activeOfferCount(c)).toBeGreaterThan(0);
    const catalog = await request(app.getHttpServer())
      .get('/api/products?limit=1')
      .expect(200);
    expect((catalog.body as { total: number }).total).toBeGreaterThan(0);
  });
});
