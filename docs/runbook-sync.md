# Runbook — Seller Sync & Failure Demo

Operational guide for running a seller synchronization and demonstrating every
failure mode live. Written so someone who has not read the code can drive the
whole demo. Copy-paste the curl blocks in order.

## What you are working with

- **Backend API** — NestJS, global prefix `/api`, default port **3000**.
- **Three mock sellers** — the same image with different env, published on the
  host as:
  - `mock-a` → `http://localhost:4001` (catalog slice 0–100)
  - `mock-b` → `http://localhost:4002` (slice 50–150)
  - `mock-c` → `http://localhost:4003` (slice 25–125)

  The slices overlap on purpose, so the same GTIN appears at several sellers and
  the sync engine's GTIN de-duplication has something to merge.
- Inside `docker compose`, the backend reaches a mock at its service name
  (`http://mock-a:4001`); from your own shell you reach it at
  `http://localhost:4001`. Register the seller with whichever base URL the
  **backend** can resolve (service name when the backend runs in compose).

Bring the stack up:

```bash
docker compose up -d
```

## 0. Get an admin token

The sync/seller endpoints require an **ADMIN** bearer token. Registration
creates a `USER`; promote it to `ADMIN` once, directly in the database (there is
no seed script).

```bash
# Register a user (returns { user, accessToken })
curl -s -X POST http://localhost:3000/api/auth/register \
  -H 'Content-Type: application/json' \
  -d '{"email":"admin@example.com","password":"Passw0rd!","displayName":"Admin"}'

# Promote it to ADMIN
docker compose exec postgres psql -U postgres -d eshop_aggregator \
  -c "UPDATE users SET role='ADMIN' WHERE email='admin@example.com';"

# Log in AFTER promotion so the new token carries the ADMIN role
TOKEN=$(curl -s -X POST http://localhost:3000/api/auth/login \
  -H 'Content-Type: application/json' \
  -d '{"email":"admin@example.com","password":"Passw0rd!"}' | jq -r .accessToken)
echo "$TOKEN"
```

(User `postgres`, database `eshop_aggregator` per the default compose
`DATABASE_URL`; adjust if yours differs.) Every admin
call below sends `-H "Authorization: Bearer $TOKEN"`.

## 1. Register a seller

```bash
SELLER=$(curl -s -X POST http://localhost:3000/api/admin/sellers \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"name":"Mock Seller A","baseUrl":"http://mock-a:4001"}' | jq -r .id)
echo "seller id: $SELLER"
```

- `baseUrl` must be an absolute http(s) URL; trailing slashes are stripped, and
  a duplicate base URL returns **409**.
- Creating a seller also creates its `SellerHealth` row (circuit `CLOSED`).
- Optional: check connectivity + contract without writing anything:

  ```bash
  curl -s -X POST http://localhost:3000/api/admin/sellers/$SELLER/probe \
    -H "Authorization: Bearer $TOKEN" | jq
  # -> { reachable, httpStatus, latencyMs, contractValid, sampleItemCount, error }
  ```

## 2. Trigger a sync

The trigger is **synchronous** — the request returns the finalized `SyncRun`.

```bash
curl -s -X POST http://localhost:3000/api/admin/sellers/$SELLER/sync \
  -H "Authorization: Bearer $TOKEN" | jq
```

Example healthy result:

```json
{
  "id": "…", "sellerId": "…", "status": "SUCCESS",
  "startedAt": "…", "finishedAt": "…",
  "pagesFetched": 3, "processed": 120,
  "created": 120, "updated": 0, "deactivated": 0, "quarantined": 0,
  "error": null
}
```

Notes:

- A second sync while one is `IN_PROGRESS` for the same seller returns **409**
  (`a sync run is already in progress`).
- A sync on a disabled seller returns **409**.
- The scheduler is **off by default** (`SYNC_ENABLED` defaults to `false`); when
  enabled it runs hourly (`SYNC_CRON`, default `EVERY_HOUR`). For the demo we
  drive everything by hand with the trigger endpoint.

## 3. Read a SyncRun

List history (paginated, newest first) or fetch one run:

```bash
# History for a seller
curl -s "http://localhost:3000/api/admin/sellers/$SELLER/sync-runs?page=1&limit=20" \
  -H "Authorization: Bearer $TOKEN" | jq

# One run by id
RUN=<run-id-from-above>
curl -s http://localhost:3000/api/admin/sync-runs/$RUN \
  -H "Authorization: Bearer $TOKEN" | jq
```

Fields to read: `pagesFetched`, `processed` (= `created + updated +
quarantined`), `created`, `updated`, `deactivated`, `quarantined`, and `error`
(the page-fetch error message, if any).

### Interpreting `status`

