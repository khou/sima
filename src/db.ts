import pg from "pg";
import { createHash, randomBytes } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
export const hash = (value: string) =>
  createHash("sha256").update(value).digest("hex");
export const token = () => randomBytes(32).toString("base64url");
export type DB = pg.Pool | pg.PoolClient;
export async function notifyBoard(db: DB, workspaceId: string) {
  await db.query("SELECT pg_notify('sima_board', $1)", [workspaceId]);
}
export async function tx<T>(
  pool: pg.Pool,
  fn: (db: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    const result = await fn(db);
    await db.query("COMMIT");
    return result;
  } catch (e) {
    await db.query("ROLLBACK");
    throw e;
  } finally {
    db.release();
  }
}
export async function migrate(pool: pg.Pool) {
  await tx(pool, async (db) => {
    await db.query("SELECT pg_advisory_xact_lock(716228)");
    await db.query(
      "CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY)",
    );
    const dir = new URL("../migrations/", import.meta.url);
    for (const name of (await readdir(dir))
      .filter((n) => /^\d+_.*\.sql$/.test(n))
      .sort()) {
      if (
        (
          await db.query("SELECT name FROM schema_migrations WHERE name=$1", [
            name,
          ])
        ).rowCount
      )
        continue;
      await db.query(await readFile(new URL(name, dir), "utf8"));
      await db.query("INSERT INTO schema_migrations(name) VALUES($1)", [name]);
    }
  });
}
export async function cardLimit(db: DB, w: string) {
  return (
    Number(
      (
        await db.query(
          "SELECT count(*) FROM cards c WHERE c.workspace_id=$1 AND c.kind<>'item' AND c.status IN ('progress','input','review') AND NOT EXISTS (SELECT 1 FROM bots b WHERE b.workspace_id=c.workspace_id AND b.id=c.bot_id AND b.removed)",
          [w],
        )
      ).rows[0].count,
    ) >= 2000
  );
}
export async function expireItems(db: DB, workspaceId?: string) {
  const { rows } = await db.query(
    `WITH expired AS (
       UPDATE questions q SET answer='expired',answered_at=statement_timestamp()
       FROM cards c WHERE c.workspace_id=q.workspace_id AND c.id=q.card_id
         AND ($1::uuid IS NULL OR c.workspace_id=$1) AND c.kind='item' AND c.status='input'
         AND c.expires_at<=statement_timestamp() AND q.answered_at IS NULL
       RETURNING q.card_id, q.answered_at
     )
     UPDATE cards c SET status='done',done_at=e.answered_at,updated_at=e.answered_at
     FROM expired e WHERE c.id=e.card_id RETURNING c.workspace_id`,
    [workspaceId ?? null],
  );
  for (const w of new Set(rows.map(c => c.workspace_id))) await notifyBoard(db, w);
}
export async function cleanup(pool: pg.Pool) {
  await expireItems(pool);
  for (const sql of [
    "DELETE FROM web_sessions WHERE expires_at<=now()",
    "DELETE FROM consents WHERE expires_at<=now()",
    "DELETE FROM oauth_codes WHERE expires_at<=now()",
    "DELETE FROM client_assertions WHERE expires_at<=now()",
    "DELETE FROM oauth_tokens WHERE grant_expires_at<=now() OR (kind='access' AND expires_at<=now())",
    "DELETE FROM oauth_clients c WHERE created_at<now()-interval '30 days' AND NOT EXISTS (SELECT 1 FROM bots WHERE client_id=c.client_id)",
  ])
    await pool.query(sql);
  await tx(pool, async (db) => {
    const expired = (
      await db.query(
        "SELECT id,workspace_id FROM cards WHERE status='done' AND kind IN ('thread','item') AND done_at < now() - interval '7 days' FOR UPDATE LIMIT 500",
      )
    ).rows;
    if (!expired.length) return;
    const ids = expired.map((card) => card.id);
    await db.query("DELETE FROM questions WHERE card_id=ANY($1::uuid[])", [ids]);
    await db.query("DELETE FROM cards WHERE id=ANY($1::uuid[])", [ids]);
    for (const w of new Set(expired.map((card) => card.workspace_id))) await notifyBoard(db, w);
  });
}
