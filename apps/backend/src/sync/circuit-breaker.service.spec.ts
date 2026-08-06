import { ConfigService } from '@nestjs/config';
import type { SellerHealth } from '@prisma/client';
import { PrismaService } from '@app/prisma/prisma.service';
import {
  CircuitBreakerService,
  FAILURE_THRESHOLD,
  OPEN_WINDOW_MAX_MS,
} from './circuit-breaker.service';
import { STALE_RUN_MS } from './sync.constants';

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

/** Minimal PrismaService double: only sellerHealth.update/findUniqueOrThrow are used. */
const makePrisma = () => ({
  sellerHealth: {
    update: jest.fn().mockResolvedValue(undefined),
    findUniqueOrThrow: jest.fn(),
  },
});

const makeConfig = (cron?: string) =>
  ({ get: () => cron }) as unknown as ConfigService;

/** `expect.objectContaining` is typed `any`; narrow it once here. */
const containing = (shape: Record<string, unknown>): unknown =>
  expect.objectContaining(shape) as unknown;

const makeHealth = (over: Partial<SellerHealth> = {}): SellerHealth => ({
  id: 'health-1',
  sellerId: 'seller-1',
  circuitState: 'OPEN',
  consecutiveFailures: FAILURE_THRESHOLD,
  openedAt: new Date('2026-01-01T10:00:00.000Z'),
  lastSuccessAt: null,
  lastFailureAt: null,
  lastError: null,
  updatedAt: new Date(),
  ...over,
});

