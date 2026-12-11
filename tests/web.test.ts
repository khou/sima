import { readFile } from "node:fs/promises";
import { avatarClass } from "../src/board.js";
import { expect, test } from "vitest";
import { fixture, call, question } from "./helpers.js";
const f = fixture();

test("signed-out landing explains SIMA and preserves the sign-in link and CSP", async () => {
  const response = await f.req("/");
  expect(response.status).toBe(200);
  const html = await response.text();
  for (const content of [
    "One board for every agent you run",
    "Agents post status.",
    "Agents ask you questions.",
    "You answer in one place.",
  ]) expect(html).toContain(content);
  expect(html).toContain('href="/login">Sign in with GitHub</a>');
  expect(response.headers.get("content-security-policy")).toBe(
    "default-src 'none'; style-src 'self'; script-src 'self'; img-src 'self'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  );
});

test("body classes distinguish the board, landing and consent pages", async () => {
  const landing = await f.req("/");
  expect(landing.status).toBe(200);
  expect(await landing.text()).toContain('<body class="landing">');

  const h = await f.human(40);
  const board = await f.req("/", { headers: { cookie: h.cookie } });
  expect(board.status).toBe(200);
  expect(await board.text()).toContain('<body class="board">');

  const consent = await f.authorize(await f.register(), h);
  expect(consent.status).toBe(200);
  expect(await consent.text()).toContain("Connect Bot to your sima board?");
});

test("signed-in board setup text has no surrounding whitespace", async () => {
  const h = await f.human(41);
  const response = await f.req("/", { headers: { cookie: h.cookie } });
  expect(response.status).toBe(200);
  const html = await response.text();
  const setup = html.match(/<code id="setup-text">([\s\S]*?)<\/code>/)?.[1];
  expect(setup).toBeTruthy();
  expect(setup).toBe(setup?.trim());
  expect(setup).toContain("instructions:\n\nSave these rules where they load on every turn, before you call any sima tool. For example, use your client&#39;s saved connector instructions, your system prompt, or a memory that always loads. Tool descriptions load only when you call a tool, so they are not enough.\n\nprogress (In progress)");
  expect(html).toContain("Paste this to your bot(s).");
  expect(html).not.toContain("Paste this into each agent once.");
});

test("GitHub callback requires matching, present state", async () => {
  const l = await f.req("/login");
  const state = new URL(l.headers.get("location")!).searchParams.get("state");
  const cookie = l.headers.get("set-cookie")!.split(";")[0];
  for (const [query, headers] of [
    ["code=30", { cookie }],
    ["code=30&state=wrong", { cookie }],
    ["code=30&state=" + state, {}],
  ] as const) {
    expect(
      (
        await f.req("/auth/github/callback?" + query, {
          headers: headers as HeadersInit,
        })
      ).status,
    ).toBe(400);
  }
  expect(
    (await f.pool.query("SELECT * FROM users WHERE github_id='30'")).rowCount,
  ).toBe(0);
});

test.each(["//evil.com", "https://evil.com", "/\\evil.com"])(
  "login rejects external return %s",
  async (path) => {
    const response = await f.login(31, path);
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/");
  },
);

test("login refuses return paths longer than 1500 characters", async () => {
  const path = "/authorize?".padEnd(1500, "x");
  expect((await f.login(31, path)).headers.get("location")).toBe(path);
  expect((await f.login(31, path + "x")).headers.get("location")).toBe("/");
});

test("login preserves a relative same-site return and reuses workspace", async () => {
  const a = await f.human(32);
  const bot = await f.bot(a);
  await call(bot.client, "start_workstream", { subject: "Persisted" });
  const previous = await f.board(a);
  const response = await f.login(32, "/authorize?tab=board");
  expect(response.headers.get("location")).toBe("/authorize?tab=board");
  const b = await f.human(32);
  expect(b.cookie).not.toBe(a.cookie);
  expect((await f.board(b)).cards).toEqual(previous.cards);
  expect(
    (
      await f.pool.query(
        "SELECT w.id FROM workspaces w JOIN users u ON u.id=w.user_id WHERE u.github_id='32'",
      )
    ).rowCount,
  ).toBe(1);
});

test("board escapes subjects and sends security headers", async () => {
  const h = await f.human(33);
  const b = await f.bot(h);
  await call(b.client, "start_workstream", { subject: "<script>alert(1)</script>" });
  const response = await f.req("/", { headers: { cookie: h.cookie } });
  expect(response.status).toBe(200);
  const html = await response.text();
  expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
  expect(html).not.toContain("<script>alert(1)</script>");
  expect(response.headers.get("content-security-policy")).toBe(
    "default-src 'none'; style-src 'self'; script-src 'self'; img-src 'self'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  );
  expect(response.headers.get("x-frame-options")).toBe("DENY");
  expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  expect(response.headers.get("cache-control")).toBe("no-store");
});

test("board has four columns and hides stored legacy cards", async () => {
  const h = await f.human(39);
  const { client, id: botId } = await f.bot(h);
  const visible = (await call(client, "start_workstream", { subject: "Visible work" })).result.id;
  const w = (await f.board(h)).cards[0].workspace_id;
  const legacy = (await f.pool.query(
    "INSERT INTO cards(workspace_id,kind,subject,status,bot_id,creator_kind,creator_name) VALUES ($1,'todo','Hidden unclaimed','todo',NULL,'bot','bot'),($1,'thread','Hidden parked','todo',$2,'bot','bot') RETURNING id",
    [w, botId],
  )).rows;
  const before = await f.board(h);
  expect(before.cards).toMatchObject([{ id: visible, kind: "workstream", status: "progress" }]);
  for (const row of legacy) {
    expect((await call(client, "set_status", { workstream_id: row.id, status: "progress" })).error).toBe("not found");
  }
  const html = await (
    await f.req("/", { headers: { cookie: h.cookie } })
  ).text();
  expect([...html.matchAll(/class="board-column column-(\w+)"/g)].map(m => m[1])).toEqual(["input", "progress", "review", "done"]);
  expect(html).not.toContain("To do");
  expect(html).not.toContain("<button>Park</button>");
  expect(html).not.toContain("Hidden unclaimed");
  expect(html).not.toContain("Hidden parked");
  expect((await f.pool.query("SELECT count(*) FROM cards WHERE workspace_id=$1 AND status='todo'", [w])).rows[0].count).toBe("2");
  expect(html).not.toContain("New to-do");
  expect(html).not.toContain("<button>Add</button>");
  expect(html).not.toContain('action="/api/todos"');
  expect((await f.form(h, "/api/todos", { subject: "Form task" })).status).toBe(404);
  expect(await f.board(h)).toEqual(before);
  expect((await f.api(h, "/todos", { subject: "JSON task" })).status).toBe(404);
  expect(await f.board(h)).toEqual(before);
});

test("legacy open cards of removed bots stay stored but hidden and outside the card cap", async () => {
  const h = await f.human(42);
  const active = await f.bot(h, "Active");
  const removed = await f.bot(h, "Removed");
  const visible = (await call(active.client, "start_workstream", { subject: "Visible work" })).result.id;
  const w = (await f.board(h)).cards[0].workspace_id;
  const legacy = (await f.pool.query(
    "INSERT INTO cards(workspace_id,kind,subject,status,bot_id,creator_kind,creator_name) VALUES ($1,'thread','Legacy progress','progress',$2,'bot','bot'),($1,'thread','Legacy review','review',$2,'bot','bot') RETURNING id",
    [w, removed.id],
  )).rows;
  // Seed the pre-change state directly, bypassing the current Remove bot close-out.
  await f.pool.query("UPDATE bots SET removed=true WHERE workspace_id=$1 AND id=$2", [w, removed.id]);

  expect((await f.board(h)).cards).toMatchObject([{ id: visible, status: "progress" }]);
  const response = await f.req("/", { headers: { cookie: h.cookie } });
  expect(response.status).toBe(200);
  const html = await response.text();
  expect(html).toContain("Visible work");
  expect(html).not.toContain("Legacy progress");
  expect(html).not.toContain("Legacy review");

  await f.pool.query(
    "INSERT INTO cards(workspace_id,kind,subject,status,bot_id,creator_kind,creator_name) SELECT $1,'thread','Work','progress',$2,'bot','bot' FROM generate_series(1,1998)",
    [w, active.id],
  );
  expect((await call(active.client, "start_workstream", { subject: "At limit" })).error).toBeUndefined();
  expect((await call(active.client, "start_workstream", { subject: "Over limit" })).error).toBe("card limit reached");
  expect((await f.pool.query(
    "SELECT status FROM cards WHERE workspace_id=$1 AND id IN ($2,$3) ORDER BY status",
    [w, ...legacy.map(row => row.id)],
  )).rows).toEqual([{ status: "progress" }, { status: "review" }]);
});

test("all mutating API routes and board forms enforce CSRF and origin", async () => {
  const h = await f.human(34),
    b = await f.bot(h);
  const workstream = (await call(b.client, "start_workstream", { subject: "Work" }))
    .result.id;
  const q = (await call(b.client, "ask", question(workstream))).result.id;
  const before = await f.board(h);
  const routes = [
    ["/questions/" + q + "/answer", { answer: "yes" }, "POST"],
    ["/bots/" + b.id, {}, "POST"],
  ] as const;
  for (const [path, body, method] of routes) {
    expect((await f.api(h, path, body, method, false)).status).toBe(403);
    expect(
      (await f.api(h, path, body, method, true, "https://evil.example")).status,
    ).toBe(403);
    expect(
      (await f.api({ ...h, csrf: "wrong" }, path, body, method)).status,
    ).toBe(403);
    if (method === "POST") {
      expect(
        (await f.form(h, "/api" + path, body as Record<string, string>, false))
          .status,
      ).toBe(403);
      expect(
        (
          await f.form(
            h,
            "/api" + path,
            body as Record<string, string>,
            true,
            "https://evil.example",
          )
        ).status,
      ).toBe(403);
    }
  }
  expect(await f.board(h)).toEqual(before);
  const html = await (
    await f.req("/", { headers: { cookie: h.cookie } })
  ).text();
  const forms = [...html.matchAll(/<form[^>]*>(.*?)<\/form>/gs)];
  expect(forms.length).toBeGreaterThanOrEqual(3);
  for (const form of forms)
    expect(form[1]).toContain('name="csrf" value="' + h.csrf + '"');
  expect(
    (await f.form(h, "/api/questions/" + q + "/answer", { answer: "yes" }))
      .status,
  ).toBe(303);
  expect((await f.form(h, "/api/cards/" + workstream + "/park", {})).status).toBe(
    404,
  );
  expect((await f.form(h, "/api/bots/" + b.id, {})).status).toBe(303);
  const after = await f.board(h);
  expect(after.bots).toEqual([]);
  expect(after.cards).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: workstream, status: "done", live_line: "bot removed" }),
    ]),
  );
});

