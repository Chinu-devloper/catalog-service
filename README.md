# Catalog Service

REST backend for an e-commerce product catalog: create / retrieve / update / delete products, and list them with
category + price-range filters and pagination. TypeScript, Fastify, SQLite (Node's built-in `node:sqlite`).

```bash
npm install
npm test                 # build + 21 tests (in-memory DB)
npm run seed -- 300000   # optional: load 300k demo products into ./data/catalog.db
npm start                # http://localhost:3000   (PORT, DB_PATH, CACHE_TTL_MS, ... see src/config.ts)
npm run bench            # latency + query plans against the seeded DB
```

Requires Node >= 22.13 (`node:sqlite` is unflagged from there; it prints an ExperimentalWarning).
A `Dockerfile` is included.

This is an API, not a web storefront. Open `http://localhost:3000/` for the available entry points,
or `http://localhost:3000/v1/products` to see products.

## API

| Method | Path | Notes |
|---|---|---|
| `GET` | `/` | Service name and API entry points. |
| `POST` | `/v1/products` | 201 + `Location` + `ETag`. 409 on duplicate SKU. |
| `GET` | `/v1/products/:id` | `ETag`, `Cache-Control`, honours `If-None-Match` (304). |
| `GET` | `/v1/products` | Filter / sort / paginate (below). |
| `PATCH` | `/v1/products/:id` | Partial update. Optional `If-Match: "<version>"` -> 412 if stale. |
| `DELETE` | `/v1/products/:id` | 204, or 404. |
| `GET` | `/healthz` | Liveness. |

Product: `id (uuid), sku, name, description, category, priceCents, stock, version, createdAt, updatedAt`.

**List query params:** `category` (exact, case-insensitive), `minPrice`, `maxPrice` (in cents, inclusive),
`sort` = `created_desc` (default) | `price_asc` | `price_desc`, `limit` (1-100, default 20), `cursor`.
Response: `{ "items": [...], "nextCursor": "..." | null }`. Pass `nextCursor` back as `cursor` to get the next page.

Errors are always `{ "error": { "code", "message", "details?" } }` with 400 (validation), 401, 404, 409, 412, 500.

**Auth:** reads are public. Set `API_KEY` and `POST`/`PATCH`/`DELETE` require `Authorization: Bearer <API_KEY>`
(401 otherwise). If unset, writes are open and the server logs a warning, which is fine for local development only.
This is a deliberately minimal shared-secret scheme; use your gateway / identity provider for per-user auth.

```bash
curl "localhost:3000/v1/products?category=books&minPrice=1000&maxPrice=3000&sort=price_asc&limit=20"
```

## Design decisions

**Datastore: relational (SQLite).** The data is one well-structured entity, and the access patterns are
"filter on a couple of columns + range + sort", which is exactly what B-tree composite indexes do well.
A few hundred thousand rows is small (tens of MB), so an embedded DB gives sub-millisecond reads, zero
operational overhead and a self-contained repo that runs with `npm install`. A document store or search
engine buys nothing at this scale until full-text search / faceting is needed.
SQLite runs in WAL mode so reads don't block the writer; this fits "reads >> writes".

**Storage is behind a port** ([repository.ts](src/repository.ts)), async by design. The HTTP layer knows nothing
about SQLite. Moving to Postgres (for multiple writers/instances or HA) means writing one adapter; the SQL
is deliberately standard (row-value keyset comparison works in Postgres too).

**Indexes follow the query shapes** ([db.ts](src/db.ts)): `(category, price_cents, id)`,
`(category, created_at, id)`, `(price_cents, id)`, `(created_at, id)`, plus unique `sku`. Each ends in `id` so
the sort is total and keyset pagination is a pure index range scan. We pay write amplification for 4 secondary
indexes, which is the right trade for a read-heavy workload. `npm run bench` prints `EXPLAIN QUERY PLAN`
showing every list shape uses an index (no table scan, no temp sort).

**Keyset (cursor) pagination, not OFFSET.** `WHERE (price_cents, id) > (?, ?) ORDER BY price_cents, id LIMIT n+1`.
Cost is independent of page depth, and results are stable under concurrent inserts/deletes (no skipped or
duplicated rows, which OFFSET can't guarantee). Measured on 300k rows: page ~200 ≈ 0.19 ms p50, while
`OFFSET 250000` ≈ 15 ms and grows linearly. The `n+1` row tells us whether another page exists, so there is
no `COUNT(*)`. Cursors are opaque, validated, and bound to the sort order. Trade-off: no "jump to page N"
and no total count. Those are rarely needed by product-browsing UIs; a total can be added as an opt-in
(`includeTotal`) or approximated if required.

**Caching, in layers** (reads vastly outnumber writes):
1. HTTP: `ETag` + `Cache-Control` + 304s on item and list responses so CDNs / browsers absorb most traffic.
   Item ETag is the row `version`; list ETag is a hash of the body.
2. In-process read-through LRU+TTL cache for `GET /:id` ([cachedRepository.ts](src/cachedRepository.ts)),
   updated/evicted on writes and never overwriting a newer version with an older one. Lists are not cached
   server-side because their key space is large and any write can affect them.
   Per-process by design; multiple instances => TTL-bounded staleness or swap in Redis behind the same decorator.

**Correctness under concurrent writes.** Updates are one atomic `UPDATE ... WHERE id=? [AND version=?] RETURNING`,
so there's no read-modify-write race. `If-Match` gives clients optimistic concurrency (lost-update protection)
with a 412. SKU uniqueness is enforced by the database (409), not by a check-then-insert.

**Other choices.** Money is integer minor units (no float rounding; cheap range scans), single currency.
Categories are normalised to lowercase. Inputs are validated with strict zod schemas (unknown fields
rejected, bounded sizes, `limit` capped at 100, 64 KB body limit). Hard delete (simple; add `deleted_at` if
you need audit/undo). Graceful shutdown on SIGINT/SIGTERM. Structured JSON logs (pino via Fastify).

## HTTP throughput (measured, 300k products, 1 Node process, Windows laptop, load generator on the same machine)

`autocannon -c 64 -d 10`, no CDN, no HTTP caching honoured by the client:

| Endpoint | req/s | p50 | p99 |
|---|---|---|---|
| `GET /v1/products/:id` (cache hit) | ~9,200 | 5 ms | 33 ms |
| `GET /v1/products?category&minPrice&maxPrice&sort=price_asc&limit=20` | ~1,600 | 34 ms | 136 ms |

The list endpoint is bound by CPU in a single Node thread: the query is ~0.1 ms, but building and serializing
~8 KB of JSON per request is the rest. That is the headline number for capacity planning: **one instance
comfortably serves ~1k req/s of uncached listings**, so beyond that you add stateless instances and a CDN
(see below) rather than tuning the query.

## Scaling path by load

- **~10 req/s:** one instance + persistent volume + backups. Nothing else is worth adding. Set `API_KEY`.
- **~1,000 req/s:** still fine on one instance for item reads; for availability and list traffic put a CDN in front
  (cache headers are already set) and run 2+ instances. SQLite is a single-file, single-host store, so this is the
  point to switch the repository adapter to Postgres (primary + read replicas) and replace the per-process item cache
  with a short TTL or Redis. Don't add sharding or a search engine for load.
- **~50,000 req/s:** the CDN must serve almost all of it (hot pages, request collapsing, `stale-while-revalidate`,
  pre-warmed hot items); autoscale stateless origins, add rate limiting / load shedding, and give stock decrements
  (if sales need them) a dedicated atomic path. Load-test through HTTP before the event.

## Benchmark (300k products, repository level, no HTTP)

```
list: first page, no filter (newest first)       p50=0.10ms p99=0.67ms
list: category + price range, sort price_asc     p50=0.12ms p99=0.60ms
list: price range only, sort price_desc          p50=0.11ms p99=0.67ms
list: page ~200 via keyset cursor (limit 50)     p50=0.19ms p99=0.78ms
   for comparison: OFFSET 250000 (limit 50)      p50=14.8ms
```

## What I'd do next / scaling path

- **More read capacity:** run N read-only replicas (SQLite + Litestream/LiteFS) or move to Postgres with read
  replicas; put a CDN in front (the cache headers are already there). Writes remain a single-writer path,
  which is fine for the stated write volume.
- **Search:** text search on name/description via SQLite FTS5 (or Postgres `tsvector` / OpenSearch for facets).
- **Categories as a table** (hierarchy, slugs) if the taxonomy needs to be managed; `GET /v1/categories`.
- **Ops:** authn/authz for write endpoints (reads are public), rate limiting, metrics/tracing, OpenAPI spec,
  idempotency keys on `POST`, bulk import endpoint, schema migrations tool when more than one migration exists.
