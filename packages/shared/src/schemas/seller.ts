import { z } from 'zod';

/**
 * A seller baseUrl: a syntactically valid ABSOLUTE http(s) URL, with any
 * trailing slash(es) stripped before storage so that `http://x:4001` and
 * `http://x:4001/` normalize to the same value and collide on the DB unique
 * index.
 */
export const sellerBaseUrlSchema = z
  .string()
  .trim()
  .refine(
    (value) => {
      let parsed: URL;
      try {
        parsed = new URL(value);
      } catch {
        return false;
      }
      return parsed.protocol === 'http:' || parsed.protocol === 'https:';
    },
    { message: 'baseUrl must be an absolute http(s) URL' },
  )
  .transform((value) => value.replace(/\/+$/, ''));

export const createSellerSchema = z.object({
  name: z.string().trim().min(1).max(200),
  baseUrl: sellerBaseUrlSchema,
  apiKey: z.string().min(1).nullish(),
  enabled: z.boolean().optional(),
});

export type CreateSellerInput = z.infer<typeof createSellerSchema>;

/**
 * baseUrl is intentionally immutable: a seller's identity is its endpoint.
 * Only name / apiKey / enabled may be patched. apiKey may be set to a new
 * value or cleared (null); it never appears in a response.
 */
export const updateSellerSchema = z
  .object({
    name: z.string().trim().min(1).max(200).optional(),
    apiKey: z.string().min(1).nullable().optional(),
    enabled: z.boolean().optional(),
  })
  .refine((data) => Object.keys(data).length > 0, {
    message: 'At least one field must be provided',
  });

export type UpdateSellerInput = z.infer<typeof updateSellerSchema>;
