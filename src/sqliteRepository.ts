import { randomUUID } from "node:crypto";
import type { DatabaseSync, StatementSync } from "node:sqlite";
import { decodeCursor, encodeCursor } from "./cursor.js";
import type { ListQuery, NewProduct, Page, Product, ProductPatch, Sort } from "./domain.js";
import { ConflictError, NotFoundError, PreconditionFailedError } from "./errors.js";
import type { ProductRepository } from "./repository.js";

interface Row {
  id: string;
  sku: string;
  name: string;
  description: string;
  category: string;
  price_cents: number;
  stock: number;
  version: number;
  created_at: number;
  updated_at: number;
}

const COLUMNS = "id, sku, name, description, category, price_cents, stock, version, created_at, updated_at";

/** Whitelist: the only strings ever interpolated into SQL. */
const SORT_SQL: Record<Sort, { col: "price_cents" | "created_at"; dir: "ASC" | "DESC"; field: keyof Row }> = {
  created_desc: { col: "created_at", dir: "DESC", field: "created_at" },
  price_asc: { col: "price_cents", dir: "ASC", field: "price_cents" },
  price_desc: { col: "price_cents", dir: "DESC", field: "price_cents" },
};

const PATCH_COLUMNS: Record<keyof ProductPatch, string> = {
  sku: "sku",
  name: "name",
  description: "description",
  category: "category",
  priceCents: "price_cents",
  stock: "stock",
};

function toProduct(r: Row): Product {
  return {
    id: r.id,
    sku: r.sku,
    name: r.name,
    description: r.description,
    category: r.category,
    priceCents: r.price_cents,
    stock: r.stock,
    version: r.version,
    createdAt: new Date(r.created_at).toISOString(),
    updatedAt: new Date(r.updated_at).toISOString(),
  };
}

function isUniqueViolation(err: unknown): boolean {
  return err instanceof Error && /UNIQUE constraint failed/i.test(err.message);
}

export class SqliteProductRepository implements ProductRepository {
  private readonly insertStmt: StatementSync;
  private readonly getStmt: StatementSync;
  private readonly deleteStmt: StatementSync;
  private readonly listStmts = new Map<string, StatementSync>();

  constructor(private readonly db: DatabaseSync) {
    this.insertStmt = db.prepare(
      `INSERT INTO products (id, sku, name, description, category, price_cents, stock, version, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?) RETURNING ${COLUMNS}`,
    );
    this.getStmt = db.prepare(`SELECT ${COLUMNS} FROM products WHERE id = ?`);
    this.deleteStmt = db.prepare("DELETE FROM products WHERE id = ?");
  }

  async create(input: NewProduct): Promise<Product> {
    const now = Date.now();
    try {
      const row = this.insertStmt.get(
        randomUUID(),
        input.sku,
        input.name,
        input.description,
        input.category,
        input.priceCents,
        input.stock,
        now,
        now,
      ) as unknown as Row;
      return toProduct(row);
    } catch (err) {
      if (isUniqueViolation(err)) throw new ConflictError(`SKU '${input.sku}' already exists`);
      throw err;
    }
  }

  async get(id: string): Promise<Product | null> {
    const row = this.getStmt.get(id) as unknown as Row | undefined;
    return row ? toProduct(row) : null;
  }

  async list(q: ListQuery): Promise<Page<Product>> {
    const where: string[] = [];
    const params: (string | number)[] = [];

    if (q.category !== undefined) {
      where.push("category = ?");
      params.push(q.category);
    }
    if (q.minPrice !== undefined) {
      where.push("price_cents >= ?");
      params.push(q.minPrice);
    }
    if (q.maxPrice !== undefined) {
      where.push("price_cents <= ?");
      params.push(q.maxPrice);
    }

    const { col, dir, field } = SORT_SQL[q.sort];
    if (q.cursor) {
      const c = decodeCursor(q.cursor, q.sort);
      // Keyset (a.k.a. seek) pagination: cost is independent of page depth, unlike OFFSET.
      where.push(`(${col}, id) ${dir === "ASC" ? ">" : "<"} (?, ?)`);
      params.push(c.v, c.id);
    }

    const sql =
      `SELECT ${COLUMNS} FROM products` +
      (where.length ? ` WHERE ${where.join(" AND ")}` : "") +
      ` ORDER BY ${col} ${dir}, id ${dir} LIMIT ?`;

    // Statements are cached per SQL shape (a small, bounded set: filter presence x sort), so
    // each request skips SQL parsing and planning.
    let stmt = this.listStmts.get(sql);
    if (!stmt) {
      stmt = this.db.prepare(sql);
      this.listStmts.set(sql, stmt);
    }

    // Fetch one extra row to learn whether another page exists without a COUNT(*).
    const rows = stmt.all(...params, q.limit + 1) as unknown as Row[];
    const hasMore = rows.length > q.limit;
    const pageRows = hasMore ? rows.slice(0, q.limit) : rows;
    const last = pageRows[pageRows.length - 1];

    return {
      items: pageRows.map(toProduct),
      nextCursor:
        hasMore && last
          ? encodeCursor({ s: q.sort, v: last[field] as number, id: last.id })
          : null,
    };
  }

  async update(id: string, patch: ProductPatch, expectedVersion?: number): Promise<Product> {
    const sets: string[] = [];
    const params: (string | number)[] = [];
    for (const [key, value] of Object.entries(patch) as [keyof ProductPatch, string | number][]) {
      sets.push(`${PATCH_COLUMNS[key]} = ?`);
      params.push(value);
    }
    sets.push("version = version + 1", "updated_at = ?");
    params.push(Date.now(), id);

    let sql = `UPDATE products SET ${sets.join(", ")} WHERE id = ?`;
    if (expectedVersion !== undefined) {
      sql += " AND version = ?";
      params.push(expectedVersion);
    }
    sql += ` RETURNING ${COLUMNS}`;

    let row: Row | undefined;
    try {
      // Single atomic statement: no read-modify-write race between concurrent updaters.
      row = this.db.prepare(sql).get(...params) as unknown as Row | undefined;
    } catch (err) {
      if (isUniqueViolation(err)) throw new ConflictError("SKU already exists");
      throw err;
    }
    if (row) return toProduct(row);

    // No row updated: distinguish "missing" from "stale version".
    if (!this.getStmt.get(id)) throw new NotFoundError();
    throw new PreconditionFailedError();
  }

  async delete(id: string): Promise<boolean> {
    return Number(this.deleteStmt.run(id).changes) > 0;
  }

  close(): void {
    this.db.close();
  }
}
