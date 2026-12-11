import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import pg from "pg";
import { expect, test } from "vitest";
import { createApp } from "../src/app.js";
import { call, database, fixture, question, expectedCsp } from "./helpers.js";
import { testPng } from "./png-fixture.js";

const f = fixture();
const changed = "event: changed\ndata: {}\n\n";
const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

test("board feed requires a session and CSP permits same-origin connections", async () => {
  expect((await f.req("/api/board/events")).status).toBe(401);
  expect((await f.req("/")).headers.get("content-security-policy")).toBe(
    expectedCsp,
  );
  expect(f.events.subscriberCount).toBe(0);
});

test("board stream is scoped, includes avatar writes, reconnects and cleans up", async () => {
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
    expect((await call(botB.client, "set_avatar", { name: "B", image_base64: testPng().toString("base64") })).result).toEqual({ message: "Avatar saved" });
    await f.pool.query("SELECT pg_notify('sima_board', $1)", ["not-a-uuid"]);
    await wait(350);
    expect(body).not.toContain("changed");
    await call(botA.client, "start_workstream", { subject: "Private card subject" });
    await expect.poll(() => body).toContain(changed);
    expect(body).toBe(changed);
    expect(body).not.toContain("Private card subject");
    body = "";
    expect((await call(botA.client, "set_avatar", { name: "A", image_base64: testPng().toString("base64") })).result).toEqual({ message: "Avatar saved" });
    await expect.poll(() => body).toBe(changed);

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

test.each(["deleted", "expired", "valid"])("board stream rechecks a %s session", async (kind) => {
  const server = createServer();
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const base = "http://127.0.0.1:" + (server.address() as { port: number }).port;
  const app = createApp(f.pool, {
    DATABASE_URL: database,
    PUBLIC_URL: base,
    GITHUB_CLIENT_ID: "test",
    GITHUB_CLIENT_SECRET: "test",
    SIMA_COOKIE_KEY: Buffer.from("Fixed public SIMA test fixture: 0123456789 ABCDE").toString("base64"),
    PORT: 8080,
  }, {
    url: state => "https://github.example/?state=" + state,
    user: async code => ({ id: Number(code), login: "human" + code }),
  }, { keepaliveMs: 200 });
  server.on("request", app);
  const req = (path: string, init: RequestInit = {}) => fetch(base + path, { redirect: "manual", ...init });
  const abort = new AbortController();
  let body = "";
  let done = false;
  let reading: Promise<void> | undefined;
  try {
    const login = await req("/login");
    expect(login.status).toBe(302);
    const state = new URL(login.headers.get("location")!).searchParams.get("state")!;
    const cb = await req("/auth/github/callback?" + new URLSearchParams({ state, code: "904" }), {
      headers: { cookie: login.headers.get("set-cookie")!.split(";")[0] },
    });
    expect(cb.status).toBe(302);
    const cookie = cb.headers.getSetCookie().find(x => x.startsWith("session="))!.split(";")[0];
    const response = await req("/api/board/events", { headers: { cookie }, signal: abort.signal });
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    reading = (async () => {
      const decoder = new TextDecoder();
      try {
        while (true) {
          const chunk = await reader.read();
          if (chunk.done) {
            done = true;
            break;
          }
          body += decoder.decode(chunk.value, { stream: true });
        }
      } catch (err) {
        if (!abort.signal.aborted) throw err;
      } finally {
        reader.releaseLock();
      }
    })();
    await expect.poll(() => body).toContain(changed);
    if (kind === "valid") {
      await wait(850);
      expect(done).toBe(false);
      expect(body.match(/: keepalive\n\n/g)?.length).toBeGreaterThanOrEqual(3);
      expect(app.boardEvents.subscriberCount).toBe(1);
    } else {
      await f.pool.query(kind === "deleted"
        ? "DELETE FROM web_sessions WHERE user_id=(SELECT id FROM users WHERE github_id=$1)"
        : "UPDATE web_sessions SET expires_at=now()-interval '1 second' WHERE user_id=(SELECT id FROM users WHERE github_id=$1)", ["904"]);
      await expect.poll(() => done, { timeout: 3000 }).toBe(true);
      await expect.poll(() => app.boardEvents.subscriberCount).toBe(0);
    }
  } finally {
    abort.abort();
    try {
      await reading;
      await expect.poll(() => app.boardEvents.subscriberCount).toBe(0);
    } finally {
      await app.boardEvents.close();
      server.closeAllConnections();
      server.close();
    }
  }
}, 10000);

test("board refresh reloads avatar colors, queues resync and only reloads the page when the stream is down and input is not blocked", async () => {
  const h = await f.human(905);
  const html = await f.req("/", { headers: { cookie: h.cookie } });
  expect(await html.text()).toContain('<script src="/refresh.js"></script>');
  const script = await (await f.req("/refresh.js")).text();
  expect(script).toContain("stream.readyState !== EventSource.OPEN && !blocked()");
  expect(script).toContain('link[href^="/avatar-colors.css"]');
  expect(script).toContain("colors.href = '/avatar-colors.css?v=' + Date.now()");
  expect(script).toContain("setInterval(signal, 300000)");
});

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
    for (let i = 0; i < 2; i++) {
      expect((await notified(() => f.api(h, "/cards/" + id + "/context-request"))).status).toBe(200);
    }
    await notified(() => call(bot.client, "update", { workstream_id: id, line: "Working" }));
    await notified(() => call(bot.client, "set_board_theme", { name: "Bot", mode: "dark" }));
    await notified(() => call(bot.client, "set_status", { workstream_id: id, status: "review" }));
    await notified(() => call(bot.client, "set_status", { workstream_id: id, status: "input", need: "Help" }));
    await notified(() => call(bot.client, "ask", question(id)));
    const card = (await f.board(h)).cards.find((c: { id: string }) => c.id === id);
    expect((await notified(() => f.api(h, "/questions/" + card.question_id + "/answer", { answer: "yes" }))).status).toBe(200);
    await notified(() => call(bot.client, "ask", question(id)));
    await call(bot.client, "check_answers");
    expect((await f.api(h, "/cards/" + randomUUID() + "/context-request")).status).toBe(404);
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
