/**
 * Response shapes for the seller admin API.
 *
 * `apiKey` is write-only. It is omitted STRUCTURALLY here — these types have
 * no apiKey field, mirroring how the user mapper drops `passwordHash`.
 */

export type CircuitState = 'CLOSED' | 'OPEN' | 'HALF_OPEN';

export type SyncStatus =
  | 'IN_PROGRESS'
  | 'SUCCESS'
  | 'PARTIAL'
  | 'FAILED'
  | 'SKIPPED';

export interface SellerHealthView {
  circuitState: CircuitState;
  consecutiveFailures: number;
  openedAt: Date | null;
  lastSuccessAt: Date | null;
  lastFailureAt: Date | null;
  lastError: string | null;
}

export interface SyncRunView {
  id: string;
  status: SyncStatus;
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

export interface SellerListItem {
  id: string;
  name: string;
  baseUrl: string;
  enabled: boolean;
  circuitState: CircuitState;
  consecutiveFailures: number;
  lastSuccessAt: Date | null;
  offerCount: number;
  lastSyncRun: SyncRunView | null;
}

export interface SellerDetail {
  id: string;
  name: string;
  baseUrl: string;
  enabled: boolean;
  createdAt: Date;
  updatedAt: Date;
  health: SellerHealthView | null;
  recentSyncRuns: SyncRunView[];
}

/** Minimal seller identity, always safe to return (no apiKey). */
export interface SellerSummary {
  id: string;
  name: string;
  baseUrl: string;
  enabled: boolean;
  createdAt: Date;
  updatedAt: Date;
}
