import pg from "pg";
import { migrate } from "./db.js";
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL required");
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
try {
  await migrate(pool);
} finally {
  await pool.end();
}
