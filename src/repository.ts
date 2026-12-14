import type { ListQuery, NewProduct, Page, Product, ProductPatch } from "./domain.js";

/**
 * Storage port. Async on purpose so the SQLite adapter can be swapped for
 * Postgres (or anything else) without touching the HTTP layer.
 */
export interface ProductRepository {
  create(input: NewProduct): Promise<Product>;
  get(id: string): Promise<Product | null>;
  list(query: ListQuery): Promise<Page<Product>>;
  /**
   * Applies a partial update. Throws NotFoundError, PreconditionFailedError
   * (when expectedVersion is given and stale) or ConflictError (duplicate SKU).
   */
  update(id: string, patch: ProductPatch, expectedVersion?: number): Promise<Product>;
  delete(id: string): Promise<boolean>;
  close(): void;
}
