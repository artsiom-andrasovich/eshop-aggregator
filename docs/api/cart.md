# Cart API (authenticated)

The per-user shopping cart. **Every endpoint requires a bearer access token** —
`JwtAuthGuard` is a global guard and the cart controller has no `@Public()`
opt-out. All paths are under the global prefix **`/api`**. Source:
`apps/backend/src/cart/`.

Money is always an **integer number of minor units**, paired with a `currency`
(`"PLN" | "EUR" | "USD"`). `12999` means 129.99. Format at the edge.

Two rules explain almost everything else on this page:

1. **Every endpoint — mutations included — returns the full `CartView`.** After
   an add, a quantity change, a line removal or a clear, the body is the whole
   recomputed cart (all lines, all statuses, all totals). The client never has
   to re-fetch to learn the new total.
2. **Totals always use the LIVE offer price.** Each line also carries
   `priceAtAddMinorCents`, a snapshot taken when the offer first entered the
   cart, but that number is **never used for money**. Its only job is to drive
   the `PRICE_CHANGED` flag.

---

## Endpoints

| Method   | Path                   | Status | Purpose |
|----------|------------------------|--------|---------|
| `GET`    | `/api/cart`            | `200`  | The current cart with live prices, per-line statuses and totals. |
| `POST`   | `/api/cart/items`      | `200`  | Add an offer. Adding an offer already in the cart **increments** its line. |
| `PATCH`  | `/api/cart/items/:id`  | `200`  | Set the **absolute** quantity of one line. |
| `DELETE` | `/api/cart/items/:id`  | `200`  | Remove one line. |
| `DELETE` | `/api/cart`            | `200`  | Empty the cart. |

Notes on the statuses:

- `POST /api/cart/items` answers **200, not 201**. It is not a "create a new
  addressable resource" call: adding an offer that is already in the cart merges
  into the existing line, and the body is the whole cart rather than the created
  line. Returning 201 with a Location-less whole-cart body would be a lie.
- The `DELETE`s answer **200 with a body**, not 204 — a 204 body is dropped by
  the transport, and the recomputed cart is the point of the call.
- `:id` is the **cart item id** (`CartItemView.id`), not the offer id.

---

## `GET /api/cart`

No parameters. Returns the caller's own cart; there is no way to read anyone
else's.

### Response `200` — `CartView`

```json
{
  "items": [
    {
      "id": "2ad75614-97cc-41b3-a9fa-e49e02d1f96e",
      "offerId": "f86eee73-27b2-4939-a305-e11d6acdc116",
      "productId": "d2f198f8-4b4c-4d80-87ba-b667a59bdf22",
      "productName": "Aurora Wireless Headphones",
      "productImage": "https://cdn.example.com/aurora-1.jpg",
      "sellerId": "362f3e23-a57c-446d-b4c9-7380287a0276",
      "sellerName": "Mock Seller A",
      "quantity": 2,
      "unitPriceMinorCents": 13499,
      "priceAtAddMinorCents": 12999,
      "currency": "PLN",
      "lineTotalMinorCents": 26998,
      "availableStock": 14,
      "status": "PRICE_CHANGED"
    }
  ],
  "currency": "PLN",
  "totalMinorCents": 26998,
  "itemCount": 1,
  "unitCount": 2,
  "hasIssues": true
}
```

An **empty cart** is the zeroed shape — never `404`:

```json
{
  "items": [],
  "currency": null,
  "totalMinorCents": 0,
  "itemCount": 0,
  "unitCount": 0,
  "hasIssues": false
}
```

### Field reference

| Field (line) | Meaning |
|--------------|---------|
| `id` | Cart line id — the `:id` used by `PATCH` / `DELETE`. |
| `offerId` / `productId` / `sellerId` | The exact seller listing this line pins, plus its grouping product and seller. |
| `productName` / `productImage` / `sellerName` | Denormalized for rendering; `productImage` is the product's first image or `null`. |
| `quantity` | Units of this offer in the cart. |
| `unitPriceMinorCents` | **Live** offer price. |
| `priceAtAddMinorCents` | Snapshot at add time. Diagnostics only — never used for a total. |
| `currency` | The snapshot currency of the line. A cart never mixes currencies. |
| `lineTotalMinorCents` | `unitPriceMinorCents * quantity`, or **`0` when the line is not purchasable** (see statuses). |
| `availableStock` | Live `offer.stock`. `0` for an offer that no longer exists. |
| `status` | See the next section. |