test("logout requires POST and CSRF and invalidates the session", async () => {
  const h = await f.human(35);
  expect(
    (await f.req("/logout", { headers: { cookie: h.cookie } })).status,
  ).toBe(404);
  expect((await f.form(h, "/logout", {}, false)).status).toBe(403);
  expect(
    (await f.form(h, "/logout", {}, true, "https://evil.example")).status,
  ).toBe(403);
  await f.board(h);
  expect((await f.form(h, "/logout", {})).status).toBe(303);
  expect(
    (await f.req("/api/board", { headers: { cookie: h.cookie } })).status,
  ).toBe(401);
});

test("malformed bodies and cookies fail safely; health checks Postgres", async () => {
  const h = await f.human(36);
  const b = await f.bot(h);
  const workstream = (await call(b.client, "start_workstream", { subject: "Work" })).result.id;
  const q = (await call(b.client, "ask", question(workstream))).result.id;
  const path = "/questions/" + q + "/answer";
  for (const answer of [null, {}, [], "  ", "a\0b"])
    expect((await f.api(h, path, { answer })).status).toBe(400);
  expect((await f.api(h, path, null)).status).toBe(400);
  expect(
    (await f.req("/api/board", { headers: { cookie: "session=j:%7B%7D" } }))
      .status,
  ).toBe(401);
  for (const [body, status] of [
    ["{", 400],
    ["x".repeat(66000), 413],
  ] as const)
    expect(
      (
        await f.req("/api" + path, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body,
        })
      ).status,
    ).toBe(status);
  expect((await f.req("/healthz")).status).toBe(200);
  expect((await f.login(36, "/other")).headers.get("location")).toBe("/");
});