| Status        | Meaning | How it arises |
|---------------|---------|---------------|
| `IN_PROGRESS` | The run is executing (or a run crashed mid-flight). | Set at creation; replaced when the run finalizes. |
| `SUCCESS`     | Full catalog enumerated, nothing quarantined, no page failed. | The happy path. |
| `PARTIAL`     | The run did useful work but something was off: **either** a page fetch failed after at least one item was processed, **or** one or more items were quarantined. | Fault modes `partial`, or a mid-catalog transport error. |
| `FAILED`      | A page fetch failed **and zero items were processed** (nothing usable came back). | The seller was down from the first page (`500`/`503`/timeout/malformed on page 1). |
| `SKIPPED`     | No outbound request was made because the circuit was **OPEN**. Recorded so the skip is auditable. | Triggering a sync while the breaker is open. |

Key rule: **deactivation of unseen offers only happens when the full catalog was
enumerated** (no page failed). A partial fetch never deactivates offers — a
transient failure must not wipe a catalog — so on `PARTIAL`/`FAILED` from a page
error, `deactivated` stays `0`.

## 4. Inspect quarantine

When an individual item violates the contract, the run does **not** abort: the
bad item is written to `QuarantinedItem` (raw payload + zod errors) and the run
continues with the good items.

```bash
curl -s http://localhost:3000/api/admin/sync-runs/$RUN/quarantine \
  -H "Authorization: Bearer $TOKEN" | jq
```

Each entry has `externalId` (if extractable), `rawPayload` (the exact bytes the
seller sent), and `validationErrors` (the zod issues explaining *why* it was
rejected). Use it to tell a seller precisely what to fix.

## 5. Reset a circuit

Force the breaker back to `CLOSED` (clears `consecutiveFailures`, `openedAt`,
`lastError`):

```bash
curl -s -X POST http://localhost:3000/api/admin/sellers/$SELLER/circuit/reset \
  -H "Authorization: Bearer $TOKEN" | jq
# returns the updated SellerHealth row
```

You can always read current health (circuit state, consecutive failures, last
error/success) via the sellers admin API:

```bash
curl -s http://localhost:3000/api/admin/sellers/$SELLER \
  -H "Authorization: Bearer $TOKEN" | jq '.health'
```

---

## 6. Driving each failure mode live

Every mock has an **unauthenticated** runtime switch. Flip its behavior with a
single POST — no restart — then trigger a sync and observe the result:

```bash
# Set a mode (mock-a is on :4001)
curl -s -X POST http://localhost:4001/admin/fail-mode \
  -H 'Content-Type: application/json' -d '{"mode":"500"}'

# Read the current mode
curl -s http://localhost:4001/admin/fail-mode | jq
```

Valid modes: `none | 500 | 503 | timeout | slow | malformed | invalid-schema |
partial | flaky`. An unknown mode returns 400.

After each `POST /admin/fail-mode`, run a sync and read the run:

```bash
curl -s -X POST http://localhost:3000/api/admin/sellers/$SELLER/sync \
  -H "Authorization: Bearer $TOKEN" | jq '{status,processed,created,quarantined,deactivated,error}'
```

| Mode            | What the mock does | What the client does | Expected run outcome |
|-----------------|--------------------|----------------------|----------------------|
| `none`          | Serves the real catalog. | Normal. | `SUCCESS`. |
| `500`           | Returns HTTP 500. | 5xx is **retryable**: 3 attempts with 200/400/800 ms (±20%) backoff, then gives up on the page. | Page 1 fails, nothing processed → **`FAILED`**; counts as a seller failure for the breaker. |
| `503`           | Returns HTTP 503. | Same as 500 (retryable 5xx). | **`FAILED`**. |
| `timeout`       | Sleeps 60 s before responding. | Request aborts at **5 s** (`AbortSignal.timeout`); timeout is retryable → 3 slow attempts. | **`FAILED`** (each attempt burns ~5 s, so this run takes ~15 s). |
| `slow`          | Sleeps 3 s, then serves the real page. | 3 s < 5 s timeout, so it succeeds — just slowly. | **`SUCCESS`** (each page ~3 s). |
| `malformed`     | 200 with a body that is **not valid JSON**. | JSON parse fails → page-level failure, **not** retried. | **`FAILED`**. |
| `invalid-schema`| 200 with valid JSON whose single item violates the contract (e.g. missing `externalId`, price as a float string, negative stock). | Envelope parses; the one item fails per-item validation → quarantined; no good items. | **`PARTIAL`**, `quarantined >= 1`, `created = 0`. |
| `partial`       | A valid page with **one** item swapped for a schema-violating one — on **every** page, not once per run. | The bad item is quarantined; the rest import. | **`PARTIAL`**, `quarantined` = one per page (**3** with the default 120-item catalog and `PAGE_LIMIT = 50`), `created > 0`. |
| `flaky`         | Fails the first N requests to that endpoint (`FLAKY_FAILURES`, default 2) with 503, then succeeds; window resets. `/products` and `/products/:externalId` each track their own independent N-failure window, so traffic to one endpoint does not spend the other's budget. | The first two attempts get 503 (retryable), the third succeeds — within one page fetch's 3 attempts. | Usually **`SUCCESS`** (the retry policy absorbs the flakiness). |

