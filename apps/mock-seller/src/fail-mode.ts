import { Inject, Injectable } from '@nestjs/common';
import { SELLER_CONFIG } from './config';
import type { SellerConfig } from './config';
import { FAIL_MODES, FailMode, isFailMode } from './fail-mode.types';

export { FAIL_MODES, isFailMode };
export type { FailMode };

/**
 * Holds the CURRENT fail mode (seeded from FAIL_MODE env, mutable at runtime
 * via POST /admin/fail-mode) plus the flaky-request counter.
 */
@Injectable()
export class FailModeService {
  private mode: FailMode;
  private readonly flakyFailures: number;
  /**
   * ONE counter PER ENDPOINT, deliberately: `flaky` fails the first N
   * *requests to that endpoint*, not the first N requests to the seller as a
   * whole. A shared counter meant traffic to `/products` could exhaust (or
   * partially spend) the failure budget that a test was relying on to probe
   * `/products/:externalId` (or vice versa), so resilience tests against one
   * endpoint were affected by unrelated prior traffic to the other. Each
   * endpoint now gets its own independent N-failure window, keyed by the
   * `FlakyEndpoint` the caller passes to `shouldFlakyFail`.
   */
  private readonly flakyCounters: Record<FlakyEndpoint, number> = {
    list: 0,
    detail: 0,
  };

  constructor(@Inject(SELLER_CONFIG) config: SellerConfig) {
    this.mode = config.failMode;
    this.flakyFailures = config.flakyFailures;
  }

  getMode(): FailMode {
    return this.mode;
  }

  setMode(mode: FailMode): void {
    this.mode = mode;
    // A fresh policy resets BOTH endpoints' flaky windows so behaviour is
    // predictable regardless of which endpoint saw traffic before the reset.
    this.flakyCounters.list = 0;
    this.flakyCounters.detail = 0;
  }

  getFlakyFailures(): number {
    return this.flakyFailures;
  }

  /**
   * Resolve the mode for a single request. A per-request `?fail=` override wins
   * over the runtime mode; returns null when the value is not a known mode so
   * the caller can answer 400.
   *
   * An EMPTY override (`?fail=`) counts as absent, not as an unknown mode:
   * a URL builder that appends an unset parameter would otherwise turn every
   * request into a 400 that looks like a fault-injection failure.
   */
  resolve(override?: string): FailMode | null {
    if (override === undefined || override === '') return this.mode;
    return isFailMode(override) ? override : null;
  }

  /**
   * Flaky decision for a single endpoint: fail the first N requests to THAT
   * endpoint, then succeed and reset its counter so the next window fails
   * again. `/products` and `/products/:externalId` each track their own
   * window independently.
   */
  shouldFlakyFail(endpoint: FlakyEndpoint): boolean {
    if (this.flakyCounters[endpoint] < this.flakyFailures) {
      this.flakyCounters[endpoint] += 1;
      return true;
    }
    this.flakyCounters[endpoint] = 0;
    return false;
  }
}

/** Identifies which endpoint's independent flaky-failure window to use. */
export type FlakyEndpoint = 'list' | 'detail';
