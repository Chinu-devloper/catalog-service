import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

/**
 * Indexes are shaped for the list endpoint's access patterns. Every one ends in `id`
 * so that keyset pagination `(sort_col, id) > (?, ?)` is a pure index range scan.
 *
 *  - (category, price_cents, id)   category [+ price range] sorted by price
 *  - (category, created_at, id)    category listing, newest first
 *  - (price_cents, id)             price range / sort across all categories
 *  - (created_at, id)              default unfiltered listing
 *  - UNIQUE(sku)                   business key + duplicate protection
 *
 * The catalog is read-heavy, so paying write amplification for 4 secondary indexes is the right trade.
 */
const MIGRATIONS: string[] = [
  `
  CREATE TABLE products (
    id          TEXT PRIMARY KEY,
    sku         TEXT NOT NULL UNIQUE,
    name        TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    category    TEXT NOT NULL,
    price_cents INTEGER NOT NULL CHECK (price_cents >= 0),
    stock       INTEGER NOT NULL DEFAULT 0 CHECK (stock >= 0),
    version     INTEGER NOT NULL DEFAULT 1,
    created_at  INTEGER NOT NULL,
    updated_at  INTEGER NOT NULL
  ) WITHOUT ROWID;
  CREATE INDEX idx_products_category_price   ON products (category, price_cents, id);
  CREATE INDEX idx_products_category_created ON products (category, created_at, id);
  CREATE INDEX idx_products_price            ON products (price_cents, id);
  CREATE INDEX idx_products_created          ON products (created_at, id);
  `,
];

export function openDatabase(path: string): DatabaseSync {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA journal_mode = WAL;        -- readers never block the writer
    PRAGMA synchronous = NORMAL;      -- safe with WAL, much faster commits
    PRAGMA busy_timeout = 5000;
    PRAGMA temp_store = MEMORY;
  `);
  migrate(db);
  return db;
}

function migrate(db: DatabaseSync): void {
  const row = db.prepare("PRAGMA user_version").get() as { user_version: number };
  for (let v = row.user_version; v < MIGRATIONS.length; v++) {
    db.exec("BEGIN");
    try {
      db.exec(MIGRATIONS[v]!);
      db.exec(`PRAGMA user_version = ${v + 1}`);
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  }
}
