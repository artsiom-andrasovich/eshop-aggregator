# ADR 0002 — Product Synchronization

Status: Accepted
Date: 2026-08-03

## Context

The aggregator presents one catalog assembled from many independent seller
shops. Each seller exposes an HTTP API implementing the seller contract
(see ADR 0003) that returns paginated products. We had to decide how, when, and
in what shape those products live inside the aggregator, and how the system
behaves when a seller is slow, broken, or lying.

Sellers are operated by other teams. They go down, return `500`s, time out,
occasionally serve a malformed record, and change their data between reads. The
storefront, by contrast, is read-heavy: many shoppers browse and compare prices,
and they expect fast, consistent pages. These two facts drive every decision
below.

The relevant models are `Seller`, `SellerHealth`, `Product`, `Offer`,
`SyncRun`, and `QuarantinedItem` (`apps/backend/prisma/schema.prisma`). The
sync engine lives in `apps/backend/src/sync/`.

## Decision

### Pull-and-store, not proxy-per-request

Products are fetched from sellers on a schedule (or on an admin trigger),
validated, and **stored locally** as `Offer` rows grouped under `Product` rows.
The storefront reads only local tables; it never calls a seller during a page
render.

Why not proxy each shopper request to the sellers live? Because a catalog page
aggregates *many* sellers. A single product-list request would fan out to every
seller, and its latency would be the slowest seller's latency — and its
availability the product of every seller's availability. One seller returning
`500` or hanging for 60 s would break browsing for everyone. Local storage
decouples read availability from seller availability: a down seller means its
offers are stale or absent, not that the site is down. It also lets us index and
sort in Postgres (`Product.categoryPath`, `minPriceMinorCents`, `hasStock`
indexes) instead of merging pages in application code on every request.

The accepted cost is staleness: the catalog reflects the last successful sync,
so it can be **up to one hour old** (the default cron cadence). For a price
comparison site this is an acceptable trade — see Consequences.

### Duplicate matching on GTIN only

The same physical product (say, one specific phone) is sold by several sellers,
and we want to show it once with all its offers. Two offers are treated as the
same product **iff they carry the same GTIN** (the barcode). There is **no fuzzy
name matching** anywhere — not on name, not on SKU, not on description.

`resolveProductId()` in `sync.service.ts` upserts a `Product` keyed on
`gtin`, so a GTIN groups offers **globally across all sellers**.

