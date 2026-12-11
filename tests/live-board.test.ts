import { randomUUID } from "node:crypto";
import pg from "pg";
import { expect, test } from "vitest";
import { call, database, fixture, question } from "./helpers.js";

const f = fixture();
const changed = "event: changed\ndata: {}\n\n";
const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

test("board feed requires a session and CSP permits same-origin connections", async () => {
  expect((await f.req("/api/board/events")).status).toBe(401);
  expect((await f.req("/")).headers.get("content-security-policy")).toBe(
    "default-src 'none'; style-src 'self'; script-src 'self'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  );
  expect(f.events.subscriberCount).toBe(0);
});

test("board stream is scoped, reconnects and cleans up", async () => {
  const a = await f.human(901);
  const b = await f.human(902);
  const botA = await f.bot(a, "A");
  const botB = await f.bot(b, "B");
  const abort = new AbortController();
  let body = "";
  let reading: Promise<void> | undefined;
  try {
    const response = await f.req("/api/board/events", {
      headers: { cookie: a.cookie }, signal: abort.signal,
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    expect(response.headers.get("cache-control")).toBe("no-cache, no-transform");
    const reader = response.body!.getReader();
    reading = (async () => {
      const decoder = new TextDecoder();
      try {
        while (true) {
          const chunk = await reader.read();
          if (chunk.done) break;
          body += decoder.decode(chunk.value, { stream: true });
        }
      } catch (err) {
        if (!abort.signal.aborted) throw err;
      } finally {
        reader.releaseLock();
      }
    })();
    await expect.poll(() => body).toContain(changed);
    body = "";
    await call(botB.client, "start_workstream", { subject: "Other workspace" });
    await f.pool.query("SELECT pg_notify('sima_board', $1)", ["not-a-uuid"]);
    await wait(350);
    expect(body).not.toContain("changed");
    await call(botA.client, "start_workstream", { subject: "Private card subject" });
    await expect.poll(() => body).toContain(changed);
    expect(body).toBe(changed);
    expect(body).not.toContain("Private card subject");

    const { rows: [listener] } = await f.pool.query(
      "SELECT pid FROM pg_stat_activity WHERE application_name='sima_board_listener' AND datname=current_database()",
    );
    expect(listener).toBeDefined();
    body = "";
    await f.pool.query("SELECT pg_terminate_backend($1)", [listener.pid]);
    await expect.poll(() => body, { timeout: 4000 }).toContain(changed);
    body = "";
    await call(botA.client, "start_workstream", { subject: "After reconnect" });
    await expect.poll(() => body).toContain(changed);
  } finally {
    abort.abort();
    await reading;
    await expect.poll(() => f.events.subscriberCount).toBe(0);
  }
}, 15000);

test("all board writes notify on commit, but rejected and read-only calls do not", async () => {
  const h = await f.human(903);
  const listener = new pg.Client({ connectionString: database });
  const payloads: string[] = [];
  await listener.connect();
  try {
    await listener.query("LISTEN sima_board");
    listener.on("notification", n => payloads.push(n.payload!));
    const { rows: [workspace] } = await f.pool.query(
      "SELECT w.id FROM workspaces w JOIN users u ON u.id=w.user_id WHERE u.github_id=$1", ["903"],
    );
    async function notified<T>(write: () => Promise<T>) {
      const result = await write();
      await expect.poll(() => payloads).toEqual([workspace.id]);
      payloads.length = 0;
      return result;
    }
    const bot = await notified(() => f.bot(h));
    const { result: { id } } = await notified(() => call(bot.client, "start_workstream", { subject: "Notify" }));
    await notified(() => call(bot.client, "update", { workstream_id: id, line: "Working" }));
    await notified(() => call(bot.client, "set_status", { workstream_id: id, status: "review" }));
    await notified(() => call(bot.client, "set_status", { workstream_id: id, status: "input", need: "Help" }));
    await notified(() => call(bot.client, "ask", question(id)));
    const card = (await f.board(h)).cards.find((c: { id: string }) => c.id === id);
    expect((await notified(() => f.api(h, "/questions/" + card.question_id + "/answer", { answer: "yes" }))).status).toBe(200);
    await notified(() => call(bot.client, "ask", question(id)));
    await call(bot.client, "check_answers");
    expect((await call(bot.client, "update", { workstream_id: randomUUID(), line: "Not found" })).error).toBeTruthy();
    expect((await f.api(h, "/questions/" + card.question_id + "/answer", { answer: "yes" })).status).toBe(404);
    await wait(350);
    expect(payloads).toEqual([]);
    expect((await notified(() => f.api(h, "/bots/" + bot.id))).status).toBe(200);
    expect((await f.api(h, "/bots/" + bot.id)).status).toBe(404);
    await wait(350);
    expect(payloads).toEqual([]);
    await notified(() => f.code(bot.client_id, h));
  } finally {
    await listener.end();
  }
}, 15000);
