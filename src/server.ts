import { logFailure } from "./log.js";
import pg from "pg";
import { configSchema, type Config } from "./config.js";
import { migrate, cleanup } from "./db.js";
import { createApp } from "./app.js";

export async function startServer(config: Config) {
  const pool = new pg.Pool({
    connectionString: config.DATABASE_URL,
    max: 10,
    connectionTimeoutMillis: 5000,
    options: "-c statement_timeout=10000",
  });
  pool.on("error", (err) => logFailure(err, 500, undefined, undefined, "pool"));
  await migrate(pool);
  const timer = setInterval(() => {
    void cleanup(pool).catch((err: unknown) =>
      logFailure(err, 500, undefined, undefined, "cleanup"),
    );
  }, 3600000).unref();
  const server = createApp(pool, config).listen(config.PORT, "0.0.0.0");
  let stopping: Promise<void> | undefined;
  function shutdown() {
    return (stopping ??= (async () => {
      clearInterval(timer);
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await pool.end();
    })());
  }
  return { server, pool, shutdown };
}

if (import.meta.main) {
  const { shutdown } = await startServer(configSchema.parse(process.env));
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}
