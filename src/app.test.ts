import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { FastifyInstance } from "fastify";
import { buildApp } from "./app.js";
import { TtlLruCache } from "./cache.js";
import { CachedProductRepository } from "./cachedRepository.js";
import { openDatabase } from "./db.js";
import type { Product } from "./domain.js";
import { SqliteProductRepository } from "./sqliteRepository.js";

let app: FastifyInstance;
let repo: CachedProductRepository;

beforeEach(() => {
  repo = new CachedProductRepository(
    new SqliteProductRepository(openDatabase(":memory:")),
    new TtlLruCache<string, Product>(1000, 60_000),
  );
  app = buildApp({ repo, logLevel: "silent" });
});

afterEach(async () => {
  await app.close();
  repo.close();
});

const sample = (over: Record<string, unknown> = {}) => ({
  sku: "SKU-1",
  name: "Widget",
  category: "Tools",
  priceCents: 1999,
  ...over,
});

async function create(over: Record<string, unknown> = {}): Promise<Product> {
  const res = await app.inject({ method: "POST", url: "/v1/products", payload: sample(over) });
  assert.equal(res.statusCode, 201, res.body);
  return res.json();
}

describe("create / get", () => {
  it("creates a product, normalises category, and returns Location + ETag", async () => {
    const res = await app.inject({ method: "POST", url: "/v1/products", payload: sample() });
    assert.equal(res.statusCode, 201);
    const p = res.json<Product>();
    assert.equal(p.category, "tools");
    assert.equal(p.version, 1);
    assert.equal(p.stock, 0);
    assert.equal(res.headers.location, `/v1/products/${p.id}`);
    assert.equal(res.headers.etag, '"1"');

    const got = await app.inject({ method: "GET", url: `/v1/products/${p.id}` });
    assert.equal(got.statusCode, 200);
    assert.deepEqual(got.json(), p);
  });

  it("rejects invalid input with field-level details", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/v1/products",
      payload: { sku: "", name: "x", category: "c", priceCents: -5, bogus: 1 },
    });
    assert.equal(res.statusCode, 400);
    assert.equal(res.json().error.code, "validation_error");
  });

  it("returns 409 on duplicate SKU", async () => {
    await create();
    const res = await app.inject({ method: "POST", url: "/v1/products", payload: sample() });
    assert.equal(res.statusCode, 409);
  });

  it("returns 400 for a malformed id and 404 for an unknown one", async () => {
    assert.equal((await app.inject({ method: "GET", url: "/v1/products/nope" })).statusCode, 400);
    const unknown = "00000000-0000-4000-8000-000000000000";
    assert.equal((await app.inject({ method: "GET", url: `/v1/products/${unknown}` })).statusCode, 404);
  });

  it("answers 304 when If-None-Match matches", async () => {
    const p = await create();
    const res = await app.inject({
      method: "GET",
      url: `/v1/products/${p.id}`,
      headers: { "if-none-match": '"1"' },
    });
    assert.equal(res.statusCode, 304);
  });

  it("rejects malformed JSON with 400", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/v1/products",
      headers: { "content-type": "application/json" },
      payload: "{not json",
    });
    assert.equal(res.statusCode, 400);
  });
});

