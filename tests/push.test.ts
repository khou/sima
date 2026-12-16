import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { configSchema } from "../src/config.js";
import { getWebhook, pushAnswer, pushStale, registerPush, setWebhook } from "../src/push.js";
import type { DB } from "../src/db.js";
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
    const { client } = await f.bot(human);
    const pending = await call(client, "set_push_webhook", { url, owners: ["A", "B"] });
    expect((await register(pending.result.code)).status).toBe(204);
    return { human, client };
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
