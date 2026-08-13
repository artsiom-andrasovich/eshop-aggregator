import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';

export const syncHistoryQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

export type SyncHistoryQuery = z.infer<typeof syncHistoryQuerySchema>;

export class SyncHistoryQueryDto extends createZodDto(syncHistoryQuerySchema) {}

/**
 * `force=true` bypasses the mass-deactivation guard for a single run. An enum
 * rather than a coerced boolean: `z.coerce.boolean('false')` is `true`, which
 * would silently arm the bypass for anyone passing `?force=false`.
 */
export const syncTriggerQuerySchema = z.object({
  force: z.enum(['true', 'false']).default('false'),
});

export type SyncTriggerQuery = z.infer<typeof syncTriggerQuerySchema>;

export class SyncTriggerQueryDto extends createZodDto(syncTriggerQuerySchema) {}
