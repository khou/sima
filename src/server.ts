import { recordStale } from "./event-log.js";
import { deliverWebhooks } from "./event-webhooks.js";
import { startPushTimer } from "./push.js";
import { logFailure } from "./log.js";
import pg from "pg";
import { configSchema, type Config } from "./config.js";
import { migrate, cleanup } from "./db.js";
import { createApp } from "./app.js";
import { pgOptions } from "./db-ssl.js";

export async function startServer(config: Config) {
  const pool = new pg.Pool({
    ...pgOptions(config.DATABASE_URL, config.DATABASE_SSL),
    max: 10,
    connectionTimeoutMillis: 5000,
    options: "-c statement_timeout=10000",
  });
  pool.on("error", (err) => logFailure(err, 500, undefined, undefined, "pool"));
  await migrate(pool);
  const pushTimer = startPushTimer(pool);
  let delivery: Promise<void> | undefined;
  const deliveryTimer = setInterval(() => {
    delivery ??= deliverWebhooks(pool, config.PUBLIC_URL)
      .catch(err => { logFailure(err, 500, undefined, undefined, "events/webhook"); })
      .finally(() => { delivery = undefined; });
  }, 1000).unref();
  let staleTimer = setTimeout(scanStale, 60_000).unref();
  async function scanStale() {
    const full = await recordStale(pool).catch(err => { logFailure(err, 500, undefined, undefined, "events/stale"); });
    if (!stopping) staleTimer = setTimeout(scanStale, full ? 0 : 60_000).unref();
  }
  const timer = setInterval(() => {
    void cleanup(pool).catch((err: unknown) =>
      logFailure(err, 500, undefined, undefined, "cleanup"),
    );
  }, 3600000).unref();
  const app = createApp(pool, config);
  const server = app.listen(config.PORT, "0.0.0.0");
  let stopping: Promise<void> | undefined;
  function shutdown() {
    return (stopping ??= (async () => {
      clearInterval(timer);
      clearInterval(pushTimer);
      clearInterval(deliveryTimer);
      clearTimeout(staleTimer);
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      await app.boardEvents.close();
      await Promise.all([closed, delivery]);
      await pool.end();
    })());
  }
  return { server, pool, shutdown };
}

if (import.meta.main) {
  const parsed = configSchema.safeParse(process.env);
  if (!parsed.success) {
    const names = [...new Set(parsed.error.issues.map(issue => issue.path[0]))];
    const messages = [];
    if (names.includes("SIMA_COOKIE_KEY")) {
      messages.push("SIMA_COOKIE_KEY is missing or weak. Generate it with: openssl rand -base64 48");
    }
    const other = names.filter(name => name !== "SIMA_COOKIE_KEY");
    if (other.length) messages.push("Invalid configuration: " + other.join(", "));
    console.error(messages.join("; "));
    process.exit(1);
  }
  const { shutdown } = await startServer(parsed.data);
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}
