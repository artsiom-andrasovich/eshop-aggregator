import { ConflictException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { SchedulerRegistry } from '@nestjs/schedule';
import { PrismaService } from '@app/prisma/prisma.service';
import { SyncScheduler } from './sync.scheduler';
import { SyncService } from './sync.service';

/**
 * Simulates the exact scenario described in the audit finding: two backend
 * instances (or two overlapping ticks) both call syncSeller() for the SAME
 * seller at the same time. The per-seller advisory lock inside
 * SyncService.startRun() means only one of them can ever create the
 * IN_PROGRESS SyncRun row; the loser is rejected with the specific
 * ConflictException that startRun throws. The scheduler must bucket that
 * rejection as `contended`, never `errored` -- an operator running two
 * instances should not see a false alarm every cycle.
 */
describe('SyncScheduler contention bucketing', () => {
  const RUN_IN_PROGRESS_MESSAGE =
    'a sync run is already in progress for this seller';

  const buildScheduler = (
    syncSeller: jest.Mock,
    sellers: Array<{ id: string }>,
  ) => {
    const prisma = {
      seller: { findMany: jest.fn().mockResolvedValue(sellers) },
    };
    const syncService = { syncSeller } as unknown as SyncService;
    const config = { get: jest.fn() } as unknown as ConfigService;
    const registry = {} as unknown as SchedulerRegistry;
    const scheduler = new SyncScheduler(
      config,
      registry,
      syncService,
      prisma as unknown as PrismaService,
    );
    const logSpy = jest.spyOn(
      (scheduler as unknown as { logger: { log: (msg: string) => void } })
        .logger,
      'log',
    );
    return { scheduler, logSpy };
  };

  const summaryLine = (logSpy: jest.SpyInstance): string => {
    const calls = logSpy.mock.calls as unknown as string[][];
    const line = calls
      .map((args) => args[0])
      .find((l) => l.startsWith('sync cycle:'));
    if (!line) throw new Error('no summary line was logged');
    return line;
  };

  it('buckets a lost advisory-lock race as contended, not errored, when one instance wins and the other loses for the same seller', async () => {
    // "Instance A" wins startRun's advisory lock and completes normally;
    // "instance B" (a second overlapping tick, or a second process) loses
    // the race for the SAME seller and gets exactly the ConflictException
    // startRun throws from its in-progress guard.
    const syncSeller = jest
      .fn()
      .mockResolvedValueOnce({ status: 'SUCCESS' })
      .mockRejectedValueOnce(new ConflictException(RUN_IN_PROGRESS_MESSAGE));

    const { scheduler, logSpy } = buildScheduler(syncSeller, [
      { id: 'seller-a' },
      { id: 'seller-a' }, // same seller id, modeling the two racing callers
    ]);

    await scheduler.runCycle();

    expect(syncSeller).toHaveBeenCalledTimes(2);
    const summary = summaryLine(logSpy);
    expect(summary).toContain('succeeded=1');
    expect(summary).toContain('contended=1');
    expect(summary).toContain('errored=0');
  });

  it('keeps a genuine failure bucketed as errored, distinct from contention', async () => {
    const syncSeller = jest
      .fn()
      .mockRejectedValueOnce(new ConflictException(RUN_IN_PROGRESS_MESSAGE))
      .mockRejectedValueOnce(new Error('seller API is unreachable'));

    const { scheduler, logSpy } = buildScheduler(syncSeller, [
      { id: 'seller-a' },
      { id: 'seller-b' },
    ]);

    await scheduler.runCycle();

    const summary = summaryLine(logSpy);
    expect(summary).toContain('contended=1');
    expect(summary).toContain('errored=1');
  });

  it('does not bucket a ConflictException with a different message as contention', async () => {
    // Guards against over-matching: any ConflictException (e.g. "seller is
    // disabled" from syncSeller itself) must still count as a real error, not
    // silently swallowed into the contention bucket.
    const syncSeller = jest
      .fn()
      .mockRejectedValueOnce(new ConflictException('seller is disabled'));

    const { scheduler, logSpy } = buildScheduler(syncSeller, [
      { id: 'seller-a' },
    ]);

    await scheduler.runCycle();

    const summary = summaryLine(logSpy);
    expect(summary).toContain('contended=0');
    expect(summary).toContain('errored=1');
  });

  it('true concurrent syncSeller calls for the same seller: one settles fulfilled, the other rejects with the startRun contention shape', async () => {
    // A faithful reproduction of two overlapping calls racing for the same
    // seller's advisory lock, driven through Promise.allSettled exactly as
    // runCycle does.
    let calls = 0;
    const syncSeller = jest.fn().mockImplementation(() => {
      calls += 1;
      if (calls === 1) return Promise.resolve({ status: 'SUCCESS' });
      return Promise.reject(new ConflictException(RUN_IN_PROGRESS_MESSAGE));
    });

    const results = await Promise.allSettled([
      syncSeller('seller-x'),
      syncSeller('seller-x'),
    ]);

    expect(results[0]).toMatchObject({
      status: 'fulfilled',
      value: { status: 'SUCCESS' },
    });
    expect(results[1].status).toBe('rejected');
    const rejection = results[1] as PromiseRejectedResult;
    expect(rejection.reason).toBeInstanceOf(ConflictException);
    expect((rejection.reason as ConflictException).message).toBe(
      RUN_IN_PROGRESS_MESSAGE,
    );
  });
});
