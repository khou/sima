import type { Server } from "node:http";
import type pg from "pg";
import { createApp } from "../src/app.js";

export class CheckError extends Error {}
export function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new CheckError(message);
}
export async function listen(server: Server, host = "localhost") {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, host, resolve);
  });
  const address = server.address();
  check(address && typeof address !== "string", "Missing listener");
  return address.port;
}
export async function close(server: Server) {
  if (!server.listening) return;
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}
export async function startLocalApp(pool: pg.Pool, database: string, appServer: Server, mock: Server,
  user = async () => ({ id: Date.now(), login: "e2e-human" })) {
  const port = await listen(appServer);
  const base = "http://localhost:" + port;
  const mockBase = "http://localhost:" + await listen(mock);
  let nextCode = 0;
  mock.on("request", (req, res) => {
    const url = new URL(req.url ?? "/", mockBase);
    const state = url.searchParams.get("state");
    if (url.pathname !== "/login/oauth/authorize" || !state) {
      res.writeHead(400).end();
      return;
    }
    const callback = new URL(base + "/auth/github/callback");
    callback.search = new URLSearchParams({ code: String(++nextCode), state }).toString();
    res.writeHead(302, { location: callback.href }).end();
  });
  const app = createApp(pool, {
    DATABASE_URL: database, PUBLIC_URL: base, PORT: port,
    GITHUB_CLIENT_ID: "local-test", GITHUB_CLIENT_SECRET: "local-test",
    SIMA_COOKIE_KEY: Buffer.from("Fixed public SIMA test fixture: 0123456789 ABCDE").toString("base64"),
  }, {
    url: (state) => mockBase + "/login/oauth/authorize?" + new URLSearchParams({ state }),
    user,
  });
  appServer.on("request", app);
  return { base, port, app };
}
export async function seedMobileCards(pool: pg.Pool, botId: string, count: number) {
  await pool.query(`WITH seeded AS (
    INSERT INTO cards(workspace_id,kind,subject,status,bot_id,creator_kind,creator_name,live_line)
    SELECT workspace_id,'thread',subject || ' ' || n,status,b.id,'bot',name,live_line FROM bots b
    CROSS JOIN (VALUES ('input','Confirm release checklist','Waiting for your decision'),
      ('progress','Prepare weekly report','Collecting results'),('review','Review updated copy','Waiting for review'),
      ('done','Publish help article','Completed')) AS stages(status,subject,live_line)
    CROSS JOIN generate_series(1,$2::int) n WHERE b.id=$1 RETURNING *
  ) INSERT INTO questions(workspace_id,card_id,bot_id,question,options,context)
    SELECT workspace_id,id,bot_id,'Ready to proceed?','["Yes","No"]','Choose the next step or enter your own answer.'
    FROM seeded WHERE status='input'`, [botId, count]);
}
