import {
  MAX_PAGE_FETCH_DURATION_MS,
  REQUEST_TIMEOUT_MS,
} from './seller-api.client';

/**
 * Tuning constants for one synchronization run.
 *
 * They live here rather than in `sync.service.ts` because the circuit breaker
 * needs the same run-duration bounds to tell a slow probe from a lost one, and
 * importing them from the service would close an import cycle (the service
 * already imports the breaker).
 */

export const PAGE_LIMIT = 50;

/** Runaway guard: at most 200 pages x 50 items = 10,000 items per run. */
export const MAX_PAGES = 200;

/**
 * Wall-clock budget for a single run: one full request timeout per page.
 *
 * A healthy page answers in a fraction of the 5s timeout, so a healthy 10,000
 * item catalog completes in a few minutes and cannot come near this. It only
 * fires when nearly every page is burning its timeout and retries -- the case
 * where the run would otherwise approach its ~52min worst case (200 pages x
 * 3 attempts x 5s) and start colliding with the hourly cron.
 */
export const RUN_BUDGET_MS = MAX_PAGES * REQUEST_TIMEOUT_MS; // ~16.7min

/**
 * After this long an IN_PROGRESS run is considered abandoned (the process died
 * mid-run) and is reclaimed so the seller is not blocked forever. Derived from
 * the theoretical worst case -- every page burning every attempt and every
 * backoff -- times two for database work, so a run that is genuinely still
 * alive can never be reclaimed.
 */
export const STALE_RUN_MS = 2 * MAX_PAGES * MAX_PAGE_FETCH_DURATION_MS;

/**
 * Below this many active offers the mass-deactivation guard is not applied:
 * on a tiny catalog "more than half vanished" is ordinary churn (3 of 4 offers
 * sold out is not a seller outage), and blocking it would be pure noise.
 */
export const DEACTIVATION_GUARD_MIN_ACTIVE_OFFERS = 10;

/**
 * Offers are deactivated in id-keyed batches of this size. Postgres caps a
 * statement at 65,535 bind parameters and a run can legitimately touch 10,000
 * offers, so the list is chunked rather than sent as one statement.
 */
export const DEACTIVATION_CHUNK_SIZE = 5000;
