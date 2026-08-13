# ADR 0004 — Shopping Cart Design

Status: Accepted
Date: 2026-08-12

## Context

Shoppers compare offers from many independent sellers and need somewhere to
collect the ones they intend to buy. The cart must survive across devices and
sessions ("persistent cart state"), and it sits on top of a catalog that is
**not under our control**: offers are pulled from sellers on a schedule
(ADR 0002), so between the moment an item is added and the moment it is viewed
again, its price can move, its stock can drop, or the offer can be deactivated
because the seller stopped listing it.

That is the defining constraint. A cart in this system is not a snapshot of a
purchase; it is a **live view over volatile third-party data**. Everything below
follows from deciding what happens when that data changes underneath a filled
cart.

Checkout, orders and payment are **not** part of this epic (they are Epic 10).
The cart therefore has to be useful without pretending to be a transaction.

Relevant code: `apps/backend/src/cart/`, the `CartItem` model in
`apps/backend/prisma/schema.prisma`, and the shared contract in
`packages/shared/src/{types,schemas}/cart.ts`. The HTTP contract is documented
in `docs/api/cart.md`.

## Decision

### A cart line references an `Offer`, not a `Product`

`CartItem.offerId` is a required FK to `Offer`. There is no `productId` column
on the line — the product is reached through the offer.

A `Product` in this system is only a **grouping of competing offers** under one
GTIN (ADR 0002). It has no price the user could have agreed to, no stock, and no
seller: `priceMinorCents`, `currency`, `stock`, `sellerId` and `isActive` all
live on the `Offer`. Its `minPriceMinorCents` is a denormalized aggregate that
changes whenever *any* seller re-syncs.

Referencing the product was rejected: "add this product to my cart" would leave
the seller undetermined, and the aggregator would have to pick one at checkout —
silently substituting a different seller (and a different price and delivery)
than the one the shopper chose on the comparison page. That is exactly the
decision a price-comparison site must not make on the user's behalf. Pinning the
offer means the cart line means "this listing, from this seller, at this price".

### No parent `Cart` entity; `@@unique([userId, offerId])`

A user's cart **is** their set of `CartItem` rows. There is no `Cart` table, no
cart id, and no cart lifecycle to manage. `CartItem.userId` FKs to `User` with
`onDelete: Cascade`, and `@@unique([userId, offerId])` guarantees one line per
offer per user.

A parent `Cart` row was rejected because it would carry no data of its own: the
only cart-level facts (currency, totals, `hasIssues`) are **derived** from the
lines and are recomputed on every read anyway, so storing them would create a
second source of truth that can drift. It would also add a lazy-create step to
every write path ("get or create the user's cart") and an extra join to every
read, in exchange for nothing.

The unique constraint is what makes "add an offer already in the cart" a
well-defined operation: it **increments** the existing line instead of creating a
duplicate. It also makes the concurrent-add race detectable — two parallel adds
of the same offer collide on `P2002`, which `addItem` catches and resolves by
re-running the read-modify-write once (the retry now sees the row and takes the
increment path). A second collision surfaces as a retryable `409` rather than a
raw Prisma `500`.

### Authenticated users only — no server-side guest cart

Every cart endpoint requires a JWT. There is no anonymous cart, no cart cookie,
and no server-side session cart.

A guest cart on the server needs an anonymous identity (a cookie or a generated
token), a table of carts belonging to nobody, and a garbage-collection policy for
the ones that are never claimed — an unbounded write surface reachable without
authentication, which is also a trivial way for a crawler to fill a table.

The guest experience is not dropped, it is **relocated**: the frontend keeps a
guest cart in `localStorage` and, on login, replays it as `POST /cart/items`
calls to merge it into the server cart. Merge semantics fall out of the
increment rule and of one-currency-per-cart for free. This keeps the server
model simple (a cart always belongs to exactly one real user) and puts the
throwaway state where it is genuinely throwaway.

### One currency per cart, enforced with `409`

The first line fixes the cart's currency. Adding an offer priced in a different
currency is rejected with **409 Conflict** naming both currencies.