Fuzzy matching was rejected deliberately. Name similarity is unreliable in both
directions: it merges genuinely different products ("iPhone 15 case" vs
"iPhone 15") and splits identical ones ("Sony WH-1000XM5" vs "Sony WH1000XM5
Headphones"). A wrong merge is a serious correctness bug — it fuses two
products' offers and misprices both — and it is expensive to detect and unwind.
GTIN is an unambiguous, deterministic key: matching on it is either right or the
seller sent a wrong barcode (a seller data problem, not a matching-heuristic
problem). We chose the boring, auditable key over a clever, wrong one.

### Every offer gets a product — including gtin-less private products

Every `Offer` has a **required** `productId` (non-nullable FK in the schema).
There is no such thing as a floating offer. When an incoming item has **no
GTIN**, we do not drop it and we do not leave it unattached: it gets its own
**private `Product`** with `gtin: null`.

`Product.gtin` is `String? @unique` — unique-but-nullable, which in Postgres
permits **many** rows with `gtin = NULL` while still enforcing uniqueness among
non-null GTINs. So each gtin-less offer can own a distinct private product
without colliding. On re-sync, a gtin-less offer keeps its existing private
product (`resolveProductId` returns `existing.productId`) rather than spawning a
new one each run.

This keeps the read model uniform: the storefront always renders "a product with
one or more offers", never a special "orphan offer" case. The price of the
uniformity is that two sellers' gtin-less listings of the same real item stay
separate products — but without a GTIN there is no reliable signal that they
*are* the same, so keeping them apart is the honest default (see rejected fuzzy
matching above).

### Disappearing offers are deactivated, never deleted

When an offer that existed in a previous sync is no longer returned by the
seller, we set `Offer.isActive = false`. We **never delete** the row.
`deactivateUnseen()` flips the flag; nothing in the sync path calls
`offer.delete`.

Offers are referenced by order history (and other downstream records) — deleting
an offer would orphan or corrupt those references. Deactivation preserves the
historical record while removing the offer from the live catalog: the catalog
read layer filters to `isActive: true` (see `catalog.service.ts`, the `VISIBLE`
predicate and the per-product `offers: { where: { isActive: true } }`), and the
denormalized product columns are recomputed from active offers only. A
reappearing offer is simply reactivated (`isActive: true` on update).

### Deactivation is skipped on a partial fetch failure

Deactivation runs **only when the full catalog was successfully enumerated**. In
`execute()`, if any page fetch throws (`pageFailed = true`), the
`deactivateUnseen()` call is skipped entirely.

The deactivation rule is "any active offer we did *not* see this run is gone".
That inference is only valid if we actually saw the whole catalog. If page 3 of
5 fails, we never observed pages 3–5, so their offers are missing from the
`seen` set for a transport reason, not because the seller dropped them.
Deactivating on a transient failure would **wipe most of a seller's catalog**
the moment its API hiccuped, and a shopper would watch products vanish and
reappear on the next healthy sync. Skipping deactivation makes a partial fetch
*non-destructive*: we import what we could read and leave everything else
untouched. The run is recorded as `PARTIAL` (or `FAILED` if nothing was
processed at all).

### Circuit state is persisted in `SellerHealth`, not in memory

The circuit breaker (`circuit-breaker.service.ts`) stores its state in the
`SellerHealth` row: `circuitState` (`CLOSED` / `OPEN` / `HALF_OPEN`),
`consecutiveFailures`, `openedAt`, `lastSuccessAt`, `lastFailureAt`,
`lastError`. It is **not** an in-process object.

- It opens after **5 consecutive failures** (`FAILURE_THRESHOLD`), skips the
  seller while `OPEN`, and once the open window has elapsed transitions to
  `HALF_OPEN` to allow **exactly one probe** run. A success from the probe
  closes it; a failure reopens it immediately.
- **The open window is progressive and derived from the sync cadence.** It is
  computed from `SYNC_CRON` (two consecutive firing times give the interval),
  starts at `OPEN_WINDOW_INTERVAL_MULTIPLIER` (2) intervals and doubles on every
  failed probe, capped at `OPEN_WINDOW_MAX_MS` (24h) so a permanently dead
  seller is still retried daily. With the default hourly cron: 2h → 4h → 8h →
  16h → 24h. The escalation level needs no extra column — `consecutiveFailures`
  already encodes it, since it equals `FAILURE_THRESHOLD` when the circuit first
  opens and grows by one per failed probe.
- A **fixed** window shorter than the sync interval would be close to useless:
  with an hourly cron and a 10-minute window, every scheduled run finds the
  window already elapsed, so the breaker skips no scheduled work at all and only
  protects against manually triggered bursts. Making the first window longer
  than one interval guarantees at least one scheduled run is genuinely skipped,
  which is the entire point of opening the circuit.
- Because the state is a database row it **survives process restarts and
  deploys**: a seller that was hammering us before a restart does not get
  hammered again immediately after. It is also **shared across instances** and
  **visible to administrators** (surfaced through the sellers admin API and
  resettable via the circuit-reset endpoint), which an in-memory breaker could
  offer none of. A `SKIPPED` `SyncRun` is written when the circuit is open so
  the skip is auditable.

The cost is a couple of extra writes per run; for an hourly job that is
negligible, and it buys durability and observability that a memory breaker
cannot.

### `Product` carries denormalized price/stock columns

`Product` stores **denormalized** aggregates: `offerCount`,
`minPriceMinorCents`, `currency`, and `hasStock`. These are **recomputed at
write time** — once per sync, in `recomputeProducts()`, over each touched
product's active offers — not derived at read time.

The catalog is read-heavy and the storefront's core operations are "list
cheapest products in a category", "filter by price range", "filter by in-stock",
and "sort by price". Computing those from the `offers` relation on every request
means an aggregate join per product per page — the classic N+1 / runtime-
aggregate cost on the hottest path. By precomputing the aggregates onto
`Product` and indexing them (`minPriceMinorCents`, `hasStock`, `categoryPath`),
list/filter/sort become plain indexed column reads with no join to `offers` at
all (`catalog.service.ts` filters and sorts purely on the denormalized columns).
We pay the aggregation cost **once per sync** on the rare-write side instead of
on every read. The columns are nullable/zeroed when a product has no active
offers, and such products are hidden from the catalog.

### Cross-currency offers are not converted

Offers under one product may be in different currencies. We do **not** convert or
compare across currencies. `recomputeProducts()` picks the cheapest offer *by
its own minor-cents value*, sets `Product.currency` to **that** offer's currency,
and **logs a warning** when a product mixes currencies. Currency conversion is
explicitly **out of scope**.

## Consequences

Positive:

- Read availability and latency are decoupled from seller health; a broken
  seller degrades gracefully instead of taking down browsing.
- The read model is uniform (product-with-offers) and fast (indexed denormalized
  columns, no read-time joins to offers).
- Duplicate handling is deterministic and auditable; there are no silent wrong
  merges from heuristic matching.
- Failures are contained: a bad page does not destroy a catalog, and a bad
  seller trips a durable, visible circuit instead of being retried forever.
- Order history stays intact because offers are deactivated, not deleted.

Accepted trade-offs / known limitations:

- **Staleness:** the catalog reflects the last successful sync and may be up to
  one hour old.
- **externalId re-keying orphans a catalog:** offer identity is
  `(sellerId, externalId)`. If a seller changes its `externalId` scheme, every
  offer looks new; the old offers are unseen and get deactivated, effectively
  orphaning the seller's previous catalog until it re-populates.
- **A wrong GTIN merges unrelated products:** GTIN is trusted. A seller that
  reports an incorrect barcode will have its offer grouped under the wrong
  physical product, merging two unrelated products. We accept this because the
  alternative (fuzzy matching) is worse and because a wrong GTIN is a seller data
  error we cannot detect without a trusted external barcode database.
- **Mixed-currency products are not price-normalized:** the displayed minimum is
  the numerically cheapest offer regardless of currency; the inconsistency is
  logged but not resolved. Conversion is future work.
