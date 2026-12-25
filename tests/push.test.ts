import { randomBytes } from "node:crypto";
import type pg from "pg";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { configSchema } from "../src/config.js";
import { getWebhook, pushAnswer, pushStale, registerPush, requestStatus, setWebhook } from "../src/push.js";
import { tx, type DB } from "../src/db.js";
import { recordStale } from "../src/event-log.js";
import { call, fixture, question } from "./helpers.js";

const url = "https://api2.cursor.sh/automations/webhook/test";
const secret = randomBytes(32).toString("base64url");
const post = vi.fn(async (_init: RequestInit) => new Response(null, { status: 204 }));
beforeEach(() => {
  vi.stubEnv("SIMA_PUSH_KEY", randomBytes(32).toString("base64"));
  vi.stubEnv("SIMA_PUSH_DISABLED", "0");
  const local = fetch;
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init: RequestInit = {}) =>
    String(input) === url ? post(init) : local(input, init));
  post.mockClear();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

test("registration encrypts the bearer and delivery retries without exposing the answer", async () => {
  const query = vi.fn().mockResolvedValueOnce({ rowCount: 1 });
  const db = { query } as unknown as DB;
  expect(await registerPush(db, "code", secret)).toBe(true);
  const encrypted = query.mock.calls[0][1][1];
  expect(encrypted.includes(secret)).toBe(false);
  query.mockResolvedValue({ rows: [{ secret: encrypted, url, owner: "A", card_id: "card", workspace_id: "w", title: "Task" }] });
  post.mockRejectedValueOnce(new Error()).mockResolvedValueOnce(new Response(null, { status: 503 }));
  await pushAnswer(db, "w", "question");
  expect(post).toHaveBeenCalledTimes(3);
  expect(post.mock.calls[2][0]).toMatchObject({
    method: "POST", redirect: "error", headers: { Authorization: "Bearer " + secret },
  });
  expect(JSON.parse(String(post.mock.calls[2][0].body))).toEqual({
    event: "answer", workspace_id: "w", card_id: "card", title: "Task", owner: "A",
    at: expect.any(String), hint: expect.stringContaining("check_answers"),
  });
});

async function statusPool(finalRowCount = 1) {
  const query = vi.fn().mockResolvedValueOnce({ rowCount: 1 }).mockResolvedValue({ rowCount: finalRowCount });
  const claim = vi.fn();
  const db = { query, connect: async () => ({ query: claim, release() {} }) } as unknown as pg.Pool;
  await registerPush(db, "code", secret);
  claim.mockResolvedValue({ rows: [{ url, secret: query.mock.calls[0][1][1], owner: "A", card_id: "card", workspace_id: "w", title: "Task" }] });
  return db;
}

test("a rejected status push reports that the attempt failed", async () => {
  const db = await statusPool();
  post.mockResolvedValueOnce(new Response(null, { status: 401 }));
  expect(await requestStatus(db, "w", "card")).toEqual({ ok: false, result: "sent" });
  expect(post).toHaveBeenCalledTimes(1);
  expect(JSON.parse(String(post.mock.calls[0][0].body)).event).toBe("status_request");
});

test("lost webhook responses consume the five-minute status request cooldown", async () => {
  const db = await statusPool();
  for (let i = 0; i < 3; i++) post.mockRejectedValueOnce(new Error("Response lost"));
  expect(await requestStatus(db, "w", "card")).toEqual({ ok: true, result: "cooldown", retry_after_seconds: 300 });
  expect(vi.mocked(db.query).mock.calls[1][1]?.[0]).toBe(true);
});

test("a lost response followed by a rejection keeps the five-minute cooldown", async () => {
  const db = await statusPool();
  post.mockRejectedValueOnce(new Error("Response lost")).mockResolvedValueOnce(new Response(null, { status: 403 }));
  expect(await requestStatus(db, "w", "card")).toEqual({ ok: true, result: "cooldown", retry_after_seconds: 300 });
  expect(vi.mocked(db.query).mock.calls[1][1]?.[0]).toBe(true);
});