describe("update", () => {
  it("applies a partial update, bumps version, and is visible on next (cached) read", async () => {
    const p = await create();
    await app.inject({ method: "GET", url: `/v1/products/${p.id}` }); // warm cache

    const res = await app.inject({ method: "PATCH", url: `/v1/products/${p.id}`, payload: { priceCents: 500 } });
    assert.equal(res.statusCode, 200);
    assert.equal(res.json().priceCents, 500);
    assert.equal(res.json().version, 2);
    assert.equal(res.json().name, "Widget");

    const got = await app.inject({ method: "GET", url: `/v1/products/${p.id}` });
    assert.equal(got.json().priceCents, 500);
    assert.equal(got.headers.etag, '"2"');
  });

  it("enforces If-Match with 412 on stale versions", async () => {
    const p = await create();
    const ok = await app.inject({
      method: "PATCH", url: `/v1/products/${p.id}`, headers: { "if-match": '"1"' }, payload: { stock: 5 },
    });
    assert.equal(ok.statusCode, 200);
    const stale = await app.inject({
      method: "PATCH", url: `/v1/products/${p.id}`, headers: { "if-match": '"1"' }, payload: { stock: 6 },
    });
    assert.equal(stale.statusCode, 412);
    const bad = await app.inject({
      method: "PATCH", url: `/v1/products/${p.id}`, headers: { "if-match": "abc" }, payload: { stock: 6 },
    });
    assert.equal(bad.statusCode, 400);
  });

  it("404s for unknown ids, 400s for empty patches, 409s when changing to an existing SKU", async () => {
    const unknown = "00000000-0000-4000-8000-000000000000";
    assert.equal(
      (await app.inject({ method: "PATCH", url: `/v1/products/${unknown}`, payload: { stock: 1 } })).statusCode,
      404,
    );
    const a = await create();
    const b = await create({ sku: "SKU-2" });
    assert.equal((await app.inject({ method: "PATCH", url: `/v1/products/${a.id}`, payload: {} })).statusCode, 400);
    assert.equal(
      (await app.inject({ method: "PATCH", url: `/v1/products/${b.id}`, payload: { sku: "SKU-1" } })).statusCode,
      409,
    );
  });
});

describe("delete", () => {
  it("accepts a JSON content-type with an empty body, and POST with no body is a 400", async () => {
    const p = await create();
    const del = await app.inject({
      method: "DELETE", url: `/v1/products/${p.id}`, headers: { "content-type": "application/json" },
    });
    assert.equal(del.statusCode, 204);
    const post = await app.inject({
      method: "POST", url: "/v1/products", headers: { "content-type": "application/json" },
    });
    assert.equal(post.statusCode, 400);
  });

  it("deletes, evicts from cache, and 404s afterwards", async () => {
    const p = await create();
    await app.inject({ method: "GET", url: `/v1/products/${p.id}` }); // warm cache
    assert.equal((await app.inject({ method: "DELETE", url: `/v1/products/${p.id}` })).statusCode, 204);
    assert.equal((await app.inject({ method: "GET", url: `/v1/products/${p.id}` })).statusCode, 404);
    assert.equal((await app.inject({ method: "DELETE", url: `/v1/products/${p.id}` })).statusCode, 404);
  });
});

