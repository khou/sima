import pg from "pg";
import { configSchema } from "./config.js";
import { migrate } from "./db.js";
import { createApp } from "./app.js";
const config = configSchema.parse(process.env);
const pool = new pg.Pool({ connectionString: config.DATABASE_URL });
await migrate(pool);
createApp(pool, config).listen(config.PORT, "0.0.0.0");