test("a successful push with a lost claim does not report a completed request", async () => {
  const db = await statusPool(0);
  await expect(requestStatus(db, "w", "card")).rejects.toThrow("Status request claim lost");
  expect(post).toHaveBeenCalledTimes(1);
});

test("registration requires the key and a Grok routine path", async () => {
  const db = { query: vi.fn() } as unknown as DB;
  for (const invalid of ["https://example.com", url + "/../../other", url.replace("sh/", "sh.example/"),
    url + "/extra", url + "/", url + "?query", url + "#fragment", url + "%2Fextra", url + "%2fextra"])
    expect(await setWebhook(db, "w", "", invalid, ["A"])).toContain("Grok Bot");
  vi.stubEnv("SIMA_PUSH_KEY", undefined);
  expect(await setWebhook(db, "w", "", url, ["A"])).toContain("SIMA_PUSH_KEY");
  expect(db.query).not.toHaveBeenCalled();
});

test("push keys are optional and must encode exactly 32 bytes", () => {
  const schema = configSchema.shape.SIMA_PUSH_KEY;
  for (const value of [undefined, "", process.env.SIMA_PUSH_KEY]) expect(schema.safeParse(value).success).toBe(true);
  for (const value of ["invalid", randomBytes(31).toString("base64"), randomBytes(33).toString("base64")])
    expect(schema.safeParse(value).success).toBe(false);
});

test("a registered relay is inactive without a valid key or when disabled", async () => {
  const db = { query: vi.fn().mockResolvedValue({ rows: [{ url, owners: ["A"] }] }) } as unknown as DB;
  vi.stubEnv("SIMA_PUSH_DISABLED", "1");
  expect((await getWebhook(db, "w")).active).toBe(false);
  vi.stubEnv("SIMA_PUSH_DISABLED", "0");
  for (const value of [undefined, "invalid"]) {
    vi.stubEnv("SIMA_PUSH_KEY", value);
    expect((await getWebhook(db, "w")).active).toBe(false);
  }
});

test.each([400, 401, 403])("logs HTTP %i without retrying", async status => {
  const query = vi.fn().mockResolvedValueOnce({ rowCount: 1 });
  const db = { query } as unknown as DB;
  await registerPush(db, "code", secret);
  query.mockResolvedValue({ rows: [{ url, secret: query.mock.calls[0][1][1] }] });
  post.mockResolvedValueOnce(new Response(null, { status }));
  const logs = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    await pushAnswer(db, "w", "question");
    expect(post).toHaveBeenCalledTimes(1);
    expect(JSON.parse(logs.mock.calls[0][0])).toMatchObject({ event: "push_failed", status });
  } finally {
    logs.mockRestore();
  }
});

test("a disabled relay does not read answers or claim cards", async () => {
  vi.stubEnv("SIMA_PUSH_DISABLED", "1");
  const db = { query: vi.fn() } as unknown as DB;
  await pushAnswer(db, "w", "question");
  await pushStale(db);
  expect(db.query).not.toHaveBeenCalled();
});

test("a changed encryption key fails closed and logs no credentials", async () => {
  const query = vi.fn().mockResolvedValueOnce({ rowCount: 1 });
  const db = { query } as unknown as DB;
  await registerPush(db, "code", secret);
  query.mockResolvedValue({ rows: [{ url, secret: query.mock.calls[0][1][1] }] });
  vi.stubEnv("SIMA_PUSH_KEY", randomBytes(32).toString("base64"));
  const logs = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    await pushAnswer(db, "w", "question");
    expect(post).not.toHaveBeenCalled();
    const line = logs.mock.calls[0][0];
    expect(JSON.parse(line).event).toBe("push_failed");
    expect(line).not.toContain(secret);
    expect(line).not.toContain("/automations/");
  } finally {
    logs.mockRestore();
  }
});

