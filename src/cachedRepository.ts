import { TtlLruCache } from "./cache.js";
import type { ListQuery, NewProduct, Page, Product, ProductPatch } from "./domain.js";
import type { ProductRepository } from "./repository.js";

/**
 * Read-through cache for point lookups (GET /products/:id), the hottest read path.
 * Writes refresh/evict the entry, and the TTL bounds staleness in the rare race
 * between a concurrent read-miss and a write. Listings are not cached here: their key
 * space is huge and any write can affect them, so they rely on HTTP caching instead.
 *
 * This cache is per-process. With multiple instances, swap in a shared cache (Redis)
 * behind the same decorator, or accept TTL-bounded staleness across instances.
 */
export class CachedProductRepository implements ProductRepository {
  constructor(
    private readonly inner: ProductRepository,
    private readonly cache: TtlLruCache<string, Product>,
  ) {}

  create(input: NewProduct): Promise<Product> {
    return this.inner.create(input);
  }

  async get(id: string): Promise<Product | null> {
    const hit = this.cache.get(id);
    if (hit) return hit;
    const product = await this.inner.get(id);
    if (product) this.put(product);
    return product;
  }

  list(query: ListQuery): Promise<Page<Product>> {
    return this.inner.list(query);
  }

  async update(id: string, patch: ProductPatch, expectedVersion?: number): Promise<Product> {
    const product = await this.inner.update(id, patch, expectedVersion);
    this.put(product);
    return product;
  }

  async delete(id: string): Promise<boolean> {
    const deleted = await this.inner.delete(id);
    this.cache.delete(id);
    return deleted;
  }

  close(): void {
    this.inner.close();
  }

  /** Never replace a newer cached version with an older one. */
  private put(product: Product): void {
    const existing = this.cache.peek(product.id);
    if (!existing || existing.version <= product.version) this.cache.set(product.id, product);
  }
}
