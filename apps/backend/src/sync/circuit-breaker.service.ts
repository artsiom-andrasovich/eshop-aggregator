import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { SellerHealth } from '@prisma/client';
import { CronTime } from 'cron';
import { PrismaService } from '@app/prisma/prisma.service';
import { STALE_RUN_MS } from './sync.constants';

export const FAILURE_THRESHOLD = 5;

/** Used when SYNC_CRON is absent or unparseable. Matches CronExpression.EVERY_HOUR. */
export const DEFAULT_SYNC_INTERVAL_MS = 60 * 60 * 1000;

/**
 * The first open window is this many sync intervals long.
 *
 * It must be strictly greater than ONE interval, otherwise the window has
 * always elapsed by the time the next scheduled run fires and the breaker skips
 * nothing: with an hourly cron and a 60-minute window, the run at T+60min sees
 * `elapsed >= window` and probes immediately. A multiplier of 2 guarantees that
 * at least one scheduled run is actually skipped.
 */
export const OPEN_WINDOW_INTERVAL_MULTIPLIER = 2;

/** Upper bound, so a permanently dead seller is still retried once a day. */
export const OPEN_WINDOW_MAX_MS = 24 * 60 * 60 * 1000;

export const CIRCUIT_DECISION = {
  ATTEMPT_CLOSED: 'attempt-closed',
  ATTEMPT_HALF_OPEN: 'attempt-half-open',
  SKIP: 'skip',
} as const;

export type CircuitDecision =
  (typeof CIRCUIT_DECISION)[keyof typeof CIRCUIT_DECISION];

/**
 * Circuit breaker whose state lives in `SellerHealth` (not memory), so it
 * survives restarts and is visible to the administrator.
 *
 *   CLOSED     normal operation
 *   OPEN       >= 5 consecutive failures; skip the seller entirely
 *   HALF_OPEN  the open window has elapsed; allow exactly one probe run
 *
 * The open window is progressive and derived from the sync cadence (SYNC_CRON):
 * it starts at two sync intervals and doubles on every failed probe, capped at
 * 24h. A seller that is briefly down recovers quickly; one that is down for
 * days is polled ever more sparsely instead of once per cycle forever.
 */
