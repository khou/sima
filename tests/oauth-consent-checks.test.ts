import { expect, test } from "vitest";
import { fixture, consentCallback } from "./helpers.js";
import { hash } from "../src/db.js";
const f = fixture();

test("returning page encodes client name and callback attributes", async () => {
  const h = await f.human(63);
  const uri = "https://example.com/a'b/callback?copy=1";
  const client = await f.register(`<img src=x onerror=alert(1)>"'`, uri);
  const authorization = await f.authorize(client, h, { redirect_uri: uri });
  expect(authorization.status).toBe(200);
  const id = (await authorization.text()).match(/name="id" value="([^"]+)"/)![1];
  const response = await f.form(h, "/consent", { id, decision: "approve" });
  const html = await response.clone().text();
  const href = html.match(/<a class="primary" href="([^"]+)">Continue<\/a>/)?.[1];
  const meta = html.match(/<meta http-equiv="refresh" content="([^"]+)">/)?.[1];
  for (const raw of [href, meta]) {
    expect(Boolean(raw?.match(/https:\/\/example\.com\/a&#39;b\/callback\?copy=1(?:&amp;(?:state=client-state|code=[A-Za-z0-9_-]+|iss=[^&]+)){3}$/))).toBe(true);
    expect(Boolean(raw?.includes("&amp;code="))).toBe(true);
    expect(Boolean(raw?.includes("&amp;state="))).toBe(true);
  }
  expect(html.includes("<img")).toBe(false);
  const encoded = "Returning to &lt;img src=x onerror=alert(1)&gt;&quot;&#39;…";
  expect(html.includes("<title>" + encoded + "</title>")).toBe(true);
  expect(html.includes("<h1>" + encoded + "</h1>")).toBe(true);
  const callback = await consentCallback(response);
  expect(callback.searchParams.get("copy")).toBe("1");
  expect(callback.searchParams.get("iss")).toBe(f.base + "/");
  expect(callback.searchParams.get("state")).toBe("client-state");
  expect(Boolean(callback.searchParams.get("code"))).toBe(true);
});

test("expired authorization code is not returned by repeat approval or accepted at token endpoint", async () => {
  const h = await f.human(64);
  const client = await f.register();
  const id = await f.consentId(client, h);
  const approve = () => f.form(h, "/consent", { id, decision: "approve" });
  const code = (await consentCallback(await approve())).searchParams.get("code")!;
  expect(Boolean(code)).toBe(true);
  expect((await f.pool.query(
    "UPDATE oauth_codes SET expires_at=now()-interval '1 second' WHERE hash=$1",
    [hash(code)],
  )).rowCount).toBe(1);
  const repeated = await approve();
  expect(repeated.status).toBe(200);
  const html = await repeated.text();
  expect(html.includes("Connection already approved")).toBe(true);
  expect(html.includes("code=")).toBe(false);
  expect((await f.exchange(client, code)).status).toBe(400);
});

test("wrong client cannot consume another client's authorization code", async () => {
  const h = await f.human(65);
  const a = await f.register("Client A");
  const b = await f.register("Client B");
  const code = await f.code(a, h);
  expect((await f.exchange(b, code)).status).toBe(400);
  expect((await f.pool.query("SELECT 1 FROM oauth_codes WHERE hash=$1", [hash(code)])).rowCount).toBe(1);
  expect((await f.exchange(a, code)).status).toBe(200);
});

test("authorization and token endpoints reject a foreign resource", async () => {
  const h = await f.human(66);
  const client = await f.register();
  const foreign = "https://other.example/mcp";
  const code = await f.code(client, h);
  expect((await f.exchange(client, code, { resource: foreign })).status).toBe(400);
  expect((await f.exchange(client, code, { resource: f.base + "/mcp" })).status).toBe(200);

  // The reverse mismatch cannot issue a code: a foreign resource is rejected
  // at authorization, before consent is created.
  const response = await f.authorize(client, h, { resource: foreign });
  if (response.status === 302 || response.status === 303) {
    const location = new URL(response.headers.get("location")!);
    expect(Boolean(location.searchParams.get("error"))).toBe(true);
    expect(location.searchParams.has("code")).toBe(false);
  } else {
    expect(response.status).toBe(400);
  }
});

test("removed bot's authorization code is not returned by repeat approval or accepted at token endpoint", async () => {
  const h = await f.human(67);
  const client = await f.register();
  const id = await f.consentId(client, h);
  const approve = () => f.form(h, "/consent", { id, decision: "approve" });
  const code = (await consentCallback(await approve())).searchParams.get("code")!;
  expect(Boolean(code)).toBe(true);
  expect((await f.pool.query(
    "UPDATE bots b SET removed=true FROM oauth_codes c WHERE c.hash=$1 AND b.workspace_id=c.workspace_id AND b.id=c.bot_id",
    [hash(code)],
  )).rowCount).toBe(1);
  const repeated = await approve();
  expect(repeated.status).toBe(200);
  const html = await repeated.text();
  expect(html.includes("Connection already approved")).toBe(true);
  expect(html.includes("code=")).toBe(false);
  expect((await f.exchange(client, code)).status).toBe(400);
});

test("approval rechecks consent expiry after waiting for the consent row lock", async () => {
  const h = await f.human(68);
  const client = await f.register();
  const id = await f.consentId(client, h);
  const held = await f.pool.connect();
  let approval: Promise<Response> | undefined;
  try {
    await held.query("BEGIN");
    const locked = await held.query("SELECT * FROM consents WHERE hash=$1 FOR UPDATE", [hash(id)]);
    expect(locked.rowCount).toBe(1);
    const workspace = locked.rows[0].workspace_id;
    expect((await held.query(
      "UPDATE consents SET expires_at=now()-interval '1 second' WHERE hash=$1",
      [hash(id)],
    )).rowCount).toBe(1);
    const pid = (await held.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
    approval = f.form(h, "/consent", { id, decision: "approve" });
    // Observe a rejection during polling; the original promise is awaited below.
    void approval.catch(() => {});
    const deadline = Date.now() + 3000;
    let waiting = false;
    while (Date.now() < deadline) {
      const result = await f.pool.query(
        "SELECT 1 FROM pg_stat_activity WHERE wait_event_type='Lock' AND $1=ANY(pg_blocking_pids(pid))",
        [pid],
      );
      if (result.rowCount) {
        waiting = true;
        break;
      }
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    expect(waiting).toBe(true);
    await held.query("COMMIT");
    expect((await approval).status).toBe(400);
    expect((await f.pool.query("SELECT 1 FROM oauth_codes WHERE workspace_id=$1", [workspace])).rowCount).toBe(0);
  } finally {
    try {
      await held.query("ROLLBACK");
    } finally {
      held.release();
      await approval;
    }
  }
}, 10000);
