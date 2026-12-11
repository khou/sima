import pg from "pg";
import { expect, test } from "vitest";
import { pgOptions } from "../src/db-ssl.js";
import { database } from "./helpers.js";

test("connects to the test database using pgOptions", async () => {
  const pool = new pg.Pool(pgOptions(database));
  try {
    const { rows } = await pool.query("SELECT 1 AS ok");
    expect(rows).toEqual([{ ok: 1 }]);
  } finally {
    await pool.end();
  }
});
