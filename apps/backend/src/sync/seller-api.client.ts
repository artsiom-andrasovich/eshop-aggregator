import { Injectable, Logger } from '@nestjs/common';
import type { Seller } from '@prisma/client';
import { z } from 'zod';

export const REQUEST_TIMEOUT_MS = 5000;
const MAX_ATTEMPTS = 3;
/**
 * Backoff base. With MAX_ATTEMPTS = 3 there are only TWO gaps between the three
 * attempts, so the actual sleeps are 200ms and 400ms (+/-20% jitter). A third
 * gap of 800ms would only ever exist with a 4th attempt, and 3 attempts x a 5s
 * timeout is already ~15s per page.
 */
const BASE_BACKOFF_MS = 200;
const JITTER_RATIO = 0.2; // +/-20%

/**
 * Worst-case wall-clock cost of one `fetchPage` call: every attempt burns the
 * full timeout and every gap its jittered maximum. Exported so the sync engine
 * can derive a safe upper bound for how long a run can legitimately take.
 */
export const MAX_PAGE_FETCH_DURATION_MS =
  MAX_ATTEMPTS * REQUEST_TIMEOUT_MS +
  // gaps between attempts: 200ms + 400ms, each up to +20%
  (1 + JITTER_RATIO) *
    Array.from(
      { length: MAX_ATTEMPTS - 1 },
      (_, i) => BASE_BACKOFF_MS * 2 ** i,
    ).reduce((a, b) => a + b, 0);

/**
 * The page envelope is validated strictly, but the individual items are kept
 * RAW (`unknown`) and validated per-item downstream by the sync engine. If we
 * validated every item here with `SellerProductSchema`, a single malformed
 * record would fail the whole page and defeat quarantine (which must isolate
 * one bad item and still import the good ones).
 */
const PageEnvelopeSchema = z.object({
  items: z.array(z.unknown()),
  total: z.number().int().nonnegative(),
});

export interface RawSellerPage {
  items: unknown[];
  total: number;
}

/** A page-level failure. `retryable` drives the retry policy. */
export class PageFetchError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
    readonly httpStatus: number | null = null,
  ) {
    super(message);
    this.name = 'PageFetchError';
  }
}

/**
 * Thin HTTP client for the seller contract. All external-API ugliness lives
 * here: timeouts, retries with jittered backoff, and envelope parsing.
 */
@Injectable()
export class SellerApiClient {
  private readonly logger = new Logger(SellerApiClient.name);

  async fetchPage(
    seller: Seller,
    page: number,
    limit: number,
  ): Promise<RawSellerPage> {
    let lastError: PageFetchError | null = null;

    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      const startedAt = Date.now();
      try {
        const result = await this.attempt(seller, page, limit);
        this.logger.log(
          `seller=${seller.id} page=${page} attempt=${attempt} outcome=success elapsedMs=${Date.now() - startedAt}`,
        );
        return result;
      } catch (err) {
        const error =
          err instanceof PageFetchError
            ? err
            : new PageFetchError(
                err instanceof Error ? err.message : String(err),
                true, // unknown throwable (e.g. network error) is retryable
              );
        lastError = error;
        this.logger.warn(
          `seller=${seller.id} page=${page} attempt=${attempt} outcome=failure retryable=${error.retryable} httpStatus=${error.httpStatus ?? '-'} elapsedMs=${Date.now() - startedAt} error="${error.message}"`,
        );
        if (!error.retryable || attempt === MAX_ATTEMPTS) break;
        await this.delay(this.backoffMs(attempt));
      }
    }

    throw lastError ?? new PageFetchError('unknown page fetch failure', false);
  }

  private async attempt(
    seller: Seller,
    page: number,
    limit: number,
  ): Promise<RawSellerPage> {
    const url = `${seller.baseUrl}/products?page=${page}&limit=${limit}`;
    const headers: Record<string, string> = {};
    if (seller.apiKey) headers['X-API-Key'] = seller.apiKey;

    let response: Response;
    try {
      response = await fetch(url, {
        headers,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      // Network error or AbortSignal timeout -> retryable.
      const message = isAbortLike(err)
        ? `request timed out after ${REQUEST_TIMEOUT_MS}ms`
        : err instanceof Error
          ? err.message
          : 'network error';
      throw new PageFetchError(message, true);
    }

    if (response.status >= 500) {
      throw new PageFetchError(
        `HTTP ${response.status}`,
        true,
        response.status,
      );
    }
    if (response.status >= 400) {
      // 4xx is a deterministic answer; retrying wastes time to reach the same result.
      throw new PageFetchError(
        `HTTP ${response.status}`,
        false,
        response.status,
      );
    }

    let body: unknown;
    try {
      body = await response.json();
    } catch (err) {
      // The timeout signal aborts the response BODY stream too, so a seller
      // that sends headers quickly and then stalls surfaces here, not in the
      // fetch() catch above. That is a transport failure and must stay
      // retryable -- classifying it as malformed JSON would burn the page on
      // the first attempt.
      if (isAbortLike(err)) {
        throw new PageFetchError(
          `request timed out after ${REQUEST_TIMEOUT_MS}ms`,
          true,
        );
      }
      // Malformed body is a page-level failure, not retryable.
      throw new PageFetchError('response body is not valid JSON', false);
    }

    const parsed = PageEnvelopeSchema.safeParse(body);
    if (!parsed.success) {
      throw new PageFetchError('page envelope failed schema validation', false);
    }

    return { items: parsed.data.items, total: parsed.data.total };
  }

  /**
   * Gap after the given attempt: 200ms after attempt 1, 400ms after attempt 2,
   * each with +/-20% jitter. With MAX_ATTEMPTS = 3 those are the only two gaps
   * that ever elapse.
   */
  private backoffMs(attempt: number): number {
    const base = BASE_BACKOFF_MS * 2 ** (attempt - 1);
    const jitter = base * JITTER_RATIO * (Math.random() * 2 - 1);
    return Math.max(0, Math.round(base + jitter));
  }

  private delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}

/**
 * True for an AbortSignal timeout/abort, including the forms undici wraps in a
 * TypeError with the DOMException hanging off `cause`.
 */
function isAbortLike(err: unknown): boolean {
  let current: unknown = err;
  for (let depth = 0; current instanceof Error && depth < 5; depth++) {
    if (current.name === 'TimeoutError' || current.name === 'AbortError') {
      return true;
    }
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}