@Injectable()
export class CircuitBreakerService {
  private readonly logger = new Logger(CircuitBreakerService.name);
  private cachedIntervalMs: number | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
  ) {}

  /**
   * The scheduler's cadence in milliseconds, derived from SYNC_CRON by asking
   * the cron parser for two consecutive firing times. Falls back to hourly.
   */
  private syncIntervalMs(): number {
    if (this.cachedIntervalMs !== null) return this.cachedIntervalMs;

    const expression = this.config.get<string>('SYNC_CRON');
    let interval = DEFAULT_SYNC_INTERVAL_MS;
    if (expression) {
      try {
        const cronTime = new CronTime(expression);
        const first = cronTime.getNextDateFrom(new Date());
        const second = cronTime.getNextDateFrom(first.toJSDate());
        const delta = second.toMillis() - first.toMillis();
        if (delta > 0) interval = delta;
      } catch {
        this.logger.warn(
          `SYNC_CRON "${expression}" is not parseable; falling back to an hourly circuit window`,
        );
      }
    }

    this.cachedIntervalMs = interval;
    return interval;
  }

  /**
   * How long this seller stays OPEN before a probe is allowed.
   *
   * `consecutiveFailures` doubles as the escalation level: it is exactly
   * FAILURE_THRESHOLD when the circuit first opens and grows by one on every
   * failed HALF_OPEN probe, so no extra column is needed.
   *
   *   hourly cron   -> 2h, 4h, 8h, 16h, then capped at 24h
   *   nightly cron  -> capped at 24h immediately (2x a 24h interval already
   *                    exceeds OPEN_WINDOW_MAX_MS), so escalation is flat
   */
  openWindowMs(consecutiveFailures: number): number {
    const level = Math.max(0, consecutiveFailures - FAILURE_THRESHOLD);
    const base = this.syncIntervalMs() * OPEN_WINDOW_INTERVAL_MULTIPLIER;
    return Math.min(base * 2 ** level, OPEN_WINDOW_MAX_MS);
  }

  /**
   * How long a HALF_OPEN circuit may sit before its probe is presumed lost.
   *
   * The probe itself can take at most one full run (STALE_RUN_MS bounds that),
   * and it is only started when a sync is triggered -- at most one open window
   * later. Anything beyond the two means no probe is coming.
   */
  private lostProbeAfterMs(consecutiveFailures: number): number {
    return this.openWindowMs(consecutiveFailures) + STALE_RUN_MS;
  }

  /**
   * Decide whether a sync should run, and in which mode. When an OPEN circuit's
   * window has elapsed we move it to HALF_OPEN and allow a single probe.
   */
  async decide(
    health: SellerHealth,
    now: Date = new Date(),
  ): Promise<CircuitDecision> {
    if (health.circuitState === 'CLOSED')
      return CIRCUIT_DECISION.ATTEMPT_CLOSED;
    if (health.circuitState === 'HALF_OPEN') {
      // HALF_OPEN is granted to exactly one probe, and the probe is what moves
      // the circuit on (CLOSED on success, OPEN on failure). If that probe
      // never reports back -- the process died mid-run, or startRun rejected it
      // as overlapping AFTER this transition was already persisted -- the
      // circuit would sit in HALF_OPEN forever, handing out `attempt-half-open`
      // to every subsequent run. The breaker would then skip nothing at all
      // while still showing as engaged. Treat a probe that is impossibly old as
      // lost and charge it as a failure, which reopens and doubles the window.
      const openedAt = health.openedAt?.getTime() ?? 0;
      const elapsedMs = now.getTime() - openedAt;
      const lostAfterMs = this.lostProbeAfterMs(health.consecutiveFailures);
      if (openedAt > 0 && elapsedMs >= lostAfterMs) {
        this.logger.warn(
          `seller=${health.sellerId} circuit HALF_OPEN for ${Math.round(elapsedMs / 60000)}min with no probe result (limit ${Math.round(lostAfterMs / 60000)}min); treating the probe as lost -> reopen`,
        );
        await this.recordFailure(
          health.sellerId,
          'half-open probe never reported back',
          now,
        );
        return CIRCUIT_DECISION.SKIP;
      }
      return CIRCUIT_DECISION.ATTEMPT_HALF_OPEN;
    }

    // OPEN
    const openedAt = health.openedAt?.getTime() ?? 0;
    const windowMs = this.openWindowMs(health.consecutiveFailures);
    const elapsedMs = now.getTime() - openedAt;
    if (elapsedMs >= windowMs) {
      await this.prisma.sellerHealth.update({
        where: { sellerId: health.sellerId },
        data: { circuitState: 'HALF_OPEN' },
      });
      this.logger.log(
        `seller=${health.sellerId} circuit OPEN window of ${Math.round(windowMs / 60000)}min elapsed -> HALF_OPEN (one probe allowed)`,
      );
      return CIRCUIT_DECISION.ATTEMPT_HALF_OPEN;
    }
    this.logger.warn(
      `seller=${health.sellerId} circuit OPEN, ${Math.round((windowMs - elapsedMs) / 60000)}min left of a ${Math.round(windowMs / 60000)}min window -> skip`,
    );
    return CIRCUIT_DECISION.SKIP;
  }

  async recordSuccess(sellerId: string, now: Date = new Date()): Promise<void> {
    await this.prisma.sellerHealth.update({
      where: { sellerId },
      data: {
        circuitState: 'CLOSED',
        consecutiveFailures: 0,
        lastSuccessAt: now,
        openedAt: null,
      },
    });
  }

  async recordFailure(
    sellerId: string,
    error: string,
    now: Date = new Date(),
  ): Promise<void> {
    const health = await this.prisma.sellerHealth.findUniqueOrThrow({
      where: { sellerId },
    });
    const consecutiveFailures = health.consecutiveFailures + 1;

    // A failure in HALF_OPEN reopens immediately; otherwise open once the
    // threshold is reached.
    const shouldOpen =
      consecutiveFailures >= FAILURE_THRESHOLD ||
      health.circuitState === 'HALF_OPEN';

    await this.prisma.sellerHealth.update({
      where: { sellerId },
      data: {
        consecutiveFailures,
        lastFailureAt: now,
        lastError: error.slice(0, 1000),
        ...(shouldOpen
          ? { circuitState: 'OPEN', openedAt: now }
          : { circuitState: 'CLOSED' }),
      },
    });

    if (shouldOpen) {
      this.logger.warn(
        `seller=${sellerId} circuit OPEN (consecutiveFailures=${consecutiveFailures}); next probe allowed in ${Math.round(this.openWindowMs(consecutiveFailures) / 60000)}min`,
      );
    }
  }

  /** Force the circuit CLOSED — used by the admin reset endpoint and the demo. */
  async reset(sellerId: string): Promise<void> {
    await this.prisma.sellerHealth.update({
      where: { sellerId },
      data: {
        circuitState: 'CLOSED',
        consecutiveFailures: 0,
        openedAt: null,
        lastError: null,
      },
    });
  }
}
