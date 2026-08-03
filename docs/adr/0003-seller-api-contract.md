# ADR 0003 — Seller API Contract

Status: Accepted
Date: 2026-08-03

## Context

Every seller integrates by implementing one small HTTP contract. The mock
sellers (`apps/mock-seller`) implement it; the sync engine
(`apps/backend/src/sync`) consumes it. To keep the two sides from drifting, the
contract is defined **once** in zod in `packages/shared/src/seller-contract.ts`
and the TypeScript types are derived with `z.infer` — we never hand-write a
parallel `interface`. The same schema is the runtime validator on the consumer
side: incoming items are parsed with `SellerProductSchema`, and a page envelope
with `SellerProductPageSchema`.

## Decision

### The contract

A seller exposes `GET {baseUrl}/products?page={n}&limit={m}` returning a
**page envelope**:

```ts
SellerProductPage = {
  items: SellerProduct[];
  total: number;            // int >= 0, the full catalog size (not the page size)
}
```

Each `SellerProduct`:

| Field         | Type                                  | Required | Notes |
|---------------|---------------------------------------|----------|-------|
| `externalId`  | `string` (min length 1)               | **yes**  | The seller's own stable ID for the item. Offer identity is `(sellerId, externalId)`. |
| `name`        | `string` (min length 1)               | **yes**  | |
| `description` | `string \| null \| undefined`         | no       | `nullish()` |
| `categoryPath`| `string \| null \| undefined`         | no       | e.g. `"Electronics > Phones"` |
| `price`       | `SellerPrice`                         | **yes**  | see below |
| `stock`       | `number` (int, `>= 0`)                | **yes**  | |
| `sku`         | `string \| null \| undefined`         | no       | `nullish()` |
| `gtin`        | `string \| null \| undefined`         | no       | Barcode. The ONLY duplicate-matching key. |
| `images`      | `string[]` (each a URL)               | no       | Defaults to `[]` when omitted. |
| `updatedAt`   | ISO-8601 datetime string `\| null \| undefined` | no | `nullish()` |

`SellerPrice`:

```ts
SellerPrice = {
  priceMinorCents: number;   // int >= 0; 2499 === 24.99
  currency: 'PLN' | 'EUR' | 'USD';
}
```

Notes on idioms: the schema is written in zod v4 (`z.url()`,
`z.iso.datetime()`, `z.enum([...])`). `images` uses `.default([])`, so a missing
`images` becomes an empty array rather than `undefined`.

### Money is integer minor units + explicit currency

Price is **never** a float. It is an integer count of the currency's minor unit
(`priceMinorCents`, e.g. `2499` for 24.99) plus an explicit `currency` enum.

Floating-point cannot represent most decimal money values exactly, so float
arithmetic silently accumulates rounding error — `0.1 + 0.2 !== 0.3` — and
produces wrong totals and wrong "cheapest offer" comparisons. Integer minor
units are exact and safe to sum, compare, and sort, which is exactly what the
sync engine (`minPriceMinorCents`) and the storefront do. Bundling the currency
with the amount forces every price to carry its unit, so no code can compare two
amounts without noticing they are in different currencies. (The system does not
convert between currencies — see ADR 0002.)

### `externalId` is required

`externalId` is the one field a seller must always supply. It is the seller's
own identifier for the item and is what makes a repeated sync an **update**
instead of a duplicate insert: offer identity is the unique pair
`(sellerId, externalId)` (`@@unique([sellerId, externalId])` on `Offer`). Without
a stable per-item key we could not tell "the same offer, re-fetched" from "a new
offer", and every sync would duplicate the catalog. `name`, `price.*`, and
`stock` are also required because an offer with no name, no price, or no stock
level is not a usable listing.

### Most other fields are optional / nullish

`description`, `categoryPath`, `sku`, `gtin`, `images`, and `updatedAt` are
optional (`nullish()` or defaulted). Real seller implementations are written by
other teams and **will** omit fields. The contract's job is to accept a usable
record and quarantine an unusable one — not to reject an otherwise-fine product
because it lacks a `description`. Making the non-essential fields tolerant of
absence keeps one seller's incomplete data from blocking its whole catalog. Note
that a missing `gtin` is fully supported: such an offer becomes a private,
gtin-less product (ADR 0002).

Validation is strict where it matters and lenient where it does not: an item
that violates the schema (missing `externalId`, a non-integer `priceMinorCents`,
negative `stock`, an unknown `currency`) is **quarantined** — written to
`QuarantinedItem` with its raw payload and the zod issues — and the rest of the
page still imports. See ADR 0002 and the sync runbook.

## Extending the contract without breaking existing sellers

The contract is a shared boundary with independently-deployed implementers on
both sides, so it evolves under an **additive-only** discipline:

1. **Add only optional fields.** A new field must be `optional()`/`nullish()` or
   carry a `.default(...)`. Never add a required field and never tighten an
   existing field (e.g. do not make a `nullish()` field required, and do not add
   a stricter regex to an existing one) — that would retroactively invalidate
   every seller already in production and quarantine their catalogs.

2. **Tolerate absence.** Consumers must treat a new field as possibly-missing
   for as long as any seller might not send it. The sync engine already does
   this with `?? null` fallbacks when mapping to `Offer`.

3. **Version by adding, not by breaking.** A new capability is expressed as new
   optional fields that old sellers simply don't send and old consumers simply
   ignore. If a genuinely incompatible change is ever unavoidable, it belongs at
   a new versioned path (e.g. `/v2/products`) that sellers opt into, leaving the
   existing contract untouched — not as an in-place mutation of this schema.

Because the schema is the single source of truth (types are `z.infer`red from
it and it is the runtime validator), an additive change propagates to both sides
automatically and cannot desync the mock from the engine.
