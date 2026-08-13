import {
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import {
  Prisma,
  type Seller,
  type SyncRun,
  type SyncStatus,
} from '@prisma/client';
import { ConfigService } from '@nestjs/config';
import { SellerProductSchema, type SellerProduct } from '@eshop/shared';
import { PrismaService } from '@app/prisma/prisma.service';
import {
  CIRCUIT_DECISION,
  CircuitBreakerService,
} from './circuit-breaker.service';
import { PageFetchError, SellerApiClient } from './seller-api.client';
import type { RawSellerPage } from './seller-api.client';
import {
  DEACTIVATION_CHUNK_SIZE,
  DEACTIVATION_GUARD_MIN_ACTIVE_OFFERS,
  MAX_PAGES,
  PAGE_LIMIT,
  RUN_BUDGET_MS,
  STALE_RUN_MS,
} from './sync.constants';

interface PageOutcome {
  created: number;
  updated: number;
  quarantined: number;
  /**
   * True when at least one quarantined item on this page carried no
   * recoverable externalId at all — see the note on `seen.add` below.
   */
  hasUnidentifiableQuarantine: boolean;
}

interface DeactivationOutcome {
  deactivated: number;
  /** Set when the mass-deactivation guard refused to apply the deactivation. */
  blockedReason?: string;
}

export interface SyncOptions {
  /**
   * Bypass the mass-deactivation guard for this run only. Reserved for an
   * operator who has confirmed the seller really did empty their catalog.
   */
  force?: boolean;
}

@Injectable()
export class SyncService {
  private readonly logger = new Logger(SyncService.name);
  /** Batch size for the deactivation UPDATEs; overridden in tests. */
  private readonly deactivationChunkSize: number = DEACTIVATION_CHUNK_SIZE;

  constructor(
    private readonly prisma: PrismaService,
    private readonly client: SellerApiClient,
    private readonly breaker: CircuitBreakerService,
    private readonly config: ConfigService,
  ) {}

  /**
   * Largest share of a seller's active offers a single run may deactivate
   * before the guard trips. 1 disables the guard entirely.
   */
  private maxDeactivationRatio(): number {
    const value = this.config.get<number>('SYNC_MAX_DEACTIVATION_RATIO');
    return typeof value === 'number' && value >= 0 && value <= 1 ? value : 0.5;
  }

  /**
   * Synchronize a single seller's catalog. Returns the finalized SyncRun.
   * See the ADR for the full algorithm and the three correctness rules
   * (conditional deactivation, per-page transactions, quarantine-never-abort).
   */
  async syncSeller(
    sellerId: string,
    options: SyncOptions = {},
  ): Promise<SyncRun> {
    const seller = await this.prisma.seller.findUnique({
      where: { id: sellerId },
      include: { health: true },
    });
    if (!seller) throw new NotFoundException('seller not found');
    if (!seller.health) {
      throw new ConflictException('seller has no health row');
    }
    if (!seller.enabled) {
      throw new ConflictException('seller is disabled');
    }

    // The circuit-breaker decision is taken first; the SyncRun row is then
    // created under a transactional advisory lock, which is what serializes
    // overlapping runs across connections (the decision itself is not part of
    // that transaction -- at worst two callers both move OPEN -> HALF_OPEN and
    // the loser is rejected by the in-progress guard below).
    const decision = await this.breaker.decide(seller.health);
    const run = await this.startRun(
      sellerId,
      decision === CIRCUIT_DECISION.SKIP,
    );
    if (decision === CIRCUIT_DECISION.SKIP) {
      this.logger.warn(
        `seller=${sellerId} circuit OPEN -> run ${run.id} recorded as SKIPPED (no outbound request)`,
      );
      return run;
    }

    try {
      return await this.execute(seller, run.id, options);
    } catch (err) {
      // Anything unexpected (a database error inside a page transaction, a
      // Prisma interactive-transaction timeout, ...) must NOT leave the run
      // IN_PROGRESS: that row would block every future sync of this seller
      // forever via the guard in startRun.
      await this.abandonRun(run.id, err);
      throw err;
    }
  }

  /**
   * Mark a run FAILED after an unexpected error. The circuit breaker is
   * deliberately NOT touched: an internal error is not evidence about the
   * seller, and counting it would eventually open the circuit on a healthy one.
   */
  private async abandonRun(runId: string, err: unknown): Promise<void> {
    const message = err instanceof Error ? err.message : String(err);
    try {
      await this.prisma.syncRun.update({
        where: { id: runId },
        data: {
          status: 'FAILED',
          finishedAt: new Date(),
          error: `internal error: ${message}`.slice(0, 1000),
        },
      });
    } catch (updateErr) {
      this.logger.error(
        `run=${runId} could not be finalized after an internal error: ${
          updateErr instanceof Error ? updateErr.message : String(updateErr)
        }`,
      );
    }
  }

  /**
   * Acquire an advisory lock keyed on the seller, reject overlapping runs, and
   * create the SyncRun (IN_PROGRESS, or SKIPPED when the circuit is open).
   */
  private async startRun(sellerId: string, skip: boolean): Promise<SyncRun> {
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${sellerId}))`;
      const inProgress = await tx.syncRun.findFirst({
        where: { sellerId, status: 'IN_PROGRESS' },
      });
      if (inProgress) {
        const ageMs = Date.now() - inProgress.startedAt.getTime();
        if (ageMs < STALE_RUN_MS) {
          throw new ConflictException(
            'a sync run is already in progress for this seller',
          );
        }
        // Older than any run can possibly be: the process that owned it died.
        // Reclaim it, otherwise this seller can never sync again.
        await tx.syncRun.update({
          where: { id: inProgress.id },
          data: {
            status: 'FAILED',
            finishedAt: new Date(),
            error: `abandoned: still IN_PROGRESS after ${Math.round(ageMs / 60000)}min`,
          },
        });
        this.logger.warn(
          `seller=${sellerId} reclaimed abandoned run ${inProgress.id} (age ${Math.round(ageMs / 60000)}min)`,
        );
      }
      if (skip) {
        return tx.syncRun.create({
          data: { sellerId, status: 'SKIPPED', finishedAt: new Date() },
        });
      }
      return tx.syncRun.create({ data: { sellerId, status: 'IN_PROGRESS' } });
    });
  }

  private async execute(
    seller: Seller & { health: unknown },
    runId: string,
    options: SyncOptions,
  ): Promise<SyncRun> {
    const startedAtMs = Date.now();
    const seen = new Set<string>();
    const touched = new Set<string>();
    let created = 0;
    let updated = 0;
    let quarantined = 0;
    let pagesFetched = 0;
    let pageFailed = false;
    let pageError: string | undefined;
    // Deactivation is only safe when the WHOLE catalog was enumerated. That is
    // true only if we stopped because the seller ran out of items -- never
    // because we ran out of patience (MAX_PAGES).
    let enumerationComplete = false;
    let incompleteReason: string | undefined;
    let itemsSeen = 0;
    // Set when a quarantined item had no recoverable externalId anywhere in
    // the run -- see the note on `seen.add` in processPage. Deactivation
    // needs the FULL seen-set to be trustworthy, and a page contributing an
    // item with no identity at all means it isn't.
    let hasUnidentifiableQuarantine = false;

    let page = 1;
    let hasMorePages = true;
    // Loop pages. A page failure stops enumeration but does NOT abort the run.
    while (hasMorePages) {
      let pageData: RawSellerPage;
      try {
        pageData = await this.client.fetchPage(seller, page, PAGE_LIMIT);
      } catch (err) {
        pageFailed = true;
        pageError =
          err instanceof PageFetchError
            ? err.message
            : err instanceof Error
              ? err.message
              : String(err);
        hasMorePages = false;
        break;
      }

      const outcome = await this.processPage(
        seller.id,
        runId,
        pageData.items,
        seen,
        touched,
      );
      created += outcome.created;
      updated += outcome.updated;
      quarantined += outcome.quarantined;
      if (outcome.hasUnidentifiableQuarantine)
        hasUnidentifiableQuarantine = true;
      pagesFetched++;
      itemsSeen += pageData.items.length;

      if (pageData.items.length === 0) {
        enumerationComplete = true;
        hasMorePages = false;
        break;
      }
      if (pageData.items.length < PAGE_LIMIT) {
        // A short page normally means the last page. But a seller is free to
        // cap its own page size below the one we ask for (limit=20 when we
        // request 50 is a very common API policy), in which case EVERY page is
        // short and stopping here would enumerate a fraction of the catalog and
        // then deactivate the rest. The envelope's own `total` is the tie
        // breaker: keep going until the seller's declared count is covered.
        if (itemsSeen >= pageData.total) {
          enumerationComplete = true;
          hasMorePages = false;
          break;
        }
        this.logger.warn(
          `seller=${seller.id} run=${runId} page=${page} returned ${pageData.items.length} items for limit=${PAGE_LIMIT} but only ${itemsSeen}/${pageData.total} of the catalog is enumerated; continuing`,
        );
      }
      page++;
      if (page > MAX_PAGES) {
        incompleteReason = `enumeration stopped by the MAX_PAGES=${MAX_PAGES} runaway guard after ${itemsSeen} items; deactivation skipped`;
        this.logger.warn(
          `seller=${seller.id} run=${runId} ${incompleteReason}`,
        );
        hasMorePages = false;
        break;
      }
      const elapsedMs = Date.now() - startedAtMs;
      if (elapsedMs >= RUN_BUDGET_MS) {
        incompleteReason = `enumeration stopped by the ${Math.round(RUN_BUDGET_MS / 60000)}min run budget after ${pagesFetched} pages / ${itemsSeen} items; deactivation skipped`;
        this.logger.warn(
          `seller=${seller.id} run=${runId} ${incompleteReason}`,
        );
        hasMorePages = false;
        break;
      }
    }

    // Deactivation is ONLY safe when the full catalog was enumerated -- i.e.
    // no page failed, we stopped because the seller ran out of items, AND
    // every quarantined item could be tied to a specific externalId (an
    // unidentifiable one means `seen` cannot be trusted as complete).
    let deactivated = 0;
    let deactivationBlockedReason: string | undefined;
    if (!pageFailed && enumerationComplete && hasUnidentifiableQuarantine) {
      deactivationBlockedReason = `deactivation skipped: ${quarantined} quarantined item(s) this run had no recoverable externalId, so it cannot be confirmed which offers are actually gone`;
      this.logger.warn(
        `seller=${seller.id} run=${runId} ${deactivationBlockedReason}`,
      );
    } else if (!pageFailed && enumerationComplete) {
      const outcome = await this.deactivateUnseen(
        seller.id,
        seen,
        touched,
        options.force === true,
      );
      deactivated = outcome.deactivated;
      deactivationBlockedReason = outcome.blockedReason;
    }

    // Recompute denormalized fields for every touched product.
    await this.recomputeProducts(touched);

    const processed = created + updated + quarantined;
    const status = this.finalStatus(
      pageFailed,
      processed,
      quarantined,
      enumerationComplete,
      deactivationBlockedReason !== undefined,
    );

    const finalized = await this.prisma.syncRun.update({
      where: { id: runId },
      data: {
        status,
        finishedAt: new Date(),
        pagesFetched,
        processed,
        created,
        updated,
        deactivated,
        quarantined,
        error:
          pageError ?? incompleteReason ?? deactivationBlockedReason ?? null,
      },
    });

    // Update the circuit breaker. A page failure is a seller failure;
    // quarantine is not. A clean enumeration is a success.
    if (pageFailed) {
      await this.breaker.recordFailure(seller.id, pageError ?? 'page failure');
    } else {
      await this.breaker.recordSuccess(seller.id);
    }

    this.logger.log(
      `seller=${seller.id} run=${runId} status=${status} pages=${pagesFetched} created=${created} updated=${updated} deactivated=${deactivated} quarantined=${quarantined}`,
    );
    return finalized;
  }

  /** Process one page inside a single transaction (per-page, not per-run). */
  private async processPage(
    sellerId: string,
    runId: string,
    items: unknown[],
    seen: Set<string>,
    touched: Set<string>,
  ): Promise<PageOutcome> {
    return this.prisma.$transaction(async (tx) => {
      let created = 0;
      let updated = 0;
      let quarantined = 0;
      let hasUnidentifiableQuarantine = false;

      for (const raw of items) {
        const parsed = SellerProductSchema.safeParse(raw);
        if (!parsed.success) {
          const quarantinedExternalId = extractExternalId(raw);
          // A quarantined item is still an item the seller is OFFERING -- we
          // simply cannot trust its payload. Counting it as "seen" keeps the
          // existing offer active with its last-known-good data. Otherwise a
          // seller shipping a bad serializer would quarantine every item and
          // the deactivation step, seeing an empty `seen` set and no page
          // failure, would silently deactivate the seller's entire catalog.
          // When the payload doesn't even carry a usable externalId, there is
          // no offer to mark seen -- the caller must not run deactivation at
          // all this run, since it can no longer tell a real disappearance
          // from an offer that just happened to sit at this broken position.
          if (quarantinedExternalId) {
            seen.add(quarantinedExternalId);
          } else {
            hasUnidentifiableQuarantine = true;
          }
          await tx.quarantinedItem.create({
            data: {
              syncRunId: runId,
              sellerId,
              externalId: quarantinedExternalId,
              rawPayload: toJson(raw),
              validationErrors: toJson(parsed.error.issues),
            },
          });
          quarantined++;
          continue;
        }

        const item = parsed.data;
        seen.add(item.externalId);

        const existing = await tx.offer.findUnique({
          where: {
            sellerId_externalId: { sellerId, externalId: item.externalId },
          },
          select: { id: true, productId: true },
        });

        const productId = await this.resolveProductId(tx, item, existing);
        touched.add(productId);
        if (existing && existing.productId !== productId) {
          touched.add(existing.productId); // the old product may now be orphaned
        }

        const offerData = {
          name: item.name,
          description: item.description ?? null,
          categoryPath: item.categoryPath ?? null,
          priceMinorCents: item.price.priceMinorCents,
          currency: item.price.currency,
          stock: item.stock,
          sku: item.sku ?? null,
          gtin: item.gtin ?? null,
          images: item.images,
          isActive: true,
          lastSeenAt: new Date(),
          rawPayload: toJson(raw),
        };

        if (existing) {
          await tx.offer.update({
            where: { id: existing.id },
            data: { productId, ...offerData },
          });
          updated++;
        } else {
          await tx.offer.create({
            data: {
              sellerId,
              productId,
              externalId: item.externalId,
              ...offerData,
            },
          });
          created++;
        }
      }

      return { created, updated, quarantined, hasUnidentifiableQuarantine };
    });
  }

  /**
   * Step 6 — product resolution. A GTIN groups offers globally; a gtin-less
   * offer keeps its existing private product or gets a new one.
   */
  private async resolveProductId(
    tx: Prisma.TransactionClient,
    item: SellerProduct,
    existing: { productId: string } | null,
  ): Promise<string> {
    if (item.gtin) {
      const product = await tx.product.upsert({
        where: { gtin: item.gtin },
        create: {
          gtin: item.gtin,
          name: item.name,
          description: item.description ?? null,
          categoryPath: item.categoryPath ?? null,
          images: item.images,
        },
        // Never overwrite on update -- see the fill-in below.
        update: {},
        select: {
          id: true,
          description: true,
          categoryPath: true,
          images: true,
        },
      });

      // Metadata policy for a SHARED product: existing non-null values are
      // never overwritten, because every seller carrying this GTIN syncs on its
      // own schedule and last-writer-wins would make the product's name and
      // images flap on every cycle. But a field still empty is not a
      // preference, it is a gap -- so fill it from whichever seller is first to
      // supply it. `name` is excluded: it is required by the contract, so it is
      // never empty and there is nothing to fill.
      const fill: Prisma.ProductUpdateInput = {};
      if (product.description === null && item.description) {
        fill.description = item.description;
      }
      if (product.categoryPath === null && item.categoryPath) {
        fill.categoryPath = item.categoryPath;
      }
      if (product.images.length === 0 && item.images.length > 0) {
        fill.images = item.images;
      }
      if (Object.keys(fill).length > 0) {
        await tx.product.update({ where: { id: product.id }, data: fill });
      }
      return product.id;
    }
    if (existing) return existing.productId;
    const product = await tx.product.create({
      data: {
        gtin: null,
        name: item.name,
        description: item.description ?? null,
        categoryPath: item.categoryPath ?? null,
        images: item.images,
      },
      select: { id: true },
    });
    return product.id;
  }

  /**
   * Step 7 — deactivate offers not seen this run (never delete).
   *
   * The stale set is computed by loading the seller's active offers and
   * filtering against `seen` in memory rather than pushing `externalId notIn
   * [...]` to Postgres: a run may legitimately see 10,000 externalIds and that
   * list is a bind parameter each, uncomfortably close to the 65,535 statement
   * limit. The UPDATE is then keyed on primary keys and chunked.
   *
   * The read (which offers are currently active) and every chunked UPDATE are
   * wrapped in a single Prisma interactive transaction so the sequence is
   * internally consistent for THIS run -- no other statement can slip an
   * offer in between the read and the writes. This is defense-in-depth, not a
   * claim of eliminating every theoretical race: the per-seller advisory lock
   * in startRun() plus STALE_RUN_MS (sized to double the theoretical
   * worst-case run duration, see sync.constants.ts) already guarantee no
   * other process is legitimately touching this seller's offers while this
   * run is alive. The transaction exists so this method's own read-then-write
   * is atomic on top of that.
   */
  private async deactivateUnseen(
    sellerId: string,
    seen: Set<string>,
    touched: Set<string>,
    force: boolean,
  ): Promise<DeactivationOutcome> {
    return this.prisma.$transaction(
      async (tx) => {
        const active = await tx.offer.findMany({
          where: { sellerId, isActive: true },
          select: { id: true, externalId: true, productId: true },
        });
        // "Not seen anywhere in the whole run" -- the Set spans every page, so
        // this can never degrade into a per-chunk comparison.
        const stale = active.filter((o) => !seen.has(o.externalId));
        if (stale.length === 0) return { deactivated: 0 };

        const ratio = this.maxDeactivationRatio();
        const guardApplies =
          !force &&
          ratio < 1 &&
          active.length >= DEACTIVATION_GUARD_MIN_ACTIVE_OFFERS;
        if (guardApplies && stale.length > active.length * ratio) {
          // A seller can legitimately empty their catalog, but far more often
          // a wholesale disappearance is their backend answering from an
          // empty replica during a deploy. Deactivating is cheap to defer and
          // expensive to get wrong, so refuse and make it visible.
          const blockedReason = `mass-deactivation guard: ${stale.length} of ${active.length} active offers vanished (> ${Math.round(ratio * 100)}%); deactivation skipped, re-run with force=true to confirm`;
          this.logger.warn(`seller=${sellerId} ${blockedReason}`);
          return { deactivated: 0, blockedReason };
        }

        const ids = stale.map((o) => o.id);
        for (let i = 0; i < ids.length; i += this.deactivationChunkSize) {
          // Chunks stay independent UPDATE statements -- not a single
          // unchunked one -- for the same reason as before: Postgres's
          // 65,535 bind-parameter ceiling. They are now issued through `tx`
          // so they share the same transaction as the read above.
          await tx.offer.updateMany({
            where: {
              id: { in: ids.slice(i, i + this.deactivationChunkSize) },
            },
            data: { isActive: false },
          });
        }
        for (const o of stale) touched.add(o.productId);
        return { deactivated: stale.length };
      },
      // Prisma's default interactive-transaction timeout is 5s, sized for
      // ordinary request-response work, not a runaway-guard-sized batch. The
      // MAX_PAGES runaway guard caps a run at 10,000 items
      // (MAX_PAGES=200 * PAGE_LIMIT=50), so at DEACTIVATION_CHUNK_SIZE=5000
      // this method issues at most 2 chunked UPDATEs plus the initial read --
      // each an indexed, primary-key-batched statement that comfortably
      // finishes in well under a second even for 5,000 rows. 30s leaves
      // roughly a 15x margin over that expected worst case while still
      // failing fast (rather than hanging indefinitely) if something is
      // genuinely wrong.
      { timeout: 30_000 },
    );
  }

  /**
   * Step 8 — recompute offerCount / minPriceMinorCents / currency / hasStock
   * from the ACTIVE offers of every touched product. Cross-currency offers are
   * not converted: the currency is that of the cheapest offer, and the
   * inconsistency is logged.
   */
  private async recomputeProducts(touched: Set<string>): Promise<void> {
    for (const productId of touched) {
      const offers = await this.prisma.offer.findMany({
        where: { productId, isActive: true },
        select: { priceMinorCents: true, currency: true, stock: true },
      });

      if (offers.length === 0) {
        if (await this.tryDeleteOrphanedPrivateProduct(productId)) continue;
        await this.prisma.product.update({
          where: { id: productId },
          data: {
            offerCount: 0,
            minPriceMinorCents: null,
            currency: null,
            hasStock: false,
          },
        });
        continue;
      }

      const cheapest = offers.reduce((a, b) =>
        b.priceMinorCents < a.priceMinorCents ? b : a,
      );
      const currencies = new Set(offers.map((o) => o.currency));
      if (currencies.size > 1) {
        this.logger.warn(
          `product=${productId} has offers in multiple currencies [${[...currencies].join(', ')}]; using cheapest offer currency ${cheapest.currency} (no conversion)`,
        );
      }

      await this.prisma.product.update({
        where: { id: productId },
        data: {
          offerCount: offers.length,
          minPriceMinorCents: cheapest.priceMinorCents,
          currency: cheapest.currency,
          hasStock: offers.some((o) => o.stock > 0),
        },
      });
    }
  }

  /**
   * A gtin-less Product exists only as a private grouping for one seller's
   * offer. When that offer moves to a GTIN-shared product, the private one is
   * left behind with no offers at all and would accumulate forever.
   *
   * Deleting is only safe for a product that is BOTH gtin-less and referenced
   * by no offer whatsoever -- including inactive ones, which are kept on
   * purpose and whose FK is ON DELETE RESTRICT. A GTIN product is never
   * deleted: it is a shared identity that another seller may repopulate.
   *
   * Returns true when the product was deleted.
   */
  private async tryDeleteOrphanedPrivateProduct(
    productId: string,
  ): Promise<boolean> {
    const product = await this.prisma.product.findUnique({
      where: { id: productId },
      select: { gtin: true },
    });
    if (!product || product.gtin !== null) return false;

    // Counts ALL offers, active or not -- an inactive offer still holds the FK.
    const remaining = await this.prisma.offer.count({ where: { productId } });
    if (remaining > 0) return false;

    try {
      await this.prisma.product.delete({ where: { id: productId } });
      return true;
    } catch (err) {
      // A concurrent run may have attached an offer between the count and the
      // delete. Losing that race is harmless: fall back to zeroing the row.
      this.logger.warn(
        `product=${productId} orphan cleanup skipped: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return false;
    }
  }

  /** Finalize status. */
  private finalStatus(
    pageFailed: boolean,
    processed: number,
    quarantined: number,
    enumerationComplete: boolean,
    deactivationBlocked: boolean,
  ): SyncStatus {
    if (pageFailed && processed === 0) return 'FAILED';
    if (
      pageFailed ||
      quarantined > 0 ||
      !enumerationComplete ||
      deactivationBlocked
    ) {
      return 'PARTIAL';
    }
    return 'SUCCESS';
  }
}

function toJson(value: unknown): Prisma.InputJsonValue {
  return value as Prisma.InputJsonValue;
}

function extractExternalId(raw: unknown): string | null {
  if (raw && typeof raw === 'object' && 'externalId' in raw) {
    const value = (raw as Record<string, unknown>).externalId;
    return typeof value === 'string' ? value : null;
  }
  return null;
}