| Field (cart) | Meaning |
|--------------|---------|
| `currency` | Currency of the first line, or `null` for an empty cart. Taken from the line snapshot, so it stays readable even when every line is `UNAVAILABLE`. |
| `totalMinorCents` | Sum of `lineTotalMinorCents` — i.e. **only `OK` and `PRICE_CHANGED` lines contribute**. |
| `itemCount` | Number of **lines**. |
| `unitCount` | Sum of `quantity` across lines. |
| `hasIssues` | `true` when **any** line has a status other than `OK`. Drive the "review your cart" banner from this. |

Lines are returned in **creation order** (oldest first) and that order is stable.

---

## `POST /api/cart/items`

```json
{ "offerId": "f86eee73-27b2-4939-a305-e11d6acdc116", "quantity": 2 }
```

| Field | Type | Rules |
|-------|------|-------|
| `offerId` | UUID string | Required. Must be an **active** offer. |
| `quantity` | integer | Optional, defaults to `1`. `1 … 99`. |

Semantics:

- The offer is **not** already in the cart → a new line is created and the price
  snapshot is taken.
- The offer **is** already in the cart → the existing line's quantity is
  **incremented by `quantity`** (it is not replaced), and **the snapshot is
  deliberately preserved** so an unacknowledged `PRICE_CHANGED` warning is not
  silently cleared by a quantity bump.

Response `200` is the full `CartView` (see above).

## `PATCH /api/cart/items/:id`

```json
{ "quantity": 4 }
```

`quantity` is **required** (no default) and sets the **absolute** quantity —
unlike `POST`, which increments. Same `1 … 99` integer bounds. The price
snapshot is not refreshed. Response `200` is the full `CartView`.

To remove a line, use `DELETE`; `quantity: 0` is a validation error, not a
removal.

## `DELETE /api/cart/items/:id` and `DELETE /api/cart`

Both return `200` with the full recomputed `CartView`.

`DELETE /api/cart/items/:id` is **not idempotent**: deleting an id that is
already gone returns `404`, exactly like deleting an id that never existed —
distinguishing the two would leak whether the id exists. Treat a `404` on
`DELETE` as "it is not in the cart", which is the state you wanted anyway.

`DELETE /api/cart` on an already-empty cart is a no-op `200`.

---

## `CartItemStatus`

Set per line by the server on every read and every mutation. Nothing in the cart
is ever auto-removed or auto-adjusted because of one of these — the user decides.

| Status | Meaning | Counts toward `totalMinorCents`? |
|--------|---------|----------------------------------|
| `OK` | Active offer, enough stock, price unchanged since add. | Yes |
| `PRICE_CHANGED` | Live price differs from `priceAtAddMinorCents` (up **or** down). A notice, not a blocker. | **Yes**, at the live price |
| `INSUFFICIENT_STOCK` | `0 < offer.stock < quantity`. Reduce the quantity to `availableStock` to clear it. | No (`lineTotalMinorCents: 0`) |
| `OUT_OF_STOCK` | `offer.stock === 0`. | No |
| `UNAVAILABLE` | The offer was deactivated by sync (or no longer exists). | No |

### Precedence

Evaluated **top to bottom; the first match wins**:

1. `UNAVAILABLE` — offer missing or `isActive === false`
2. `OUT_OF_STOCK` — `stock === 0`
3. `INSUFFICIENT_STOCK` — `stock < quantity`
4. `PRICE_CHANGED` — `priceMinorCents !== priceAtAddMinorCents`
5. `OK`

**Availability outranks price on purpose.** A line that is both out of stock and
price-changed reports `OUT_OF_STOCK`: the user cannot buy it at any price, so
the price notice is noise. A client that wants to show both must compare
`unitPriceMinorCents` with `priceAtAddMinorCents` itself.

### Stale offers never break the cart

`GET /api/cart` returns `200` no matter what happened to the underlying offers.
A deactivated offer, a price change, a stock collapse — each degrades to a
per-line status:

- the line **stays** in the cart (nothing is silently deleted),
- its `lineTotalMinorCents` becomes `0` unless it is `OK`/`PRICE_CHANGED`,
- `hasIssues` becomes `true`,
- the line is still individually removable by its `id`.

The cart also **never reserves or decrements `offer.stock`**. `availableStock`
is purely informational; stock movement happens at checkout (Epic 10).

---

## Error codes

