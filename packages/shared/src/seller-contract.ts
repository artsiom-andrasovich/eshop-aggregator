import { z } from 'zod';

/**
 * The seller integration contract.
 *
 * This is the single source of truth shared by the mock seller (which
 * implements it) and the sync engine (which consumes it). Defined once in zod;
 * TypeScript types are derived via `z.infer` — never hand-write parallel
 * interfaces.
 *
 * Design notes:
 * - Money is an integer count of minor units plus an explicit currency, never a
 *   float. Floating-point arithmetic on money produces wrong totals.
 * - `externalId` is the seller's own identifier; it is what turns a repeated
 *   sync into an update instead of a duplicate insert.
 * - `gtin` is the barcode: globally unique per physical product and the ONLY
 *   duplicate-matching signal. No fuzzy name matching anywhere.
 * - Most fields are `nullish()` because real seller implementations written by
 *   other teams will omit them; the contract tolerates absence rather than
 *   rejecting the whole record.
 *
 * Written in zod v4 idioms (`z.url()`, `z.iso.datetime()`); the deprecated
 * `z.string().url()` / `z.string().datetime()` forms carry identical runtime
 * semantics.
 */

export const CurrencySchema = z.enum(['PLN', 'EUR', 'USD']);

export const SellerPriceSchema = z.object({
  priceMinorCents: z.number().int().nonnegative(),
  currency: CurrencySchema,
});

export const SellerProductSchema = z.object({
  externalId: z.string().min(1), // stable ID in the seller's own system
  name: z.string().min(1),
  description: z.string().nullish(),
  categoryPath: z.string().nullish(), // "Electronics > Phones"
  price: SellerPriceSchema,
  stock: z.number().int().nonnegative(),
  sku: z.string().nullish(),
  gtin: z.string().nullish(), // barcode; the ONLY duplicate-matching key
  images: z.array(z.url()).default([]),
  updatedAt: z.iso.datetime().nullish(),
});

export const SellerProductPageSchema = z.object({
  items: z.array(SellerProductSchema),
  total: z.number().int().nonnegative(),
});

export type Currency = z.infer<typeof CurrencySchema>;
export type SellerPrice = z.infer<typeof SellerPriceSchema>;
export type SellerProduct = z.infer<typeof SellerProductSchema>;
export type SellerProductPage = z.infer<typeof SellerProductPageSchema>;