test("successful login replaces the presented session", async () => {
  const h = await f.human(37);
  const response = await f.login(37, "/", h.cookie);
  expect(response.status).toBe(302);
  expect(
    (await f.req("/api/board", { headers: { cookie: h.cookie } })).status,
  ).toBe(401);
});

import { github } from "../src/web.js";
test("GitHub HTTP requests have timeout, deny redirects and limit response size", async () => {
  const config = {
    PUBLIC_URL: "https://sima.example",
    DATABASE_URL: "",
    GITHUB_CLIENT_ID: "test",
    GITHUB_CLIENT_SECRET: "test",
    SIMA_COOKIE_KEY: Buffer.from("Fixed public SIMA test fixture: 0123456789 ABCDE").toString("base64"),
    PORT: 8080,
  };
  const requests: RequestInit[] = [];
  const gh = github(config, async (_url, opts) => {
    requests.push(opts!);
    return Response.json(
      requests.length === 1
        ? { access_token: "token" }
        : { id: 1, login: "user" },
    );
  });
  expect(await gh.user("code")).toEqual({ id: 1, login: "user" });
  expect(requests).toHaveLength(2);
  for (const opts of requests) {
    expect(opts.redirect).toBe("error");
    expect(opts.signal).toBeInstanceOf(AbortSignal);
  }
  const large = github(config, async () => new Response("x".repeat(65537)));
  await expect(large.user("code")).rejects.toThrow("GitHub response too large");
});

