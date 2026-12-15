import { createHash, timingSafeEqual } from "node:crypto";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { ZodError } from "zod";
import {
  createProductSchema,
  idParamSchema,
  listQuerySchema,
  patchProductSchema,
  type Product,
} from "./domain.js";
import { AppError, NotFoundError, UnauthorizedError, ValidationError } from "./errors.js";
import type { ProductRepository } from "./repository.js";

export interface AppOptions {
  repo: ProductRepository;
  logLevel?: string;
  /** When set, mutating requests must send `Authorization: Bearer <apiKey>`. Reads stay public. */
  apiKey?: string;
}

const PRODUCT_CACHE_CONTROL = "public, max-age=60, stale-while-revalidate=30";
const LIST_CACHE_CONTROL = "public, max-age=15, stale-while-revalidate=15";

const productEtag = (p: Product) => `"${p.version}"`;

const sha256 = (s: string) => createHash("sha256").update(s).digest();

function hasValidKey(header: string | undefined, apiKey: string): boolean {
  const token = /^Bearer (.+)$/.exec(header ?? "")?.[1];
  // Compare fixed-length digests so the check is constant-time regardless of input length.
  return token !== undefined && timingSafeEqual(sha256(token), sha256(apiKey));
}

/** Accepts `"3"`, `W/"3"` or `3`. `*` / absent means "no precondition". */
function parseIfMatch(header: string | undefined): number | undefined {
  if (header === undefined || header.trim() === "*") return undefined;
  const m = /^(?:W\/)?"?(\d+)"?$/.exec(header.trim());
  if (!m) throw new ValidationError("If-Match must be a product ETag, e.g. \"3\"");
  return Number(m[1]);
}

function etagMatches(header: string | string[] | undefined, etag: string): boolean {
  if (!header) return false;
  const raw = Array.isArray(header) ? header.join(",") : header;
  return raw.split(",").some((t) => {
    const tag = t.trim().replace(/^W\//, "");
    return tag === "*" || tag === etag;
  });
}

/** Sends `body` with validators, answering 304 when the client's copy is current. */
function sendCacheable(
  req: FastifyRequest,
  reply: FastifyReply,
  body: unknown,
  etag: string,
  cacheControl: string,
) {
  reply.header("ETag", etag).header("Cache-Control", cacheControl);
  if (etagMatches(req.headers["if-none-match"], etag)) return reply.code(304).send();
  return reply.send(body);
}

export function buildApp({ repo, logLevel = "info", apiKey }: AppOptions): FastifyInstance {
  const app = Fastify({ logger: logLevel === "silent" ? false : { level: logLevel }, bodyLimit: 64 * 1024 });

  if (apiKey) {
    app.addHook("onRequest", async (req) => {
      if (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS") return;
      if (!hasValidKey(req.headers.authorization, apiKey)) throw new UnauthorizedError();
    });
  }

  // Many clients send `Content-Type: application/json` on bodyless requests (e.g. DELETE);
  // Fastify rejects those by default. Treat an empty body as "no body".
  app.addContentTypeParser("application/json", { parseAs: "string" }, (_req, body, done) => {
    const text = body as string;
    if (text.trim() === "") return done(null, undefined);
    try {
      done(null, JSON.parse(text));
    } catch {
      done(new ValidationError("Request body is not valid JSON"), undefined);
    }
  });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof ZodError) {
      const details = err.issues.map((i) => ({ path: i.path.join("."), message: i.message }));
      return reply.code(400).send({ error: { code: "validation_error", message: "Invalid request", details } });
    }
    if (err instanceof AppError) {
      return reply
        .code(err.status)
        .send({ error: { code: err.code, message: err.message, details: err.details } });
    }
    const e = err as { statusCode?: number; message?: string };
    if (e.statusCode && e.statusCode >= 400 && e.statusCode < 500) {
      // Fastify's own client errors (malformed JSON, payload too large, ...)
      return reply.code(e.statusCode).send({ error: { code: "bad_request", message: e.message } });
    }
    req.log.error({ err }, "unhandled error");
    return reply.code(500).send({ error: { code: "internal_error", message: "Internal server error" } });
  });

  app.setNotFoundHandler((_req, reply) =>
    reply.code(404).send({ error: { code: "not_found", message: "Route not found" } }),
  );

  app.get("/", async () => ({
    service: "catalog-service",
    endpoints: { health: "/healthz", products: "/v1/products" },
  }));

  app.get("/healthz", async () => ({ status: "ok" }));

  app.post("/v1/products", async (req, reply) => {
    const input = createProductSchema.parse(req.body);
    const product = await repo.create(input);
    return reply
      .code(201)
      .header("Location", `/v1/products/${product.id}`)
      .header("ETag", productEtag(product))
      .send(product);
  });

  app.get("/v1/products", async (req, reply) => {
    const query = listQuerySchema.parse(req.query);
    const page = await repo.list(query);
    // Serialize once: the same string feeds the ETag hash and the response body.
    const payload = JSON.stringify({ items: page.items, nextCursor: page.nextCursor });
    const etag = `"${createHash("sha1").update(payload).digest("base64url")}"`;
    reply.type("application/json; charset=utf-8");
    return sendCacheable(req, reply, payload, etag, LIST_CACHE_CONTROL);
  });

  app.get("/v1/products/:id", async (req, reply) => {
    const { id } = idParamSchema.parse(req.params);
    const product = await repo.get(id);
    if (!product) throw new NotFoundError();
    return sendCacheable(req, reply, product, productEtag(product), PRODUCT_CACHE_CONTROL);
  });

  app.patch("/v1/products/:id", async (req, reply) => {
    const { id } = idParamSchema.parse(req.params);
    const patch = patchProductSchema.parse(req.body);
    const expectedVersion = parseIfMatch(req.headers["if-match"]);
    const product = await repo.update(id, patch, expectedVersion);
    return reply.header("ETag", productEtag(product)).send(product);
  });

  app.delete("/v1/products/:id", async (req, reply) => {
    const { id } = idParamSchema.parse(req.params);
    if (!(await repo.delete(id))) throw new NotFoundError();
    return reply.code(204).send();
  });

  return app;
}