This system has **no FX rates** — not in the database, not from any provider, by
deliberate scope (ADR 0002: "currency conversion is explicitly out of scope").
Two alternatives were rejected:

- **Multi-currency totals** (a total per currency, e.g. "120 PLN + 30 EUR"): the
  cart could no longer answer "what does this cost?", and every downstream
  consumer — the badge, the checkout summary, eventually a payment intent —
  would have to handle an unbounded set of parallel amounts.
- **Convert on add** (store everything in one currency): requires rates we do
  not have. Inventing them, hardcoding them, or fetching them from an unpinned
  third party would make the displayed total *wrong* in a way the user cannot
  see, which is far worse than an explicit refusal.

A `409` is honest: the request conflicts with the current state of the cart, the
message says exactly why, and the user can empty the cart or check out in two
passes. In practice a single-currency catalog per market makes this rare.

### The price snapshot is stored, but totals come from the live price

Each line stores `priceAtAddMinorCents` and `currencyAtAdd`, captured when the
line is **created** and deliberately **not refreshed** when the quantity is later
incremented or patched. Every monetary figure — `unitPriceMinorCents`,
`lineTotalMinorCents`, `CartView.totalMinorCents` — is computed from the
**live** `Offer.priceMinorCents`.

Charging from the snapshot was rejected: the aggregator does not control seller
pricing and has no mechanism to hold a price, so a stale snapshot would promise
an amount the seller will not honour. Showing the live price is the only figure
that can be true at checkout time.

Dropping the snapshot entirely was also rejected: without it the system cannot
tell that a price moved, and a shopper would silently pay more than the number
they saw when they added the item. Keeping it as a **diagnostic only** gives both
properties — correct money and a visible `PRICE_CHANGED` warning. Preserving it
across quantity changes is what stops a quantity bump from silently clearing a
warning the user has not acknowledged.

### Stale offers become a per-line status and are never auto-removed

`GET /cart` never fails because of the state of an offer. Each line is projected
with a `CartItemStatus`, evaluated first-match-wins:

`UNAVAILABLE` (offer missing or `isActive === false`) → `OUT_OF_STOCK`
(`stock === 0`) → `INSUFFICIENT_STOCK` (`stock < quantity`) → `PRICE_CHANGED`
(live price ≠ snapshot) → `OK`.

Availability outranks price on purpose: a line that is both out of stock and
price-changed reports `OUT_OF_STOCK`, because the user cannot buy it at any
price. Only `OK` and `PRICE_CHANGED` lines contribute to `totalMinorCents` (a
price change is a notice, not a blocker); every other line contributes `0` and
sets `hasIssues`.

Auto-removing or auto-adjusting stale lines was rejected outright. Sync
deactivates offers routinely (ADR 0002 — a page failure, an `externalId`
re-keying, or a seller hiccup can deactivate offers that later come back), so
auto-removal would let a *seller-side* glitch silently delete things a user
chose. Items disappearing from a cart with no explanation is a trust-destroying
bug and is invisible in logs. Reporting the problem and leaving the line in
place keeps the user in control: they can remove it, reduce the quantity, or
wait for it to come back.

The projection code also tolerates a **missing** offer (`offer` typed as
nullable even though the FK is `NOT NULL`), degrading to `UNAVAILABLE` rather
than throwing — so a future soft-delete or purge can never turn a cart read into
a `500`.

### The cart does not reserve or decrement stock

Adding to the cart, changing a quantity, or clearing the cart never writes to
`Offer.stock`. `availableStock` in the response is informational, and the stock
checks (`409` when the requested quantity exceeds `offer.stock`) are
**advisory** — they prevent obviously impossible lines, they do not hold
anything.

Reserving stock at add-time was rejected on three grounds. First, it is not our
stock: the numbers come from a seller feed that is up to an hour stale, so a
"reservation" the aggregator records has no force at the seller. Second,
reservations need expiry and compensation — a TTL, a sweeper, and a correctness
story for abandoned carts, which is a large amount of machinery for a browsing
aid. Third, it is the wrong layer: the only place a stock decrement is
meaningful is inside the checkout transaction that also creates the order, which
is **Epic 10**. Putting it in the cart would mean writing it twice and unwinding
it once.

