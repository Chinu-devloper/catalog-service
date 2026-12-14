import { z } from "zod";

export const SORTS = ["created_desc", "price_asc", "price_desc"] as const;
export type Sort = (typeof SORTS)[number];

/** Money is stored in minor units (cents) as integers: no float rounding, cheap range scans. */
const priceCents = z.number().int().min(0).max(1_000_000_000);

const category = z
  .string()
  .trim()
  .toLowerCase()
  .min(1)
  .max(100);

export const createProductSchema = z
  .object({
    sku: z.string().trim().min(1).max(64),
    name: z.string().trim().min(1).max(200),
    description: z.string().max(5000).default(""),
    category,
    priceCents,
    stock: z.number().int().min(0).max(1_000_000_000).default(0),
  })
  .strict();

export const patchProductSchema = z
  .object({
    sku: createProductSchema.shape.sku,
    name: createProductSchema.shape.name,
    description: z.string().max(5000),
    category,
    priceCents,
    stock: z.number().int().min(0).max(1_000_000_000),
  })
  .partial()
  .strict()
  .refine((v) => Object.keys(v).length > 0, { message: "At least one field is required" });

export const listQuerySchema = z
  .object({
    category: category.optional(),
    minPrice: z.coerce.number().int().min(0).optional(),
    maxPrice: z.coerce.number().int().min(0).optional(),
    sort: z.enum(SORTS).default("created_desc"),
    limit: z.coerce.number().int().min(1).max(100).default(20),
    cursor: z.string().max(500).optional(),
  })
  .strict()
  .refine((q) => q.minPrice === undefined || q.maxPrice === undefined || q.minPrice <= q.maxPrice, {
    message: "minPrice must be <= maxPrice",
    path: ["minPrice"],
  });

export const idParamSchema = z.object({ id: z.string().uuid() });

export type NewProduct = z.infer<typeof createProductSchema>;
export type ProductPatch = z.infer<typeof patchProductSchema>;
export type ListQuery = z.infer<typeof listQuerySchema>;

export interface Product {
  id: string;
  sku: string;
  name: string;
  description: string;
  category: string;
  priceCents: number;
  stock: number;
  /** Incremented on every update; used for optimistic concurrency (ETag / If-Match). */
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}
