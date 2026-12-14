import { loadConfig } from "../config.js";
import { openDatabase } from "../db.js";
import { listQuerySchema, type ListQuery } from "../domain.js";
import { SqliteProductRepository } from "../sqliteRepository.js";

const db = openDatabase(loadConfig().dbPath);
const repo = new SqliteProductRepository(db);

async function time(label: string, fn: () => Promise<unknown>, runs = 200) {
  await fn();
  const samples: number[] = [];
  for (let i = 0; i < runs; i++) {
    const t = performance.now();
    await fn();
    samples.push(performance.now() - t);
  }
  samples.sort((a, b) => a - b);
  const p = (q: number) => samples[Math.min(samples.length - 1, Math.floor(q * samples.length))]!.toFixed(3);
  console.log(`${label.padEnd(58)} p50=${p(0.5)}ms p99=${p(0.99)}ms`);
}

const q = (o: Record<string, unknown>): ListQuery => listQuerySchema.parse(o);

const total = (db.prepare("SELECT COUNT(*) AS n FROM products").get() as { n: number }).n;
console.log(`products: ${total}\n`);

await time("list: first page, no filter (newest first)", () => repo.list(q({})));
await time("list: category + price range, sort price_asc", () =>
  repo.list(q({ category: "books", minPrice: 1000, maxPrice: 5000, sort: "price_asc" })));
await time("list: price range only, sort price_desc", () =>
  repo.list(q({ minPrice: 10000, maxPrice: 50000, sort: "price_desc" })));

// Deep pagination: walk ~200 pages in, then time the next page. Keyset stays flat.
let cursor: string | undefined;
for (let i = 0; i < 200; i++) {
  const page = await repo.list(q({ sort: "price_asc", limit: 50, cursor }));
  if (!page.nextCursor) break;
  cursor = page.nextCursor;
}
await time("list: page ~200 via keyset cursor (limit 50)", () =>
  repo.list(q({ sort: "price_asc", limit: 50, cursor })));
const offsetStmt = db.prepare("SELECT id FROM products ORDER BY price_cents, id LIMIT 50 OFFSET ?");
await time("   for comparison: OFFSET 10000 (limit 50)", async () => offsetStmt.all(10_000));
const deepOffsetStmt = db.prepare("SELECT id FROM products ORDER BY price_cents, id LIMIT 50 OFFSET ?");
await time("   for comparison: OFFSET 250000 (limit 50)", async () => deepOffsetStmt.all(250_000), 20);

console.log("\nQuery plans:");
for (const [name, sql] of [
  ["category+price range, price sort",
    "SELECT * FROM products WHERE category='books' AND price_cents BETWEEN 1000 AND 5000 AND (price_cents,id) > (2000,'x') ORDER BY price_cents, id LIMIT 21"],
  ["category, newest first", "SELECT * FROM products WHERE category='books' ORDER BY created_at DESC, id DESC LIMIT 21"],
  ["price range, price desc", "SELECT * FROM products WHERE price_cents >= 10000 ORDER BY price_cents DESC, id DESC LIMIT 21"],
] as const) {
  const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[];
  console.log(`- ${name}: ${plan.map((p) => p.detail).join(" | ")}`);
}
repo.close();
