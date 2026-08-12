# Catalog API (public, read-only)

For the storefront frontend. These three endpoints are `@Public()` — no auth
header required. All paths are under the global prefix **`/api`**. Source:
`apps/backend/src/catalog/`.

Money is always an **integer number of minor units** (`priceMinorCents`), paired
with a `currency` (`"PLN" | "EUR" | "USD"`). `2499` means 24.99. Never divide by
100 with floats before you have to; format at the edge (see the worked example).

Only products that have **at least one active offer** are ever returned. A
product's `minPriceMinorCents` / `currency` / `hasStock` / `offerCount` are
precomputed from its active offers.

---

## GET `/api/products` — list

Paginated, filterable, sortable list of products.

### Query parameters

| Param      | Type    | Default    | Bounds / values | Notes |
|------------|---------|------------|-----------------|-------|
| `page`     | int     | `1`        | `>= 1`          | 1-based page number. |
| `limit`    | int     | `20`       | `1 … 100`       | Page size. |
| `category` | string  | (none)     | non-empty       | Exact match on `categoryPath` (e.g. `"Electronics > Phones"`). |
| `minPrice` | int     | (none)     | integer         | Minor units; matches products whose `minPriceMinorCents >= minPrice`. |
| `maxPrice` | int     | (none)     | integer         | Minor units; matches products whose `minPriceMinorCents <= maxPrice`. |
| `inStock`  | boolean | (none)     | `true`/`false`  | Parsed as a boolean string; `true` keeps only in-stock products. |
| `sort`     | enum    | `newest`   | `price_asc` \| `price_desc` \| `newest` \| `name_asc` | See below. |

Sort semantics:

- `price_asc` / `price_desc` — by `minPriceMinorCents`, **nulls last** in both
  directions.
- `name_asc` — by `name` ascending.
- `newest` (default) — by creation time, newest first.

**Out-of-range values are rejected, not clamped.** `limit=0`, `limit=101`,
`page=0`, a non-integer number, an unknown `sort`, or an empty `category`
produce **HTTP 400** (the error envelope below). Filtering runs against the
denormalized product columns, so it is a plain indexed query.

### Response `200` — `ProductListResult`

```json
{
  "items": [
    {
      "id": "3f1a...uuid",
      "gtin": "4000000000012",
      "name": "Aurora Wireless Headphones",
      "categoryPath": "Electronics > Audio",
      "images": ["https://.../a.jpg", "https://.../b.jpg"],
      "offerCount": 3,
      "minPriceMinorCents": 12999,
      "currency": "PLN",
      "hasStock": true
    }
  ],
  "page": 1,
  "limit": 20,
  "total": 137,
  "totalPages": 7
}
```

List items do **not** include `description` or the offers array — fetch the
detail endpoint for those. `gtin`, `minPriceMinorCents`, and `currency` are
`null` for a gtin-less or offerless edge case; guard for null when formatting.

---

## GET `/api/products/:id` — detail

One product with **all its active offers, cheapest first**.

- `:id` is a product UUID. A malformed or unknown id returns **HTTP 404**
  (a bad UUID is treated the same as a missing product — never a 500).
- Offers are ordered by `priceMinorCents` ascending, so `offers[0]` is the
  cheapest active offer. `rawPayload` is never exposed.

### Response `200` — `ProductDetail`

```json
{
  "id": "3f1a...uuid",
  "gtin": "4000000000012",
  "name": "Aurora Wireless Headphones",
  "description": "Over-ear, 40h battery.",
  "categoryPath": "Electronics > Audio",
  "images": ["https://.../a.jpg"],
  "offerCount": 3,
  "minPriceMinorCents": 12999,
  "currency": "PLN",
  "hasStock": true,
  "offers": [
    {
      "sellerId": "aaaa...uuid",
      "sellerName": "Mock Seller A",
      "priceMinorCents": 12999,
      "currency": "PLN",
      "stock": 14,
      "isActive": true,
      "lastSeenAt": "2026-08-03T09:00:00.000Z"
    },
    {
      "sellerId": "bbbb...uuid",
      "sellerName": "Mock Seller B",
      "priceMinorCents": 13499,
      "currency": "PLN",
      "stock": 0,
      "isActive": true,
      "lastSeenAt": "2026-08-03T09:00:05.000Z"
    }
  ]
}
```

