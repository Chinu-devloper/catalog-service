import { randomUUID } from "node:crypto";
import { loadConfig } from "../config.js";
import { openDatabase } from "../db.js";

const CATEGORIES = [
  "electronics", "books", "clothing", "home-kitchen", "toys", "sports",
  "beauty", "garden", "automotive", "grocery", "pet-supplies", "office",
];

/** Small deterministic PRNG (mulberry32) so seeded data is reproducible. */
function rng(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const count = Number(process.argv[2] ?? 300_000);
if (!Number.isInteger(count) || count < 1) throw new Error("usage: seed [count]");

const db = openDatabase(loadConfig().dbPath);
const insert = db.prepare(
  `INSERT INTO products (id, sku, name, description, category, price_cents, stock, version, created_at, updated_at)
   VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
);
const existing = (db.prepare("SELECT COUNT(*) AS n FROM products").get() as { n: number }).n;
const rand = rng(42);
const now = Date.now();
const started = performance.now();

db.exec("BEGIN");
try {
  for (let i = 0; i < count; i++) {
    const n = existing + i;
    const category = CATEGORIES[Math.floor(rand() * CATEGORIES.length)]!;
    // log-uniform price between $1 and ~$2000, like real catalogs
    const price = Math.round(Math.exp(rand() * Math.log(200_000)) * 100) / 100 * 100;
    const createdAt = now - Math.floor(rand() * 3 * 365 * 24 * 3600 * 1000);
    insert.run(
      randomUUID(),
      `SKU-${String(n).padStart(8, "0")}`,
      `Product ${n} (${category})`,
      `Generated description for product ${n}.`,
      category,
      Math.round(price),
      Math.floor(rand() * 500),
      createdAt,
      createdAt,
    );
  }
  db.exec("COMMIT");
} catch (err) {
  db.exec("ROLLBACK");
  throw err;
}
db.exec("ANALYZE"); // give the planner statistics for the new data
console.log(`Inserted ${count} products in ${((performance.now() - started) / 1000).toFixed(1)}s`);
db.close();