describe("workspace relay", () => {
  const f = fixture();
  const register = (code: string) => f.req("/push/register", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code, secret }),
  });
  async function active(n: number) {
    const human = await f.human(n);
    const { client, id } = await f.bot(human);
    const pending = await call(client, "set_push_webhook", { url, owners: ["A", "B"] });
    expect((await register(pending.result.code)).status).toBe(204);
    return { human, client, id };
  }

  test("only a fresh code activates the relay and removal revokes it", async () => {
    const { client } = await f.bot(await f.human(50));
    const set = () => call(client, "set_push_webhook", { url, owners: ["A", "A"] });
    expect((await call(client, "set_push_webhook", { url: "https://example.com", owners: [] })).error).toBeTruthy();
    const expired = (await set()).result.code;
    await f.pool.query("UPDATE push_webhooks SET expires_at=now()-interval '1 minute'");
    expect((await register(expired)).status).toBe(400);
    const { code, command } = (await set()).result;
    expect(command).toContain("$ROUTINE_WEBHOOK_SECRET_XXXX");
    expect((await register("bad")).status).toBe(400);
    expect((await register(code)).status).toBe(204);
    expect((await register(code)).status).toBe(400);
    const saved = (await f.pool.query("SELECT secret,code_hash FROM push_webhooks WHERE url=$1", [url])).rows[0];
    expect(saved.secret.includes(secret)).toBe(false);
    expect(saved.code_hash).toBeNull();
    const info = await call(client, "get_push_webhook");
    expect(info.result).toEqual({ active: true, url, owners: ["A"] });
    expect(JSON.stringify(info)).not.toContain(secret);
    await call(client, "set_push_webhook", { url: null });
    expect((await call(client, "get_push_webhook")).result).toEqual({ active: false, url: null, owners: [] });
  });

  test("each human answer wakes only a listed owner, and pull still works", async () => {
    const { human, client } = await active(51);
    const answer = async (name: string) => {
      const card = (await call(client, "start_workstream", { name, subject: "Task" })).result.id;
      const id = (await call(client, "ask", question(card))).result.id;
      const submit = () => f.api(human, "/questions/" + id + "/answer", { answer: "private" });
      expect((await submit()).status).toBe(200);
      expect((await submit()).status).toBe(404);
    };
    await answer("A");
    await vi.waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    await call(client, "set_push_owners", { owners: ["B"] });
    await answer("Dots");
    await answer("A");
    await answer("B");
    await vi.waitFor(() => expect(post).toHaveBeenCalledTimes(2));
    expect(post.mock.calls.map(([init]) => JSON.parse(String(init.body)).owner)).toEqual(["A", "B"]);
    for (const [init] of post.mock.calls) {
      expect(init.headers).toMatchObject({ Authorization: "Bearer " + secret });
      expect(init.body).not.toContain("private");
    }
    expect((await call(client, "check_answers", { name: "Dots" })).unread_answers[0].answer).toBe("private");
  });

  test("approval decisions wake the owner once without sending proposals, edits or reasons", async () => {
    const { human, client } = await active(64);
    for (const body of [
      { decision: "approve" },
      { decision: "approve_edited", edited_text: "Private edit" },
      { decision: "reject", reason: "Private reason" },
    ]) {
      const { item_id } = (await call(client, "post_item", {
        name: "A", routine: "Drafts", ask: "Review?", artifact: "Private proposal",
        decision_kind: "approval", action: "Publish draft",
      })).result;
      const decide = () => f.api(human, "/items/" + item_id + "/decision", body);
      expect((await decide()).status).toBe(200);
      expect((await decide()).status).toBe(404);
      await vi.waitFor(() => expect(post).toHaveBeenCalledTimes(1));
      const push = JSON.parse(String(post.mock.calls[0][0].body));
      expect(push).toMatchObject({ event: "answer", card_id: item_id, owner: "A", hint: expect.stringContaining("get_decisions") });
      const { rows } = await f.pool.query("SELECT * FROM mcp_events WHERE card_id=$1", [item_id]);
      expect(rows).toMatchObject([{ name: "card.answered", status: "done", owner: "A" }]);
      expect(JSON.stringify([push, rows])).not.toContain("Private");
      post.mockClear();
    }
  });

  test("tasks and notes wake only listed owners without sending card or note text", async () => {
    const { human, client, id } = await active(63);
    for (const name of ["Other", "A"]) {
      await call(client, "start_workstream", { name, subject: "Existing" });
      const response = await f.api(human, "/tasks", { bot_id: id, bot_name: name, title: "Private task", goal: "Private goal" });
      expect(response.status).toBe(200);
      const { workstream_id } = await response.json();
      expect((await f.api(human, "/cards/" + workstream_id + "/messages", { body: "Private note" })).status).toBe(200);
      if (name === "A") {
        await vi.waitFor(() => expect(post).toHaveBeenCalledTimes(2));
        const pushes = post.mock.calls.map(([init]) => JSON.parse(String(init.body)));
        for (const event of ["task_assigned", "message"]) expect(pushes).toContainEqual({
          event, workspace_id: expect.any(String), card_id: workstream_id, title: "", owner: name,
          at: expect.any(String), hint: "Call check_answers with your name and read owner_messages and new_tasks.",
        });
      }
    }
    const html = await (await f.req("/", { headers: { cookie: human.cookie } })).text();
    expect(html).toContain("Other reads new tasks on its next check.");
    expect(html).not.toContain("A reads new tasks on its next check.");
  });

  test("concurrent status requests wake the owner once in five minutes without refreshing the card", async () => {
    const { human, client } = await active(54);
    const card = (await call(client, "start_workstream", { name: "A", subject: "Task" })).result.id;
    const path = "/cards/" + card + "/status-request";
    const before = (await f.board(human)).cards[0];
    const request = async () => (await f.api(human, path)).json();
    const results = await Promise.all([request(), request()]);
    expect(results).toContainEqual({ ok: true, result: "sent" });
    expect(results).toContainEqual({ ok: true, result: "cooldown", retry_after_seconds: expect.any(Number) });
    const cooldown = await request();
    expect(cooldown).toEqual({ ok: true, result: "cooldown", retry_after_seconds: expect.any(Number) });
    expect(cooldown.retry_after_seconds).toBeGreaterThan(240);
    expect(cooldown.retry_after_seconds).toBeLessThanOrEqual(300);
    expect((await f.board(human)).cards[0].updated_at).toBe(before.updated_at);
    expect(post).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(post.mock.calls[0][0].body))).toEqual({
      event: "status_request", workspace_id: before.workspace_id, card_id: card, title: "Task", owner: "A",
      at: expect.any(String),
      hint: "The board owner asked for a status update. Call update on this card with the current status and stage progress.",
    });

    await f.pool.query("UPDATE cards SET status='review',status_requested_at=now()-interval '5 minutes' WHERE id=$1", [card]);
    const response = await f.form(human, "/api" + path, {});
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/");
    expect(post).toHaveBeenCalledTimes(2);
  });

  test.each(["status", "context"])("a %s request records the stale revision a concurrent scan skips before the bot updates", async kind => {
    const { human, client } = await active(kind === "status" ? 61 : 62);
    const card = (await call(client, "start_workstream", { name: "A", subject: "Task" })).result.id;
    const request = () => f.api(human, "/cards/" + card + "/" + kind + "-request");
    const age = () => f.pool.query("UPDATE cards SET updated_at=now()-interval '31 minutes' WHERE id=$1", [card]);
    const events = async () => (await f.pool.query("SELECT name FROM mcp_events WHERE card_id=$1 ORDER BY position", [card])).rows;
    await age();
    const { pending } = await tx(f.pool, async db => {
      // Block the event write after the request locks the card.
      await db.query("LOCK TABLE mcp_event_heads IN SHARE MODE");
      const { rows: [{ pid }] } = await db.query("SELECT pg_backend_pid() AS pid");
      const pending = request();
      await vi.waitFor(async () => expect((await f.pool.query(
        "SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND $1=ANY(pg_blocking_pids(pid))", [pid],
      )).rowCount).toBe(1));
      await recordStale(db);
      return { pending };
    });
    expect(await (await pending).json()).toEqual(kind === "status" ? { ok: true, result: "sent" } : { ok: true });
    expect((await call(client, "update", { name: "A", workstream_id: card, line: "Working" })).result.id).toBe(card);
    await recordStale(f.pool);
    expect(await events()).toEqual([{ name: "card.stale" }, { name: "card." + kind + "_requested" }]);
    if (kind === "context") {
      expect(post).not.toHaveBeenCalled();
      return;
    }

    await age();
    expect(await (await request()).json()).toMatchObject({ result: "cooldown" });
    const next = [{ name: "card.stale" }, { name: "card.status_requested" }, { name: "card.stale" }];
    expect(await events()).toEqual(next);
    await recordStale(f.pool);
    await request();
    expect(await events()).toEqual(next);
    expect(post).toHaveBeenCalledTimes(1);
  });

  test("a delivered push keeps its cooldown if the final database write fails", async () => {
    const { human, client } = await active(59);
    const card = (await call(client, "start_workstream", { name: "A", subject: "Task" })).result.id;
    const request = () => f.api(human, "/cards/" + card + "/status-request");
    // Allow the claim but reject the write that clears it after the webhook returns 204.
    await f.pool.query("ALTER TABLE cards ADD CONSTRAINT keep_claim CHECK (status_request_pending_at IS NOT NULL) NOT VALID");
    try {
      expect((await request()).status).toBe(500);
    } finally {
      await f.pool.query("ALTER TABLE cards DROP CONSTRAINT keep_claim");
    }
    await f.pool.query("UPDATE cards SET status_request_pending_at=now()-interval '36 seconds' WHERE id=$1", [card]);
    const result = await (await request()).json();
    expect(result.result).toBe("cooldown");
    expect(result.retry_after_seconds).toBeGreaterThan(240);
    expect(result.retry_after_seconds).toBeLessThanOrEqual(264);
    expect(post).toHaveBeenCalledTimes(1);
  });

  test("a pending push gives a short cooldown and a rejected push permits an immediate retry", async () => {
    const { human, client } = await active(58);
    const card = (await call(client, "start_workstream", { name: "A", subject: "Task" })).result.id;
    const request = async () => (await f.api(human, "/cards/" + card + "/status-request")).json();
    const previous = "2025-01-01T00:00:00.123456Z";
    await f.pool.query("UPDATE cards SET status_requested_at=$2 WHERE id=$1", [card, previous]);
    let second;
    post.mockImplementationOnce(async () => {
      second = await request();
      return new Response(null, { status: 403 });
    });
    expect(await request()).toEqual({ ok: false, result: "sent" });
    expect(second).toEqual({ ok: true, result: "cooldown", retry_after_seconds: 3 });
    expect(post).toHaveBeenCalledTimes(1);
    expect((await f.pool.query("SELECT status_requested_at=$2 AS restored FROM cards WHERE id=$1",
      [card, previous])).rows[0].restored).toBe(true);
    expect(await request()).toEqual({ ok: true, result: "sent" });
  });

  test("unavailable pushes do not start a status request cooldown", async () => {
    const { human, client } = await active(55);
    const card = (await call(client, "start_workstream", { name: "Other", subject: "Task" })).result.id;
    const request = async () => (await f.req("/api/cards/" + card + "/status-request", {
      method: "POST", headers: { cookie: human.cookie, origin: f.base, accept: "application/json" },
      body: new URLSearchParams({ csrf: human.csrf }),
    })).json();
    expect(await request()).toEqual({ ok: true, result: "no_webhook" });
    await call(client, "set_push_owners", { owners: ["Other"] });
    vi.stubEnv("SIMA_PUSH_DISABLED", "1");
    expect(await request()).toEqual({ ok: true, result: "no_webhook" });
    vi.stubEnv("SIMA_PUSH_DISABLED", "0");
    vi.stubEnv("SIMA_PUSH_KEY", randomBytes(32).toString("base64"));
    for (const result of await Promise.all([request(), request()]))
      expect(result).toEqual({ ok: true, result: "no_webhook" });
    await call(client, "set_push_webhook", { url: null });
    expect(await request()).toEqual({ ok: true, result: "no_webhook" });
    expect((await f.pool.query("SELECT status_requested_at FROM cards WHERE id=$1", [card])).rows[0].status_requested_at).toBeNull();
    expect(post).not.toHaveBeenCalled();
  });

  test("status requests require a session, CSRF and an active workstream in this workspace", async () => {
    const { human, client } = await active(56);
    const card = (await call(client, "start_workstream", { name: "A", subject: "Task" })).result.id;
    const path = "/cards/" + card + "/status-request";
    expect((await f.req("/api" + path, { method: "POST" })).status).toBe(401);
    expect((await f.form(human, "/api" + path, {}, false)).status).toBe(403);
    expect((await f.api(human, "/cards/bad/status-request")).status).toBe(400);
    expect((await f.api(await f.human(57), path)).status).toBe(404);
    for (const [kind, status] of [["thread", "input"], ["thread", "done"], ["item", "progress"], ["todo", "progress"]]) {
      await f.pool.query("UPDATE cards SET kind=$2,status=$3 WHERE id=$1", [card, kind, status]);
      expect((await f.api(human, path)).status).toBe(404);
      const page = await f.req("/", { headers: { cookie: human.cookie + "; sima_stream=0" } });
      expect(await page.text()).not.toContain("Request update");
    }
    await f.pool.query("UPDATE cards SET kind='thread' WHERE id=$1", [card]);
    await f.pool.query("UPDATE bots SET removed=true WHERE id=(SELECT bot_id FROM cards WHERE id=$1)", [card]);
    expect((await f.api(human, path)).status).toBe(404);
    expect(post).not.toHaveBeenCalled();
  });

  test("failed stale delivery restores the previous claim and retries on the next tick", async () => {
    const { client } = await active(53);
    const card = (await call(client, "start_workstream", { name: "A", subject: "Task" })).result.id;
    const previous = "2025-01-01T00:00:00.123456Z";
    await f.pool.query("UPDATE cards SET updated_at=now()-interval '31 minutes',last_stale_push_for=$2 WHERE id=$1",
      [card, previous]);
    for (let i = 0; i < 3; i++) post.mockResolvedValueOnce(new Response(null, { status: 503 }));
    await pushStale(f.pool);
    expect(post).toHaveBeenCalledTimes(3);
    expect((await f.pool.query("SELECT last_stale_push_for=$2 AS restored FROM cards WHERE id=$1",
      [card, previous])).rows[0].restored).toBe(true);
    await pushStale(f.pool);
    expect(post).toHaveBeenCalledTimes(4);
    await pushStale(f.pool);
    expect(post).toHaveBeenCalledTimes(4);
    expect((await f.pool.query("SELECT 1 FROM mcp_events WHERE card_id=$1 AND name='card.stale'", [card])).rowCount).toBe(1);
  });

  test("overlapping Grok and MCP scans record each stale revision once before the bot updates it", async () => {
    const { client } = await active(60);
    const card = (await call(client, "start_workstream", { name: "A", subject: "Task" })).result.id;
    const age = () => f.pool.query("UPDATE cards SET updated_at=now()-interval '31 minutes' WHERE id=$1", [card]);
    const events = async () => (await f.pool.query("SELECT 1 FROM mcp_events WHERE card_id=$1 AND name='card.stale'", [card])).rowCount;
    await age();
    await tx(f.pool, async db => {
      await pushStale(db);
      await recordStale(f.pool);
    });
    expect((await call(client, "update", { name: "A", workstream_id: card, line: "Working" })).result.id).toBe(card);
    await recordStale(f.pool);
    expect(post).toHaveBeenCalledTimes(1);
    expect(await events()).toBe(1);

    await age();
    await recordStale(f.pool);
    await pushStale(f.pool);
    expect(post).toHaveBeenCalledTimes(2);
    expect(await events()).toBe(2);
  });

  test("concurrent stale claims wake the owner once per stale period", async () => {
    const { client } = await active(52);
    const card = (await call(client, "start_workstream", { name: "A", subject: "Task" })).result.id;
    const age = () => f.pool.query("UPDATE cards SET updated_at=now()-interval '31 minutes' WHERE id=$1", [card]);
    await age();
    await Promise.all([pushStale(f.pool), pushStale(f.pool)]);
    await pushStale(f.pool);
    expect(post).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(post.mock.calls[0][0].body))).toMatchObject({ event: "stale", card_id: card });
    await call(client, "update", { name: "A", workstream_id: card, line: "New work" });
    await pushStale(f.pool);
    expect(post).toHaveBeenCalledTimes(1);
    await age();
    await pushStale(f.pool);
    expect(post).toHaveBeenCalledTimes(2);
  });
});
