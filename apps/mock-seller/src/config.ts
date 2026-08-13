/**
 * All runtime configuration for a mock-seller instance is derived from
 * environment variables. Each instance (A/B/C) is the SAME image with a
 * different env — that is what produces the deliberate GTIN overlap between
 * sellers that the sync engine's de-duplication is tested against.
 */
import { FAIL_MODES, FailMode, isFailMode } from './fail-mode.types';

export interface SellerConfig {
  sellerId: string;
  sliceStart: number;
  sliceSize: number;
  port: number;
  failMode: FailMode;
  flakyFailures: number;
}

function intFromEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) {
    throw new Error(`Invalid ${name}=${raw}: expected a non-negative integer`);
  }
  return n;
}

export function loadConfig(): SellerConfig {
  const failRaw = (process.env.FAIL_MODE ?? 'none').trim();
  if (!isFailMode(failRaw)) {
    throw new Error(
      `Invalid FAIL_MODE=${failRaw}: expected one of ${FAIL_MODES.join(', ')}`,
    );
  }
  return {
    sellerId: (process.env.SELLER_ID ?? 'mock-seller').trim(),
    sliceStart: intFromEnv('SELLER_SLICE_START', 0),
    sliceSize: intFromEnv('SELLER_SLICE_SIZE', 100),
    port: intFromEnv('PORT', 4001),
    failMode: failRaw,
    flakyFailures: intFromEnv('FLAKY_FAILURES', 2),
  };
}

export const SELLER_CONFIG = Symbol('SELLER_CONFIG');
