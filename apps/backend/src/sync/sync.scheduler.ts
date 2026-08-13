import {
  ConflictException,
  Injectable,
  Logger,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { CronExpression, SchedulerRegistry } from '@nestjs/schedule';
import { CronJob } from 'cron';
import { PrismaService } from '@app/prisma/prisma.service';
import { SyncService } from './sync.service';

const JOB_NAME = 'seller-sync';

/**
 * Message `startRun` throws (wrapped in a ConflictException) when another
 * caller already holds the IN_PROGRESS row for this seller. Matching on it
 * lets the scheduler tell "another instance/tick got there first" (expected,
 * harmless contention) apart from a genuine failure inside syncSeller.
 */
const RUN_IN_PROGRESS_MESSAGE =
  'a sync run is already in progress for this seller';

/**
 * Nightly sync scheduler. OFF by default (SYNC_ENABLED defaults to "false") so
 * tests and local development never start hitting mock sellers in the
 * background. The cron job is only registered when explicitly enabled.
 */
@Injectable()
export class SyncScheduler implements OnModuleInit {
  private readonly logger = new Logger(SyncScheduler.name);
  /**
   * In-memory, per-PROCESS fast path only -- it does NOT provide cross-instance
   * exclusion. With two backend instances both can enter runCycle() for the
   * same tick. That is already safe from a data-corruption standpoint: the
   * per-seller advisory lock taken inside SyncService.startRun() (see the
   * comment there, and STALE_RUN_MS in sync.constants.ts) is the actual
   * cross-instance safety net, transactionally preventing two IN_PROGRESS
   * SyncRun rows for the same seller from ever both being created. The loser
   * simply gets a ConflictException for that seller. This flag exists only to
   * stop a single instance racing against its OWN previous tick; it is not,
   * and does not need to be, a distributed lock. The `contended` bucket in
   * runCycle() below is what makes that expected cross-instance rejection
   * observable instead of looking like a real failure.
   */
  private running = false;

  constructor(
    private readonly config: ConfigService,
    private readonly registry: SchedulerRegistry,
    private readonly syncService: SyncService,
    private readonly prisma: PrismaService,
  ) {}

  onModuleInit(): void {
    if (this.config.get<string>('SYNC_ENABLED') !== 'true') {
      this.logger.log('scheduler disabled (SYNC_ENABLED != "true")');
      return;
    }
    const expression =
      this.config.get<string>('SYNC_CRON') || CronExpression.EVERY_HOUR;
    const job = new CronJob(expression, () => {
      void this.runCycle();
    });
    this.registry.addCronJob(JOB_NAME, job);
    job.start();
    this.logger.log(`scheduler enabled with cron "${expression}"`);
  }

  /**
   * Sync every enabled seller with Promise.allSettled so one rejection never
   * abandons the rest. Logs a single summary line per cycle.
   */
  async runCycle(): Promise<void> {
    if (this.running) {
      this.logger.warn('previous cycle still running; skipping this tick');
      return;
    }
    this.running = true;
    try {
      const sellers = await this.prisma.seller.findMany({
        where: { enabled: true },
        select: { id: true },
      });

      const results = await Promise.allSettled(
        sellers.map((s) => this.syncService.syncSeller(s.id)),
      );

      const counts = {
        attempted: sellers.length,
        succeeded: 0,
        partial: 0,
        failed: 0,
        skipped: 0,
        // Rejected because another instance/tick already holds this seller's
        // run (ConflictException from startRun's advisory-lock guard) --
        // expected multi-instance contention, not a fault.
        contended: 0,
        // Rejected for any other reason -- a genuine failure worth alarming on.
        errored: 0,
      };
      for (const r of results) {
        if (r.status === 'rejected') {
          if (
            r.reason instanceof ConflictException &&
            r.reason.message === RUN_IN_PROGRESS_MESSAGE
          ) {
            counts.contended++;
          } else {
            counts.errored++;
          }
          continue;
        }
        switch (r.value.status) {
          case 'SUCCESS':
            counts.succeeded++;
            break;
          case 'PARTIAL':
            counts.partial++;
            break;
          case 'FAILED':
            counts.failed++;
            break;
          case 'SKIPPED':
            counts.skipped++;
            break;
          default:
            break;
        }
      }

      this.logger.log(
        `sync cycle: attempted=${counts.attempted} succeeded=${counts.succeeded} partial=${counts.partial} failed=${counts.failed} skipped=${counts.skipped} contended=${counts.contended} (other instance/tick already syncing that seller, not a failure) errored=${counts.errored}`,
      );
    } finally {
      this.running = false;
    }
  }
}