| Status | When |
|--------|------|
| `401` | No bearer token, or an invalid/expired one, on any cart endpoint. |
| `400` | `quantity` is `0`, negative, non-integer, `> 99`, a string, or (on `PATCH`) missing; `offerId` missing or not a UUID; `:id` is not a UUID. **Out-of-range values are rejected, never clamped.** |
| `404` | `offerId` does not exist **or points to a deactivated offer** (indistinguishable on purpose); `:id` is not a line of *your* cart — another user's line id is a `404`, **never a 403**, so the API does not confirm that the id exists. |
| `409` | Currency mismatch: the cart already holds another currency. |
| `409` | Requested quantity (after the increment, for `POST`) exceeds `offer.stock`. |
| `409` | The resulting line quantity would exceed **99** units of one offer. |
| `409` | The cart already holds **50** distinct offers and the add would create line 51. |
| `409` | `"Cart was modified concurrently, please retry"` — two concurrent adds of the same offer collided twice. Retryable. |

There is no `403` anywhere in the cart API.

### Error envelope

The shared envelope (identical to the catalog API):

```json
{
  "statusCode": 409,
  "message": "Cannot have more than 99 units of one offer in the cart",
  "error": "Conflict",
  "path": "/api/cart/items",
  "timestamp": "2026-08-12T02:35:07.441Z"
}
```

`message` may be a string or an array of strings — render defensively.

A validation `400` surfaces the offending fields, one entry per issue:

```json
{
  "statusCode": 400,
  "message": [
    "offerId: Invalid UUID",
    "quantity: Too small: expected number to be >=1"
  ],
  "error": "Bad Request",
  "path": "/api/cart/items",
  "timestamp": "2026-08-12T02:35:07.441Z"
}
```

`error` is always present and always matches the status, so a `401` reads
`"Unauthorized"` and never `"Internal Server Error"`.

---

## Worked example — rendering a cart with issues

```ts
type CartItemStatus =
  | 'OK'
  | 'PRICE_CHANGED'
  | 'INSUFFICIENT_STOCK'
  | 'OUT_OF_STOCK'
  | 'UNAVAILABLE';

type CartItem = {
  id: string;
  productName: string;
  sellerName: string;
  quantity: number;
  unitPriceMinorCents: number;
  priceAtAddMinorCents: number;
  currency: string;
  lineTotalMinorCents: number;
  availableStock: number;
  status: CartItemStatus;
};

type Cart = {
  items: CartItem[];
  currency: string | null;
  totalMinorCents: number;
  itemCount: number;
  unitCount: number;
  hasIssues: boolean;
};

const money = (minor: number, currency: string) =>
  new Intl.NumberFormat('en', { style: 'currency', currency }).format(minor / 100);

function describe(item: CartItem): string {
  switch (item.status) {
    case 'OK':
      return '';
    case 'PRICE_CHANGED': {
      const delta = item.unitPriceMinorCents - item.priceAtAddMinorCents;
      const dir = delta > 0 ? 'increased' : 'decreased';
      return `price ${dir} to ${money(item.unitPriceMinorCents, item.currency)}`;
    }
    case 'INSUFFICIENT_STOCK':
      return `only ${item.availableStock} left — reduce the quantity`;
    case 'OUT_OF_STOCK':
      return 'out of stock';
    case 'UNAVAILABLE':
      return 'no longer sold by this seller — remove it';
  }
}

function render(cart: Cart) {
  for (const item of cart.items) {
    const note = describe(item);
    // A non-purchasable line has lineTotalMinorCents === 0 — show the unit
    // price instead of a misleading 0.00 line total.
    const amount =
      item.lineTotalMinorCents > 0
        ? money(item.lineTotalMinorCents, item.currency)
        : `(${money(item.unitPriceMinorCents, item.currency)} each)`;
    console.log(
      `${item.quantity} x ${item.productName} @ ${item.sellerName}  ${amount}` +
        (note ? `  [${note}]` : ''),
    );
  }

  if (cart.currency) {
    console.log(`Total (purchasable lines): ${money(cart.totalMinorCents, cart.currency)}`);
  }
  if (cart.hasIssues) {
    console.log('Some lines need your attention before checkout.');
  }
}
```

Rendering notes:

- Drive the checkout button off `hasIssues`, not off a per-line scan.
- `totalMinorCents` already excludes problem lines — do not re-sum
  `unitPriceMinorCents * quantity` on the client, or you will charge for
  unavailable goods.
- After any mutation, **replace your local cart with the response body**; it is
  already the complete, recomputed cart.
- A `409` on add is actionable ("this cart is in PLN", "only 3 left"), so show
  `message` to the user; a `404` on add means the offer is gone — refresh the
  product page.
