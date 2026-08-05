import type { Offer, Seller, SellerHealth, SyncRun } from '@prisma/client';
import type {
  SellerDetail,
  SellerHealthView,
  SellerListItem,
  SellerSummary,
  SyncRunView,
} from '@eshop/shared';

export type {
  SellerDetail,
  SellerHealthView,
  SellerListItem,
  SellerSummary,
  SyncRunView,
} from '@eshop/shared';

/**
 * Mappers from Prisma models to the shared seller admin API response shapes.
 *
 * `apiKey` is write-only: these mappers never read `seller.apiKey`, so it is
 * impossible for a secret to leak through a response, mirroring how the user
 * mapper drops `passwordHash`.
 */

export const toSyncRunView = (run: SyncRun): SyncRunView => ({
  id: run.id,
  status: run.status,
  startedAt: run.startedAt,
  finishedAt: run.finishedAt,
  pagesFetched: run.pagesFetched,
  processed: run.processed,
  created: run.created,
  updated: run.updated,
  deactivated: run.deactivated,
  quarantined: run.quarantined,
  error: run.error,
});

const toHealthView = (health: SellerHealth): SellerHealthView => ({
  circuitState: health.circuitState,
  consecutiveFailures: health.consecutiveFailures,
  openedAt: health.openedAt,
  lastSuccessAt: health.lastSuccessAt,
  lastFailureAt: health.lastFailureAt,
  lastError: health.lastError,
});

export const toSellerSummary = (seller: Seller): SellerSummary => ({
  id: seller.id,
  name: seller.name,
  baseUrl: seller.baseUrl,
  enabled: seller.enabled,
  createdAt: seller.createdAt,
  updatedAt: seller.updatedAt,
});

export const toSellerListItem = (
  seller: Seller & {
    health: SellerHealth | null;
    syncRuns: SyncRun[];
  },
  offerCount: number,
): SellerListItem => ({
  id: seller.id,
  name: seller.name,
  baseUrl: seller.baseUrl,
  enabled: seller.enabled,
  circuitState: seller.health?.circuitState ?? 'CLOSED',
  consecutiveFailures: seller.health?.consecutiveFailures ?? 0,
  lastSuccessAt: seller.health?.lastSuccessAt ?? null,
  offerCount,
  lastSyncRun: seller.syncRuns[0] ? toSyncRunView(seller.syncRuns[0]) : null,
});

export const toSellerDetail = (
  seller: Seller & {
    health: SellerHealth | null;
    syncRuns: SyncRun[];
  },
): SellerDetail => ({
  id: seller.id,
  name: seller.name,
  baseUrl: seller.baseUrl,
  enabled: seller.enabled,
  createdAt: seller.createdAt,
  updatedAt: seller.updatedAt,
  health: seller.health ? toHealthView(seller.health) : null,
  recentSyncRuns: seller.syncRuns.map(toSyncRunView),
});

// Re-exported so tests can reference the offer type without importing prisma.
export type { Offer };