Retry policy recap (`SellerApiClient`): native `fetch`, **5 s** timeout, **3
attempts** per page, backoff **200 / 400 / 800 ms** with ±20% jitter. Retries
only **network errors, timeouts, and 5xx**. A **4xx is never retried** (a
deterministic answer), and a malformed/invalid-envelope body is a non-retryable
page failure.

Remember to set the mock back to `none` between demos:

```bash
curl -s -X POST http://localhost:4001/admin/fail-mode \
  -H 'Content-Type: application/json' -d '{"mode":"none"}'
```

## 7. Circuit breaker during a 500 storm, and recovery

The breaker state lives in `SellerHealth` (durable, survives restarts, visible
to admins). It opens after **5 consecutive failures** and, once open, **skips**
the seller for a progressive window (see below), then allows **one probe**
(`HALF_OPEN`).

Demonstrate the storm:

```bash
# 1. Put mock-a into a hard-down state
curl -s -X POST http://localhost:4001/admin/fail-mode \
  -H 'Content-Type: application/json' -d '{"mode":"500"}'

# 2. Trigger 5 syncs. Each is a FAILED run and one consecutive failure.
for i in 1 2 3 4 5; do
  curl -s -X POST http://localhost:3000/api/admin/sellers/$SELLER/sync \
    -H "Authorization: Bearer $TOKEN" | jq -r '.status'
done
# -> FAILED FAILED FAILED FAILED FAILED   (5th failure OPENs the circuit)

# 3. Confirm the circuit is OPEN
curl -s http://localhost:3000/api/admin/sellers/$SELLER \
  -H "Authorization: Bearer $TOKEN" | jq '.health | {circuitState, consecutiveFailures, lastError}'
# -> { "circuitState": "OPEN", "consecutiveFailures": 5, "lastError": "HTTP 500" }

# 4. Now a sync makes NO outbound request — it is recorded SKIPPED.
curl -s -X POST http://localhost:3000/api/admin/sellers/$SELLER/sync \
  -H "Authorization: Bearer $TOKEN" | jq -r '.status'
# -> SKIPPED
```

While `OPEN`, every trigger returns `SKIPPED` (protecting the down seller from a
retry storm) until the open window elapses, at which point the next trigger
moves the circuit to `HALF_OPEN` and sends exactly one probe run. If that probe
fails, the circuit reopens immediately; if it succeeds, the circuit closes.

**The open window is progressive and derived from `SYNC_CRON`.** It starts at
**two sync intervals** and doubles on every failed probe, capped at 24h. With
the default hourly cron that is 2h → 4h → 8h → 16h → 24h. The first window is
deliberately longer than one interval: a window equal to the cadence would
always have elapsed by the next scheduled run, so the breaker would skip nothing
and merely rename a failure into a probe. The log line states the window in use:

```
circuit OPEN (consecutiveFailures=5); next probe allowed in 120min
circuit OPEN, 60min left of a 120min window -> skip
```

**Recovery — two ways:**

```bash
# Fix the seller
curl -s -X POST http://localhost:4001/admin/fail-mode \
  -H 'Content-Type: application/json' -d '{"mode":"none"}'

# (a) Wait out the open window (2h with the default hourly cron): the next
#     trigger probes (HALF_OPEN),
#     succeeds, and closes the circuit — a full SUCCESS run.
# (b) For the demo, skip the wait — force the circuit closed:
curl -s -X POST http://localhost:3000/api/admin/sellers/$SELLER/circuit/reset \
  -H "Authorization: Bearer $TOKEN" | jq '{circuitState, consecutiveFailures}'

# Trigger once more — now a clean run.
curl -s -X POST http://localhost:3000/api/admin/sellers/$SELLER/sync \
  -H "Authorization: Bearer $TOKEN" | jq -r '.status'
# -> SUCCESS
```

A single `SUCCESS` clears `consecutiveFailures` back to 0 and closes the
circuit, so one good sync fully recovers the seller.

## Quick reference — endpoints

Admin (ADMIN bearer token):

- `POST /api/admin/sellers` — register a seller
- `GET  /api/admin/sellers/:id` — seller detail + health + last 10 runs
- `POST /api/admin/sellers/:id/probe` — connectivity + contract probe
- `POST /api/admin/sellers/:id/sync` — trigger a sync (synchronous)
- `GET  /api/admin/sellers/:id/sync-runs` — run history (paginated)
- `GET  /api/admin/sync-runs/:id` — one run with counts
- `GET  /api/admin/sync-runs/:id/quarantine` — quarantined items
- `POST /api/admin/sellers/:id/circuit/reset` — force circuit CLOSED

Mock seller (no auth, per instance on :4001/:4002/:4003):

- `GET  /admin/fail-mode` — current mode
- `POST /admin/fail-mode` — set mode `{"mode":"..."}`
- `GET  /products?page=&limit=&fail=` — the contract endpoint (`?fail=` overrides
  the runtime mode for a single request)
