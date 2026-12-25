import { expect, test, vi } from "vitest";
import { fixture } from "./helpers.js";
import { cleanup, hash, migrate } from "../src/db.js";
const f = fixture("https://sima.example");

test("HTTPS cookies and HSTS; database health and cleanup", async () => {
  const login = await f.req("/login");
  expect(login.headers.get("strict-transport-security")).toBe(
    "max-age=31536000",
  );
  expect(login.headers.get("set-cookie")).toMatch(
    /^__Host-login_state=.*Path=\/.*Secure/,
  );
  const cb = await f.login(50);
  const cookie = cb.headers
    .getSetCookie()
    .find((x) => x.startsWith("__Host-session="))!;
  expect(cookie).toMatch(/Path=\/.*Secure/);
  expect(cookie).not.toContain("Domain=");
  const h = await f.human(51);
  await f.pool.query(
    "UPDATE web_sessions SET expires_at=now()-interval '1 second' WHERE token_hash=$1",
    [hash(h.cookie.split("=")[1])],
  );
  const unused = await f.register("Unused");
  const retained = await f.register("Retained");
  const w = (await f.pool.query("SELECT id FROM workspaces LIMIT 1")).rows[0]
    .id;
  await f.pool.query(
    "INSERT INTO bots(workspace_id,client_id,name) VALUES($1,$2,'Retained')",
    [w, retained],
  );
  await f.pool.query(
    "UPDATE oauth_clients SET created_at=now()-interval '31 days' WHERE client_id=ANY($1)",
    [[unused, retained]],
  );
  const bot = (
    await f.pool.query("SELECT id FROM bots WHERE client_id=$1", [retained])
  ).rows[0].id;
  await f.pool.query(
    "INSERT INTO consents VALUES('expired',$1,$2,'{}',now()-interval '1 second')",
    [w, retained],
  );
  await f.pool.query(
    "INSERT INTO oauth_codes VALUES('expired',$1,$2,'challenge','https://example.com',NULL,now()-interval '1 second')",
    [w, bot],
  );
  await f.pool.query(
    "INSERT INTO oauth_tokens(hash,workspace_id,bot_id,kind,expires_at,grant_id,grant_expires_at,used) VALUES('old',$1,$2,'refresh',now()-interval '1 day',gen_random_uuid(),now()+interval '1 day',true),('expired',$1,$2,'refresh',now()-interval '1 day',gen_random_uuid(),now()-interval '1 second',true)",
    [w, bot],
  );
  await f.pool.query(
    "INSERT INTO mcp_webhook_cancellations(id,cancelled_at) VALUES('old',now()-interval '61 minutes'),('recent',now())",
  );
  await cleanup(f.pool);
  expect((await f.pool.query("SELECT id FROM mcp_webhook_cancellations")).rows).toEqual([{ id: "recent" }]);
  expect((await f.pool.query("SELECT hash FROM oauth_tokens")).rows).toEqual([
    { hash: "old" },
  ]);
  expect((await f.pool.query("SELECT * FROM consents")).rowCount).toBe(0);
  expect((await f.pool.query("SELECT * FROM oauth_codes")).rowCount).toBe(0);
  expect((await f.pool.query("SELECT to_regclass('login_states') AS relation")).rows[0].relation).toBeNull();
  expect(
    (await f.pool.query("SELECT client_id FROM oauth_clients")).rows,
  ).toEqual([{ client_id: retained }]);
  expect(
    (await f.req("/api/board", { headers: { cookie: h.cookie } })).status,
  ).toBe(401);
  await migrate(f.pool);
  expect(
    (await f.pool.query("SELECT name FROM schema_migrations ORDER BY name"))
      .rows,
  ).toEqual([{ name: "001_core.sql" }, { name: "002_review.sql" }, { name: "003_delivery_login.sql" }, { name: "004_bot_name.sql" }, { name: "005_done_at.sql" }, { name: "006_project.sql" }, { name: "007_bot_avatars.sql" }, { name: "008_client_assertions.sql" }, { name: "009_card_context.sql" }, { name: "010_workspace_theme.sql" }, { name: "011_items.sql" }, { name: "012_push_webhooks.sql" }, { name: "013_card_progress.sql" }, { name: "014_mcp_events.sql" }, { name: "015_mcp_webhook_recovery.sql" }, { name: "016_mcp_webhook_termination.sql" }, { name: "017_mcp_stale_before_update.sql" }, { name: "018_mcp_webhook_generation.sql" }, { name: "019_mcp_webhook_cancellations.sql" }, { name: "020_mcp_webhook_renewal.sql" }, { name: "021_structured_cards.sql" }, { name: "022_card_messages_and_tasks.sql" }, { name: "023_approvals.sql" }]);
  const spy = vi
    .spyOn(f.pool, "query")
    .mockRejectedValueOnce(new Error("unavailable"));
  try {
    expect((await f.req("/healthz")).status).toBe(503);
  } finally {
    spy.mockRestore();
  }
});

import { startServer } from "../src/server.js";
import { database } from "./helpers.js";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
test("server bounds Postgres connections and shuts down HTTP and pool", async () => {
  const { server, pool, shutdown } = await startServer({
    DATABASE_URL: database,
    PUBLIC_URL: "http://localhost",
    GITHUB_CLIENT_ID: "test",
    GITHUB_CLIENT_SECRET: "test",
    SIMA_COOKIE_KEY: Buffer.from("Fixed public SIMA test fixture: 0123456789 ABCDE").toString("base64"),
    PORT: 0,
  });
  try {
    if (!server.listening) await once(server, "listening");
    expect(pool.options.max).toBe(10);
    expect(pool.options.connectionTimeoutMillis).toBe(5000);
    expect(
      (await pool.query("SHOW statement_timeout")).rows[0].statement_timeout,
    ).toBe("10s");
    const address = server.address() as { port: number };
    expect(
      (await fetch("http://127.0.0.1:" + address.port + "/healthz")).status,
    ).toBe(200);
  } finally {
    await shutdown();
  }
  expect(server.listening).toBe(false);
  await expect(pool.query("SELECT 1")).rejects.toThrow();
  await shutdown();
});

test("deployment uses the server entry point and health check", async () => {
  const docker = await readFile("Dockerfile", "utf8");
  expect(docker).toContain('CMD ["node","dist/server.js"]');
  expect(docker).not.toContain("npm run migrate");
  const fly = await readFile("fly.toml", "utf8");
  for (const setting of [
    'app = "sima"',
    'PORT = "8080"',
    "internal_port = 8080",
    "force_https = true",
    'path = "/healthz"',
  ])
    expect(fly).toContain(setting);
});