describe('CircuitBreakerService', () => {
  const hourlyCron = '0 0 * * * *';

  const build = (cron?: string) => {
    const prisma = makePrisma();
    const service = new CircuitBreakerService(
      prisma as unknown as PrismaService,
      makeConfig(cron),
    );
    return { service, prisma };
  };

  describe('openWindowMs — progressive, derived from the sync cadence', () => {
    it('starts at two sync intervals so at least one scheduled run is skipped', () => {
      const { service } = build(hourlyCron);
      // Hourly cron -> first window is 2h. A run one hour after opening still
      // falls inside the window, which is the whole point.
      expect(service.openWindowMs(FAILURE_THRESHOLD)).toBe(2 * HOUR);
      expect(service.openWindowMs(FAILURE_THRESHOLD)).toBeGreaterThan(HOUR);
    });

    it('doubles on every failed probe', () => {
      const { service } = build(hourlyCron);
      expect(service.openWindowMs(FAILURE_THRESHOLD + 1)).toBe(4 * HOUR);
      expect(service.openWindowMs(FAILURE_THRESHOLD + 2)).toBe(8 * HOUR);
      expect(service.openWindowMs(FAILURE_THRESHOLD + 3)).toBe(16 * HOUR);
    });

    it('caps at 24h so a dead seller is still retried daily', () => {
      const { service } = build(hourlyCron);
      expect(service.openWindowMs(FAILURE_THRESHOLD + 4)).toBe(
        OPEN_WINDOW_MAX_MS,
      );
      expect(service.openWindowMs(FAILURE_THRESHOLD + 50)).toBe(
        OPEN_WINDOW_MAX_MS,
      );
    });

    it('tracks a faster cadence: every 5 minutes -> a 10 minute first window', () => {
      const { service } = build('0 */5 * * * *');
      expect(service.openWindowMs(FAILURE_THRESHOLD)).toBe(10 * MINUTE);
    });

    it('falls back to hourly when SYNC_CRON is missing or unparseable', () => {
      expect(build(undefined).service.openWindowMs(FAILURE_THRESHOLD)).toBe(
        2 * HOUR,
      );
      expect(build('not a cron').service.openWindowMs(FAILURE_THRESHOLD)).toBe(
        2 * HOUR,
      );
    });
  });

  describe('decide', () => {
    it('attempts immediately while CLOSED', async () => {
      const { service } = build(hourlyCron);
      const decision = await service.decide(
        makeHealth({ circuitState: 'CLOSED', consecutiveFailures: 0 }),
      );
      expect(decision).toBe('attempt-closed');
    });

    it('skips while OPEN and the window has not elapsed', async () => {
      const { service, prisma } = build(hourlyCron);
      const health = makeHealth();
      // 1h after opening: inside the 2h window -> a scheduled hourly run is skipped.
      const decision = await service.decide(
        health,
        new Date('2026-01-01T11:00:00.000Z'),
      );
      expect(decision).toBe('skip');
      expect(prisma.sellerHealth.update).not.toHaveBeenCalled();
    });

    it('moves OPEN -> HALF_OPEN once the window has elapsed, and persists it', async () => {
      const { service, prisma } = build(hourlyCron);
      const health = makeHealth();
      const decision = await service.decide(
        health,
        new Date('2026-01-01T12:00:00.000Z'), // exactly 2h later
      );
      expect(decision).toBe('attempt-half-open');
      expect(prisma.sellerHealth.update).toHaveBeenCalledWith({
        where: { sellerId: 'seller-1' },
        data: { circuitState: 'HALF_OPEN' },
      });
    });

    it('honours the widened window after a failed probe', async () => {
      const { service } = build(hourlyCron);
      // consecutiveFailures = 6 -> 4h window; 2h later is still too early.
      const health = makeHealth({ consecutiveFailures: FAILURE_THRESHOLD + 1 });
      await expect(
        service.decide(health, new Date('2026-01-01T12:00:00.000Z')),
      ).resolves.toBe('skip');
      await expect(
        service.decide(health, new Date('2026-01-01T14:00:00.000Z')),
      ).resolves.toBe('attempt-half-open');
    });

    it('lets a HALF_OPEN circuit run its single probe', async () => {
      const { service } = build(hourlyCron);
      const health = makeHealth({ circuitState: 'HALF_OPEN' });
      // Explicit `now`: HALF_OPEN is no longer unconditional, it is bounded by
      // the lost-probe allowance below.
      const decision = await service.decide(
        health,
        new Date('2026-01-01T10:05:00.000Z'),
      );
      expect(decision).toBe('attempt-half-open');
    });

    it('still allows the probe while it could plausibly still be running', async () => {
      const { service, prisma } = build(hourlyCron);
      const health = makeHealth({ circuitState: 'HALF_OPEN' });
      // 3h after opening: past the 2h window but well inside the allowance for
      // a probe that is simply slow.
      const decision = await service.decide(
        health,
        new Date('2026-01-01T13:00:00.000Z'),
      );
      expect(decision).toBe('attempt-half-open');
      expect(prisma.sellerHealth.update).not.toHaveBeenCalled();
    });

    it('treats a HALF_OPEN probe that never reported back as a failure', async () => {
      // The process died mid-probe (or startRun rejected it as overlapping
      // after the transition was already persisted). Without this, HALF_OPEN is
      // terminal: every later run gets `attempt-half-open` and the breaker
      // skips nothing while still showing as engaged.
      const { service, prisma } = build(hourlyCron);
      const health = makeHealth({ circuitState: 'HALF_OPEN' });
      prisma.sellerHealth.findUniqueOrThrow.mockResolvedValue(health);
      const lostAfterMs = 2 * HOUR + STALE_RUN_MS;
      const now = new Date(health.openedAt!.getTime() + lostAfterMs + MINUTE);

      const decision = await service.decide(health, now);

      expect(decision).toBe('skip');
      // Charged as a failure: reopened, escalated, and the window doubled.
      expect(prisma.sellerHealth.update).toHaveBeenCalledWith({
        where: { sellerId: 'seller-1' },
        data: containing({
          circuitState: 'OPEN',
          consecutiveFailures: FAILURE_THRESHOLD + 1,
          openedAt: now,
        }),
      });
      expect(service.openWindowMs(FAILURE_THRESHOLD + 1)).toBe(4 * HOUR);
    });

    it('does not treat a completed probe as lost: success still closes the circuit', async () => {
      // Guards the deliberate semantics — only the LOST path is new.
      const { service, prisma } = build(hourlyCron);
      const now = new Date('2026-01-02T00:00:00.000Z');
      await service.recordSuccess('seller-1', now);

      expect(prisma.sellerHealth.update).toHaveBeenCalledWith({
        where: { sellerId: 'seller-1' },
        data: {
          circuitState: 'CLOSED',
          consecutiveFailures: 0,
          lastSuccessAt: now,
          openedAt: null,
        },
      });
    });
  });

  describe('recordFailure / recordSuccess', () => {
    it('opens the circuit exactly at the failure threshold', async () => {
      const { service, prisma } = build(hourlyCron);
      prisma.sellerHealth.findUniqueOrThrow.mockResolvedValue(
        makeHealth({
          circuitState: 'CLOSED',
          consecutiveFailures: FAILURE_THRESHOLD - 1,
        }),
      );
      const now = new Date('2026-01-01T10:00:00.000Z');
      await service.recordFailure('seller-1', 'HTTP 500', now);

      expect(prisma.sellerHealth.update).toHaveBeenCalledWith({
        where: { sellerId: 'seller-1' },
        data: containing({
          consecutiveFailures: FAILURE_THRESHOLD,
          circuitState: 'OPEN',
          openedAt: now,
        }),
      });
    });

    it('stays CLOSED below the threshold', async () => {
      const { service, prisma } = build(hourlyCron);
      prisma.sellerHealth.findUniqueOrThrow.mockResolvedValue(
        makeHealth({ circuitState: 'CLOSED', consecutiveFailures: 1 }),
      );
      await service.recordFailure('seller-1', 'HTTP 500');

      expect(prisma.sellerHealth.update).toHaveBeenCalledWith({
        where: { sellerId: 'seller-1' },
        data: containing({
          consecutiveFailures: 2,
          circuitState: 'CLOSED',
        }),
      });
    });

    it('reopens immediately when a HALF_OPEN probe fails, restarting the window', async () => {
      const { service, prisma } = build(hourlyCron);
      prisma.sellerHealth.findUniqueOrThrow.mockResolvedValue(
        makeHealth({
          circuitState: 'HALF_OPEN',
          consecutiveFailures: FAILURE_THRESHOLD,
        }),
      );
      const now = new Date('2026-01-01T12:00:00.000Z');
      await service.recordFailure('seller-1', 'HTTP 500', now);

      expect(prisma.sellerHealth.update).toHaveBeenCalledWith({
        where: { sellerId: 'seller-1' },
        data: containing({
          consecutiveFailures: FAILURE_THRESHOLD + 1,
          circuitState: 'OPEN',
          openedAt: now, // window restarts, and is now twice as long
        }),
      });
    });

    it('a success closes the circuit and clears the escalation', async () => {
      const { service, prisma } = build(hourlyCron);
      const now = new Date('2026-01-01T13:00:00.000Z');
      await service.recordSuccess('seller-1', now);

      expect(prisma.sellerHealth.update).toHaveBeenCalledWith({
        where: { sellerId: 'seller-1' },
        data: {
          circuitState: 'CLOSED',
          consecutiveFailures: 0,
          lastSuccessAt: now,
          openedAt: null,
        },
      });
    });
  });
});