Note: offers may carry **different currencies** (the backend does not convert).
If you compare or badge "cheapest", compare within a currency and show the unit;
do not assume every offer is in `product.currency`.

---

## GET `/api/categories` — category facets

Distinct category paths (of visible products) with counts, sorted by path.

### Response `200`

```json
[
  { "categoryPath": "Electronics > Audio", "count": 42 },
  { "categoryPath": "Electronics > Phones", "count": 18 }
]
```

Products with a null `categoryPath` are excluded. Use the `categoryPath` value
directly as the `category` query param on `/api/products`.

---

## Pagination contract

Every list endpoint returns the same four fields alongside `items`:

- `page` — the page you requested (echoed back).
- `limit` — the page size in effect.
- `total` — the **real database count** of all matching rows, not
  `items.length`.
- `totalPages` — `ceil(total / limit)`.

To render a pager: you are on `page` of `totalPages`; there is a next page while
`page < totalPages`. `items` may be shorter than `limit` on the last page.

---

## Error envelope

Every error (from any endpoint, public or admin) is this exact shape:

```json
{
  "statusCode": 400,
  "message": ["limit: Too big: expected number to be <=100"],
  "error": "Bad Request",
  "path": "/api/products?limit=500",
  "timestamp": "2026-08-03T09:12:33.101Z"
}
```

- `statusCode` — HTTP status (also the response status).
- `message` — a string **or an array of strings**. Validation failures come back
  as an array, one entry per offending field, formatted `path: reason` (nested
  paths are dot-joined, e.g. `items.0.quantity: Required`). Render defensively:
  `Array.isArray(message) ? message.join(...) : message`.
- `error` — short reason phrase, always present, derived from the status:
  `"Bad Request"`, `"Unauthorized"`, `"Not Found"`, `"Conflict"`,
  `"Internal Server Error"`.
- `path` — the request URL.
- `timestamp` — ISO-8601.

A non-500 `error` never says `"Internal Server Error"`: the phrase tracks the
status, so a `401` reads `"Unauthorized"` and a validation `400` reads
`"Bad Request"`.

Statuses you will see from the catalog API: **400** (invalid query params),
**404** (unknown/malformed product id). There is no auth on these endpoints, so
no 401/403.

---

## Worked example — price comparison from a detail response

Given a `GET /api/products/:id` response, `offers` is already sorted
cheapest-first, so `offers[0]` is the best price. Format minor units to a
currency string at render time:

```ts
type Offer = {
  sellerId: string;
  sellerName: string;
  priceMinorCents: number;
  currency: 'PLN' | 'EUR' | 'USD';
  stock: number;
  isActive: boolean;
  lastSeenAt: string;
};

function formatMoney(minor: number, currency: string): string {
  return new Intl.NumberFormat('en', {
    style: 'currency',
    currency,
  }).format(minor / 100); // integer minor units -> decimal, only at the edge
}

function renderComparison(product: {
  name: string;
  minPriceMinorCents: number | null;
  currency: string | null;
  offers: Offer[];
}) {
  const best = product.offers[0]; // cheapest active offer (server-sorted)

  console.log(product.name);
  if (best) {
    console.log(`Best price: ${formatMoney(best.priceMinorCents, best.currency)} at ${best.sellerName}`);
  }

  // Full comparison table, cheapest first.
  for (const o of product.offers) {
    const price = formatMoney(o.priceMinorCents, o.currency);
    const availability = o.stock > 0 ? `${o.stock} in stock` : 'out of stock';
    const isBest = o === best ? '  <- cheapest' : '';
    console.log(`${o.sellerName.padEnd(20)} ${price.padStart(10)}  ${availability}${isBest}`);
  }
}
```

Rendering notes:

- Trust the server order (`priceMinorCents` ascending) rather than re-sorting on
  the client.
- Show each offer's own `currency`; offers under one product can differ, and the
  backend does not convert.
- `stock === 0` still appears (the offer is active) — badge it as out of stock
  rather than hiding it.
- `minPriceMinorCents` / `currency` on the product mirror `offers[0]`; either the
  product-level fields or `offers[0]` can drive the headline price.