The consequence is accepted and explicit: a cart line can become unbuyable
between add and checkout. That is what `INSUFFICIENT_STOCK` / `OUT_OF_STOCK` and
`hasIssues` exist to communicate, and checkout will re-validate.

### Another user's item id is a `404`, never a `403`

`updateItem` and `removeItem` look the line up with
`findFirst({ where: { id, userId } })`. A line that exists but belongs to someone
else is therefore simply "not found".

A `403` would be an oracle: it confirms that the id exists, letting an attacker
enumerate valid cart item ids and learn about other users' activity. Returning
the same `404` for "never existed" and "not yours" leaks nothing. There is no
`403` anywhere in the cart API.

The same reasoning makes `DELETE` deliberately **non-idempotent** (a
second delete of the same id is a `404`): making it a silent `200` would require
distinguishing "yours, already deleted" from "someone else's", which is exactly
the information we refuse to reveal. Clients treat `404` on `DELETE` as "it is
not in the cart" — the state they wanted either way.

The same rule covers add: an unknown `offerId` and a deactivated offer both
return `404`, because to a client a deactivated offer is indistinguishable from
one that never existed.

### `POST /cart/items` returns `200`, not `201`

The conventional `201 Created` was rejected. The request does not reliably create
anything — if the offer is already in the cart it **increments an existing
line** — and the response body is the entire recomputed `CartView`, not a newly
created, individually addressable resource, so there is no meaningful `Location`
header to send. A `201` would advertise a creation that may not have happened and
a resource the body does not describe. `200 OK` states the truth: the request
succeeded, here is the current state of the cart.

For the same reason both `DELETE`s return `200` with a body rather than `204`:
the recomputed cart *is* the point of the call, and a `204` body is dropped.

### Every endpoint returns the full `CartView`

Mutations do not return the changed line; they return the whole cart, produced by
the one shared `loadCart` projection. Cart-level values (`totalMinorCents`,
`hasIssues`, `currency`) depend on *all* lines, and a stale offer can change a
line the client did not touch, so a partial response would force the client to
either re-fetch or recompute totals locally — the second being a reliable way to
display a total that disagrees with the server's.

## Consequences

Positive:

- The cart is honest about volatile upstream data: prices and availability shown
  are the current ones, and problems are surfaced rather than silently applied.
- `GET /cart` cannot fail because of catalog churn, and nothing ever disappears
  from a user's cart without the user asking.
- The data model is minimal — one table, one unique constraint — with no derived
  state stored anywhere and no cart lifecycle to manage.
- Ownership leaks are structurally impossible: every query is scoped by `userId`,
  and there is no status code that distinguishes "not yours" from "not there".
- Clients stay simple: one response shape, always complete, from every endpoint.
- Nothing about the cart has to be unwound when checkout is built — the stock
  decrement lands in the order transaction where it belongs.

Accepted trade-offs / known limitations:

- **A cart can be unbuyable at checkout.** No stock is held, so a line can go out
  of stock between add and checkout; Epic 10 must re-validate rather than trust
  the cart.
- **Mixed-currency shopping is impossible in one pass.** A user who wants offers
  in two currencies must check out twice. This is a direct consequence of having
  no FX rates and will only be revisited if conversion is added.
- **Guest-cart merging is the frontend's responsibility.** The server offers no
  atomic merge endpoint; a replay of `POST /cart/items` calls can partially fail
  (e.g. one line hits the currency guard), and the frontend must report that.
- **`PRICE_CHANGED` is sticky.** Because the snapshot is never refreshed, the
  flag persists until the line is removed and re-added; there is no
  "acknowledge this price" action yet.
- **A hard offer purge cascades the cart line away.** `onDelete: Cascade` is safe
  today because sync only ever deactivates offers, but a future purge job would
  silently drop cart lines; if that becomes real, the FK should be revisited
  alongside the `UNAVAILABLE` path, which already handles a missing offer.
- **No cross-device conflict resolution.** Two devices editing the same cart
  race; last write wins per line (the `P2002` retry only covers concurrent adds
  of the same offer).