describe("list", () => {
  async function seed() {
    // 3 categories x 20 products; prices 100..2000, with deliberate price ties across categories
    for (const cat of ["books", "toys", "tools"]) {
      for (let i = 1; i <= 20; i++) {
        await create({ sku: `${cat}-${i}`, name: `${cat} ${i}`, category: cat, priceCents: i * 100 });
      }
    }
  }

  async function walk(qs: string, limit = 7): Promise<Product[]> {
    const all: Product[] = [];
    let cursor: string | null = null;
    for (let guard = 0; guard < 100; guard++) {
      const url: string = `/v1/products?limit=${limit}&${qs}${cursor ? `&cursor=${cursor}` : ""}`;
      const res = await app.inject({ method: "GET", url });
      assert.equal(res.statusCode, 200, res.body);
      const body = res.json<{ items: Product[]; nextCursor: string | null }>();
      all.push(...body.items);
      if (!body.nextCursor) return all;
      cursor = body.nextCursor;
    }
    throw new Error("pagination did not terminate");
  }

  it("filters by category and price range and pages without gaps or duplicates", async () => {
    await seed();
    const items = await walk("category=Books&minPrice=500&maxPrice=1500&sort=price_asc");
    assert.deepEqual(items.map((p) => p.priceCents), [500, 600, 700, 800, 900, 1000, 1100, 1200, 1300, 1400, 1500]);
    assert.ok(items.every((p) => p.category === "books"));
  });

  it("supports price_desc and handles ties across pages via the id tiebreaker", async () => {
    await seed();
    const items = await walk("sort=price_desc", 7);
    assert.equal(items.length, 60);
    assert.equal(new Set(items.map((p) => p.id)).size, 60);
    const prices = items.map((p) => p.priceCents);
    assert.deepEqual(prices, [...prices].sort((a, b) => b - a));
  });

  it("defaults to newest first and returns everything exactly once", async () => {
    await seed();
    const items = await walk("");
    assert.equal(new Set(items.map((p) => p.id)).size, 60);
    const created = items.map((p) => p.createdAt);
    assert.deepEqual(created, [...created].sort().reverse());
  });

  it("returns an empty page when nothing matches", async () => {
    await seed();
    const res = await app.inject({ method: "GET", url: "/v1/products?category=nothing" });
    assert.deepEqual(res.json(), { items: [], nextCursor: null });
  });

  it("validates query parameters", async () => {
    for (const qs of [
      "limit=0", "limit=101", "minPrice=-1", "minPrice=10&maxPrice=5", "sort=bogus",
      "cursor=garbage", "unknown=1",
    ]) {
      const res = await app.inject({ method: "GET", url: `/v1/products?${qs}` });
      assert.equal(res.statusCode, 400, qs);
    }
  });

  it("rejects a cursor issued for a different sort order", async () => {
    await seed();
    const first = await app.inject({ method: "GET", url: "/v1/products?limit=5&sort=price_asc" });
    const { nextCursor } = first.json();
    const res = await app.inject({ method: "GET", url: `/v1/products?limit=5&sort=price_desc&cursor=${nextCursor}` });
    assert.equal(res.statusCode, 400);
  });

  it("supports conditional requests on listings", async () => {
    await seed();
    const first = await app.inject({ method: "GET", url: "/v1/products?limit=5" });
    const second = await app.inject({
      method: "GET", url: "/v1/products?limit=5", headers: { "if-none-match": first.headers.etag as string },
    });
    assert.equal(second.statusCode, 304);
  });
});

describe("TtlLruCache", () => {
  it("evicts least-recently-used entries and expires by TTL", () => {
    let now = 0;
    const c = new TtlLruCache<string, number>(2, 100, () => now);
    c.set("a", 1);
    c.set("b", 2);
    c.get("a"); // a is now most recent
    c.set("c", 3); // evicts b
    assert.equal(c.get("b"), undefined);
    assert.equal(c.get("a"), 1);
    now = 101;
    assert.equal(c.get("a"), undefined);
  });
});

describe("write authentication", () => {
  it("protects mutations when apiKey is set, while reads stay public", async () => {
    const secured = buildApp({ repo, logLevel: "silent", apiKey: "s3cret" });
    const payload = sample();
    const post = (headers: Record<string, string> = {}) =>
      secured.inject({ method: "POST", url: "/v1/products", payload, headers });

    assert.equal((await post()).statusCode, 401);
    assert.equal((await post({ authorization: "Bearer wrong" })).statusCode, 401);
    assert.equal((await post({ authorization: "s3cret" })).statusCode, 401);
    const ok = await post({ authorization: "Bearer s3cret" });
    assert.equal(ok.statusCode, 201);
    const id = ok.json().id;

    assert.equal((await secured.inject({ method: "GET", url: `/v1/products/${id}` })).statusCode, 200);
    assert.equal((await secured.inject({ method: "GET", url: "/v1/products" })).statusCode, 200);
    assert.equal((await secured.inject({ method: "PATCH", url: `/v1/products/${id}`, payload: { stock: 1 } })).statusCode, 401);
    assert.equal((await secured.inject({ method: "DELETE", url: `/v1/products/${id}` })).statusCode, 401);
    await secured.close();
  });
});

describe("health", () => {
  it("provides API endpoints at the root and leaves unknown routes as 404", async () => {
    const root = await app.inject({ method: "GET", url: "/" });
    assert.equal(root.statusCode, 200);
    assert.deepEqual(root.json(), {
      service: "catalog-service",
      endpoints: { health: "/healthz", products: "/v1/products" },
    });
    assert.equal((await app.inject({ method: "GET", url: "/unknown" })).statusCode, 404);
  });

  it("responds ok", async () => {
    assert.equal((await app.inject({ method: "GET", url: "/healthz" })).statusCode, 200);
  });
});