test("login rejects a tampered signed cookie", async () => {
  const l = await f.req("/login");
  const state = new URL(l.headers.get("location")!).searchParams.get("state")!;
  const raw = l.headers.get("set-cookie")!.split(";")[0];
  const [payload, signature] = raw.slice("login_state=".length).split(".");
  const body = JSON.parse(Buffer.from(payload, "base64url").toString());
  body.return_path = "/authorize?changed";
  const tampered = "login_state=" + Buffer.from(JSON.stringify(body)).toString("base64url") + "." + signature;
  const response = await f.req("/auth/github/callback?" + new URLSearchParams({ state, code: "38" }), { headers: { cookie: tampered } });
  expect(response.status).toBe(400);
});

test.each([
  "favicon.ico", "apple-touch-icon.png", "apple-touch-icon-precomposed.png",
  "icon-512.png", "icon-32.png", "favicon-32.png", "favicon-16.png",
])("public icon %s serves the original bytes and cache policy", async name => {
  const response = await f.req("/" + name);
  const ico = name.endsWith(".ico");
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe(ico ? "image/x-icon" : "image/png");
  expect(response.headers.get("cache-control")).toBe("public, max-age=86400");
  const bytes = Buffer.from(await response.arrayBuffer());
  const signature = ico ? "00000100" : "89504e470d0a1a0a";
  expect(bytes.subarray(0, signature.length / 2).toString("hex")).toBe(signature);
  expect(bytes).toEqual(await readFile("assets/" + name.replace("-precomposed", "")));
});

test("board uses inline branding and intentional empty columns without icon links", async () => {
  const h = await f.human(43);
  const response = await f.req("/", { headers: { cookie: h.cookie } });
  const html = await response.text();
  const header = html.match(/<header>.*?<\/header>/s)?.[0];
  expect(header).toContain((await readFile("assets/logo.svg", "utf8")).trim());
  expect(header).toContain('role="img" aria-label="sima"');
  expect(html).not.toMatch(/<img\b|<link[^>]*rel="[^"]*icon/i);
  expect(await (await f.req("/")).text()).not.toMatch(/<link[^>]*rel="[^"]*icon/i);
  for (const [key, label] of [
    ["input", "Cards appear here when a bot asks you something."],
    ["progress", "No active work"], ["review", "Nothing in review"],
    ["done", "Nothing finished yet"],
  ]) expect(html).toContain('class="column-empty empty-' + key + '">' + label);
  expect(html).toContain("No apps connected yet.");
  const bot = await f.bot(h, "Codex");
  await call(bot.client, "start_workstream", { subject: "Visible work" });
  const populated = await (await f.req("/", { headers: { cookie: h.cookie } })).text();
  expect(populated).toContain('class="column-empty empty-input">Nothing needs you');
  expect(populated).not.toContain("empty-progress");
  expect(populated).not.toContain("Creator: Codex");
  expect(populated.match(new RegExp('class="avatar ' + avatarClass("Codex") + '"', "g"))).toHaveLength(2);
});
