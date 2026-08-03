import { z } from 'zod';

export const PRODUCT_SORTS = [
  'price_asc',
  'price_desc',
  'newest',
  'name_asc',
] as const;

export type ProductSort = (typeof PRODUCT_SORTS)[number];

/**
 * Query schema for GET /products.
 *
 * Query params arrive as strings; we coerce and REJECT anything invalid
 * (the global ZodValidationPipe turns a rejection into HTTP 400). We never
 * silently clamp out-of-range values.
 */
export const listProductsSchema = z
  .object({
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20),
    category: z.string().min(1).optional(),
    minPrice: z.coerce.number().int().optional(),
    maxPrice: z.coerce.number().int().optional(),
    inStock: z.stringbool().optional(),
    sort: z.enum(PRODUCT_SORTS).default('newest'),
  })
  .meta({ id: 'ListProductsQuery' });

export type ListProductsQuery = z.infer<typeof listProductsSchema>;
