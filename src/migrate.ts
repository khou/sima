import pg from "pg";
import { migrate } from "./db.js";
import { configSchema } from "./config.js";
import { pgOptions } from "./db-ssl.js";
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL required");
const mode = configSchema.shape.DATABASE_SSL.safeParse(process.env.DATABASE_SSL);
if (!mode.success) throw new Error("Invalid configuration: DATABASE_SSL");
const pool = new pg.Pool(pgOptions(process.env.DATABASE_URL, mode.data));
try {
  await migrate(pool);
} finally {
  await pool.end();
}
