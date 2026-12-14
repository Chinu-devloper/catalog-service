function int(name: string, fallback: number, min = 0): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min) {
    throw new Error(`Invalid env ${name}=${raw}: expected integer >= ${min}`);
  }
  return n;
}

export interface Config {
  host: string;
  port: number;
  dbPath: string;
  cacheMaxEntries: number;
  cacheTtlMs: number;
  logLevel: string;
  apiKey: string | undefined;
}

export function loadConfig(): Config {
  return {
    host: process.env.HOST ?? "0.0.0.0",
    port: int("PORT", 3000, 0),
    dbPath: process.env.DB_PATH ?? "./data/catalog.db",
    cacheMaxEntries: int("CACHE_MAX_ENTRIES", 50_000, 1),
    cacheTtlMs: int("CACHE_TTL_MS", 60_000, 1),
    logLevel: process.env.LOG_LEVEL ?? "info",
    apiKey: process.env.API_KEY || undefined,
  };
}
