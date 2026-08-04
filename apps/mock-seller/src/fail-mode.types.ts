/**
 * Fault-injection mode vocabulary. Kept in a dependency-free leaf module so
 * both config.ts and the FailModeService can import it without forming an
 * import cycle (config <-> fail-mode).
 */
export const FAIL_MODES = [
  'none',
  '500',
  '503',
  'timeout',
  'slow',
  'malformed',
  'invalid-schema',
  'partial',
  'flaky',
] as const;

export type FailMode = (typeof FAIL_MODES)[number];

export function isFailMode(value: string): value is FailMode {
  return (FAIL_MODES as readonly string[]).includes(value);
}
