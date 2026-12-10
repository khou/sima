import { expect, test } from "vitest";
import { fixture, call, question } from "./helpers.js";
const f = fixture();

test("GitHub callback requires matching, present state", async () => {
  const l = await f.req("/login");
  const state = new URL(l.headers.get("location")!).searchParams.get("state");
  const cookie = l.headers.get("set-cookie")!.split(";")[0];
  for (const [query, headers] of [
    ["code=30", { cookie }],
    ["code=30&state=wrong", { cookie }],
    ["code=30&state=" + state, {}],
  ] as const) {
    expect((await f.req("/auth/github/callback?" + query, { headers: headers as HeadersInit })).status).toBe(400);
  }
  expect((await f.pool.query("SELECT * FROM users WHERE github_id='30'")).rowCount).toBe(0);
});

test.each(["//evil.com", "https://evil.com", "/\\evil.com"])("login rejects external return %s", async (path) => {
  const response = await f.login(31, path);
  expect(response.status).toBe(302);
  expect(response.headers.get("location")).toBe("/");
});

test("login preserves a relative same-site return and reuses workspace", async () => {
  const a = await f.human(32);
  expect((await f.api(a, "/todos", { subject: "Persisted" })).status).toBe(200);
  const previous = await f.board(a);
  const response = await f.login(32, "/?tab=board");
  expect(response.headers.get("location")).toBe("/?tab=board");
  const b = await f.human(32);
  expect(b.cookie).not.toBe(a.cookie);
  expect((await f.board(b)).cards).toEqual(previous.cards);
  expect((await f.pool.query("SELECT w.id FROM workspaces w JOIN users u ON u.id=w.user_id WHERE u.github_id='32'")).rowCount).toBe(1);
});

test("board escapes subjects and sends security headers", async () => {
  const h = await f.human(33);
  expect((await f.api(h, "/todos", { subject: "<script>alert(1)</script>" })).status).toBe(200);
  const response = await f.req("/", { headers: { cookie: h.cookie } });
  expect(response.status).toBe(200);
  const html = await response.text();
  expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
  expect(html).not.toContain("<script>alert(1)</script>");
  expect(response.headers.get("content-security-policy")).toContain("default-src 'none'");
  expect(response.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
  expect(response.headers.get("x-frame-options")).toBe("DENY");
  expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  expect(response.headers.get("cache-control")).toBe("no-store");
});

test("all mutating API routes and board forms enforce CSRF and origin", async () => {
  const h = await f.human(34), b = await f.bot(h);
  const thread = (await call(b.client, "start_thread", { subject: "Work" })).result.id;
  const q = (await call(b.client, "ask", question(thread))).result.id;
  const before = await f.board(h);
  const routes = [
    ["/todos", { subject: "New" }, "POST"],
    ["/questions/" + q + "/answer", { answer: "yes" }, "POST"],
    ["/cards/" + thread + "/park", {}, "POST"],
    ["/bots/" + b.id, {}, "POST"],
    ["/bots/" + b.id, {}, "DELETE"],
  ] as const;
  for (const [path, body, method] of routes) {
    expect((await f.api(h, path, body, method, false)).status).toBe(403);
    expect((await f.api(h, path, body, method, true, "https://evil.example")).status).toBe(403);
    expect((await f.api({ ...h, csrf: "wrong" }, path, body, method)).status).toBe(403);
    if (method === "POST") {
      expect((await f.form(h, "/api" + path, body as Record<string, string>, false)).status).toBe(403);
      expect((await f.form(h, "/api" + path, body as Record<string, string>, true, "https://evil.example")).status).toBe(403);
    }
  }
  expect(await f.board(h)).toEqual(before);
  const html = await (await f.req("/", { headers: { cookie: h.cookie } })).text();
  const forms = [...html.matchAll(/<form[^>]*>(.*?)<\/form>/gs)];
  expect(forms.length).toBeGreaterThanOrEqual(6);
  for (const form of forms) expect(form[1]).toContain('name="csrf" value="' + h.csrf + '"');
  expect((await f.form(h, "/api/todos", { subject: "New" })).status).toBe(303);
  expect((await f.form(h, "/api/questions/" + q + "/answer", { answer: "yes" })).status).toBe(303);
  expect((await f.form(h, "/api/cards/" + thread + "/park", {})).status).toBe(303);
  expect((await f.form(h, "/api/bots/" + b.id, {})).status).toBe(303);
  const after = await f.board(h);
  expect(after.bots).toEqual([]);
  expect(after.cards).toEqual(expect.arrayContaining([expect.objectContaining({ id: thread, status: "todo" }), expect.objectContaining({ subject: "New" })]));
});

test("logout requires POST and CSRF and invalidates the session", async () => {
  const h = await f.human(35);
  expect((await f.req("/logout", { headers: { cookie: h.cookie } })).status).toBe(404);
  expect((await f.form(h, "/logout", {}, false)).status).toBe(403);
  expect((await f.form(h, "/logout", {}, true, "https://evil.example")).status).toBe(403);
  await f.board(h);
  expect((await f.form(h, "/logout", {})).status).toBe(302);
  expect((await f.req("/api/board", { headers: { cookie: h.cookie } })).status).toBe(401);
});
