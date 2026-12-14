import { buildApp } from "./app.js";
import { TtlLruCache } from "./cache.js";
import { CachedProductRepository } from "./cachedRepository.js";
import { loadConfig } from "./config.js";
import { openDatabase } from "./db.js";
import type { Product } from "./domain.js";
import { SqliteProductRepository } from "./sqliteRepository.js";

const config = loadConfig();
const repo = new CachedProductRepository(
  new SqliteProductRepository(openDatabase(config.dbPath)),
  new TtlLruCache<string, Product>(config.cacheMaxEntries, config.cacheTtlMs),
);
const app = buildApp({ repo, logLevel: config.logLevel, apiKey: config.apiKey });
if (!config.apiKey) app.log.warn("API_KEY is not set: write endpoints are unauthenticated");

let shuttingDown = false;
async function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  app.log.info({ signal }, "shutting down");
  try {
    await app.close(); // stop accepting, drain in-flight requests
    repo.close();
    process.exit(0);
  } catch (err) {
    app.log.error({ err }, "error during shutdown");
    process.exit(1);
  }
}
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));

try {
  await app.listen({ host: config.host, port: config.port });
} catch (err) {
  app.log.error({ err }, "failed to start");
  process.exit(1);
}
