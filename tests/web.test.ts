import { readFile, rename } from "node:fs/promises";
import { createHash } from "node:crypto";
import { avatarClass } from "../src/board.js";
import { STALE_AFTER_MS } from "../src/stale.js";
import { expect, test } from "vitest";
import { fixture, call, question, expectedCsp } from "./helpers.js";
const f = fixture();

test("signed-out landing explains SIMA and preserves the sign-in link and CSP", async () => {
  const response = await f.req("/");
  expect(response.status).toBe(200);
  const html = await response.text();
  for (const content of [
    "Your bots handle many tasks at once. sima keeps you organized and up to date.",
    "sima is a simple interface for multitasking bots. It helps you stay organized and updated while your bots do the work.",
    "See every task.",
    "Each task gets its own card. You see all your bots' work in one place, without scrolling through chat.",
    "Answer when it suits you.",
    "When a bot needs a decision, its question and options wait on that task's card. Answer when you have a moment, and the task moves back to In progress.",
    "Keep answers with their tasks.",
    "Each answer stays on the card it belongs to. You can see what you decided for each task, and your bot picks it up for the right task.",
    "Spot stalled tasks.",
    "After 30 minutes with no update, a task in progress is marked stale. You can see which work stopped moving, and your bot updates it or marks what it is waiting on.",
    `landing-footer"><span class="brand-mini"><span>sima</span></span> · for bots that handle many tasks</footer>`,
  ]) expect(html).toContain(content);
  expect(html.match(/<div class="landing-card">/g)).toHaveLength(4);
  for (const number of ["01", "02", "03", "04"])
    expect(html).toContain('<span aria-hidden="true">' + number + "</span>");
  expect(html).not.toContain("get-started-dialog");
  expect(html).toContain('href="/login">Sign in with GitHub</a>');
  expect(response.headers.get("content-security-policy")).toBe(
    expectedCsp,
  );
});

test("landing demo uses versioned media, immutable caching and byte ranges", async () => {
  const landing = await f.req("/");
  const markup = (await landing.text()).match(/<video\b[^>]*>/)?.[0] ?? "";
  for (const attribute of ["data-autoplay", "muted", "loop", "playsinline", 'width="1280"', 'height="720"', 'preload="metadata"', 'aria-label="Demo: bots work on many tasks at once, and the board shows what is in flight and what needs you."'])
    expect(markup).toContain(attribute);
  expect(markup).not.toMatch(/\sautoplay\b|\scontrols\b/);
  expect(landing.headers.get("content-security-policy")).toContain("media-src 'self'");

  for (const [file, extension, type, attribute] of [
    ["sima-demo.mp4", ".mp4", "video/mp4", "src"],
    ["poster.jpg", ".jpg", "image/jpeg", "poster"],
  ] as const) {
    const bytes = await readFile("assets/" + file);
    const length = bytes.length;
    const hash = createHash("sha256").update(bytes).digest("hex").slice(0, 8);
    const path = "/media/sima-demo-" + hash + extension;
    expect(markup).toContain(attribute + '="' + path + '"');
    const response = await f.req(path);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe(type);
    expect(response.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(response.headers.get("content-length")).toBe(String(length));
    expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes);
    const head = await f.req(path, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.headers.get("content-length")).toBe(String(length));
    expect(await head.text()).toBe("");
    if (extension === ".mp4") {
      const range = await f.req(path, { headers: { range: "bytes=0-99" } });
      expect(range.status).toBe(206);
      expect(range.headers.get("content-range")).toBe(`bytes 0-99/${length}`);
      expect(range.headers.get("accept-ranges")).toBe("bytes");
      expect(range.headers.get("content-length")).toBe("100");
      expect(Buffer.from(await range.arrayBuffer())).toEqual(bytes.subarray(0, 100));
      const invalid = await f.req(path, { headers: { range: `bytes=${length}-` } });
      expect(invalid.status).toBe(416);
      expect(invalid.headers.get("content-range")).toBe(`bytes */${length}`);
    }
  }
  expect((await f.req("/media/unknown.mp4")).status).toBe(404);
  expect((await f.req("/media/sima-demo.mp4")).status).toBe(404);
});

test("landing demo does not cache a 500 when the video file goes missing", async () => {
  const hash = createHash("sha256").update(await readFile("assets/sima-demo.mp4")).digest("hex").slice(0, 8);
  const path = "/media/sima-demo-" + hash + ".mp4";
  await rename("assets/sima-demo.mp4", "assets/sima-demo.mp4.hidden");
  try {
    const missing = await f.req(path);
    expect(missing.status).toBe(500);
    expect(missing.headers.get("cache-control")).toBe("no-store");
  } finally {
    await rename("assets/sima-demo.mp4.hidden", "assets/sima-demo.mp4");
  }
  const restored = await f.req(path);
  expect(restored.status).toBe(200);
  expect(restored.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
});

test("landing demo has a hidden pause button that the page script reveals", async () => {
  const html = await (await f.req("/")).text();
  const button = html.match(/<button\b[^>]*class="landing-demo-toggle primary"[^>]*>/)?.[0] ?? "";
  expect(button).toContain('type="button"');
  expect(button).toContain('aria-label="Pause video"');
  expect(button).toMatch(/\shidden\b/);
  expect(html.indexOf(button)).toBeGreaterThan(html.indexOf("<video"));
  expect(html).toContain('<script src="/demo-video.js" defer></script>');
  const js = await f.req("/demo-video.js");
  expect(js.status).toBe(200);
  const script = await js.text();
  for (const text of ['Pause video', 'Play video', 'toggle.hidden = !autoplay', 'video.play().catch(sync)'])
    expect(script).toContain(text);
});

test("landing hero shows the demo video in place of the static board preview", async () => {
  const response = await f.req("/");
  expect(response.status).toBe(200);
  const html = await response.text();
  const hero = html.match(/<div class="landing-hero">[\s\S]*?<\/div>/)?.[0] ?? "";
  expect(hero).toContain("Your bots handle many tasks at once. sima keeps you organized and up to date.");
  expect(hero).toContain('href="/login">Sign in with GitHub</a>');
  expect(hero.match(/<video\b/g)).toHaveLength(1);
  expect(html).not.toMatch(/landing-preview|preview-(?:column|card|avatar|options)|Check invoices/);
  expect(html).not.toMatch(/\bstyle\s*=/i);
  for (const file of ["/style.css", "/theme.css"]) {
    const css = await f.req(file);
    expect(css.status, file).toBe(200);
    expect(await css.text(), file).not.toMatch(/preview/);
  }
});

test("served web pages use bot terminology", async () => {
  const h = await f.human(42);
  const responses = [
    await f.req("/"),
    await f.authorize(await f.register(), h),
    await f.req("/consent"),
    await f.req("/", { headers: { cookie: h.cookie + "; sima_stream=0" } }),
  ];
  expect(responses.map(response => response.status)).toEqual([200, 200, 404, 200]);
  for (const [index, response] of responses.entries()) {
    let html = await response.text();
    // The board's #setup-text contains preserved MCP instructions, not web UI copy.
    if (index === 3) {
      expect(html).toContain('<code id="setup-text">');
      html = html.replace(/(<code id="setup-text">)[\s\S]*?(<\/code>)/, "$1$2");
    }
    expect(html).not.toMatch(/agent/i);
  }
});

test("body classes distinguish the board, landing and consent pages", async () => {
  const landing = await f.req("/");
  expect(landing.status).toBe(200);
  expect(await landing.text()).toContain('<body class="landing">');

  const h = await f.human(40);
  const board = await f.req("/", { headers: { cookie: h.cookie + "; sima_stream=0" } });
  expect(board.status).toBe(200);
  expect(await board.text()).toContain('<body class="board">');

  const consent = await f.authorize(await f.register(), h);
  expect(consent.status).toBe(200);
  expect(await consent.text()).toContain("Connect Bot to your sima board?");
});

test("signed-in board setup text has no surrounding whitespace", async () => {
  const h = await f.human(41);
  const response = await f.req("/", { headers: { cookie: h.cookie + "; sima_stream=0" } });
  expect(response.status).toBe(200);
  const html = await response.text();
  const setup = html.match(/<code id="setup-text">([\s\S]*?)<\/code>/)?.[1];
  expect(setup).toBeTruthy();
  expect(setup).toBe(setup?.trim());
  expect(setup).toContain("instructions:\n\nSave these rules where they load on every turn, before you call any sima tool. For example, use your client&#39;s saved connector instructions, your system prompt, or a memory that always loads. Tool descriptions load only when you call a tool, so they are not enough.\n\nsima shows the human");
  const dialog = html.match(/<dialog\b[^>]*>([\s\S]*?)<\/dialog>/)?.[1] ?? "";
  expect(setup).toContain("review (In review / Blocked): You wait on someone other than the board owner. A watcher checks the item for replies or changes in state. If you cannot set up a watcher, use input.");
  expect(setup).toContain("Run the backup sweep every 30 minutes, even when push is active. Include bots that cannot receive pushes from sima.");
  const welcome = html.match(/<dialog class="get-started-dialog settings-panel" closedby="any" aria-label="Get started">([\s\S]*?)<\/dialog>/)?.[1] ?? "";
  expect(welcome).toContain("Got it");
  expect(welcome).toContain("Close Get started");
  expect(html.match(/id="setup-text"/g)).toHaveLength(1);
  expect(dialog).toContain('id="setup-text"');
  expect(welcome).toContain(`<code data-setup-text>${setup}</code>`);
  for (const panel of [dialog, welcome]) {
    expect(panel).toContain("<li>Copy the bot instructions. Paste them into your bot. If you use several Grok Bots, tell only one of them.</li>");
    expect(panel).toContain("<li>Approve access when your bot connects to sima.</li>");
    expect(panel).toContain("<li>Setup is complete. Your bot's cards appear on this board.</li>");
    expect(panel).toContain(`If your bot cannot add connectors, add <code class="setup-url">${f.base}/mcp</code> in its settings. Then tell it "Set up sima".`);
    expect(panel).toContain("<details><summary>Bot instructions</summary>");
    expect(panel.split("<details>")[0]).toContain("Copy bot instructions");
    expect(panel).toContain('role="status"');
  }
  expect(html.split("<dialog")[0]).not.toContain("Bot setup");
  expect(html.split("<dialog")[0]).toContain("Connected apps");
  expect(html).not.toContain("Paste this into each agent once.");
});

test("Bot setup stays in Settings without a popup if a bot or card exists", async () => {
  const h = await f.human(141);
  const bot = await f.bot(h);
  const checkBoard = async () => {
    const html = await (await f.req("/", { headers: { cookie: h.cookie } })).text();
    expect(html).not.toContain("get-started-dialog");
    expect(html).toContain('<code id="setup-text">');
  };
  await checkBoard();
  await call(bot.client, "start_workstream", { subject: "Keep this card" });
  expect((await f.api(h, "/bots/" + bot.id, {}, "POST")).status).toBe(200);
  expect((await f.board(h)).cards).toHaveLength(1);
  await checkBoard();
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
  const response = await f.req("/", { headers: { cookie: h.cookie + "; sima_stream=0" } });
  expect(response.status).toBe(200);
  const html = await response.text();
  expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
  expect(html).not.toContain("<script>alert(1)</script>");
  expect(response.headers.get("content-security-policy")).toBe(
    expectedCsp,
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
    await f.req("/", { headers: { cookie: h.cookie + "; sima_stream=0" } })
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

test("stream is the default and the four-column board remains available", async () => {
  const h = await f.human(44);
  const { client } = await f.bot(h);
  await call(client, "start_workstream", { subject: "Current work" });
  const html = await (await f.req("/", { headers: { cookie: h.cookie } })).text();
  expect(html).toContain('<main class="stream-view"');
  expect(html).toMatch(/data-cookie="sima_stream"[^>]*aria-checked="true"/);
  expect(html).toMatch(/data-cookie="sima_stream_done"[^>]*aria-checked="false"/);
  const board = await (await f.req("/", { headers: { cookie: h.cookie + "; sima_stream=0" } })).text();
  const main = board.match(/<main class="board-columns"[^>]*>.*?<\/main>/s)![0];
  expect([...main.matchAll(/class="board-column column-(\w+)"/g)].map(m => m[1])).toEqual(["input", "progress", "review", "done"]);
  expect(main).toContain("<h3>Current work</h3>");
});

test("stream view can pause even an empty current and keeps motion in the served assets", async () => {
  const h = await f.human(46);
  const html = await (await f.req("/", { headers: { cookie: h.cookie + "; sima_stream=1" } })).text();
  const main = html.match(/<main class="stream-view".*?<\/main>/s)![0];
  expect(main).toContain("Cards appear here when a bot asks you something.");
  expect(main).not.toContain('class="stream-item"');
  expect(main).toMatch(/<button type="button" class="stream-pause" aria-label="Pause stream"/);
  expect(main).toMatch(/<div class="stream-scene" aria-hidden="true">\s*<svg\b/);
  expect(main).not.toMatch(/<script\b|<style\b|\s(?:style|on\w+)=/i);
  expect(html).toContain('<script src="/refresh.js"></script>');
  const js = await (await f.req("/refresh.js")).text();
  for (const text of ["Play stream", "requestAnimationFrame(", "cancelAnimationFrame(", "prefers-reduced-motion: reduce"])
    expect(js).toContain(text);
  const css = await (await f.req("/style.css")).text();
  expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\)\s*\{\s*\.stream-pause\s*\{\s*display: none/);
  expect(css).toContain("animation-play-state: paused");
  expect(css).not.toContain("stroke-dashoffset");
});

test("stream view replaces the board, brings input and stale thoughts forward and sinks done work", async () => {
  const h = await f.human(45);
  const { client } = await f.bot(h);
  const start = async (subject: string) => (await call(client, "start_workstream", { subject })).result.id;
  const input = await start("Choose a plan");
  const q = (await call(client, "ask", question(input))).result.id;
  const stale = await start("Stalled work");
  const review = await start("Check proposal");
  const done = await start("Finished work");
  await call(client, "set_status", { workstream_id: review, status: "review" });
  await call(client, "set_status", { workstream_id: done, status: "done" });
  await start("Fresh <work>");
  await f.pool.query("UPDATE cards SET updated_at=$1 WHERE id=ANY($2::uuid[])", [
    new Date(Date.now() - STALE_AFTER_MS), [stale, review, done],
  ]);

  const viewer = { ...h, cookie: h.cookie + "; sima_stream=1" };
  const response = await f.req("/", { headers: { cookie: viewer.cookie } });
  expect(response.status).toBe(200);
  expect(response.headers.get("content-security-policy")).toBe(expectedCsp);
  const html = await response.text();
  expect(html).toMatch(/role="switch"[^>]*aria-checked="true"/);
  expect(html).not.toMatch(/board-column|column-cards/);
  expect(html).not.toContain("Fresh <work>");
  const main = html.match(/<main class="stream-view"[^>]*>.*?<\/main>/s)![0];
  const subjects = (page: string, layer: string) => {
    const region = page.match(new RegExp('<section class="' + layer + '\\b.*?</section>', "s"))![0];
    return [...region.matchAll(/<span class="stream-subject">(.*?)<\/span>/g)].map(m => m[1]).sort();
  };
  expect(subjects(main, "stream-attention")).toEqual(["Choose a plan"]);
  expect(subjects(main, "stream-stale")).toEqual(["Stalled work"]);
  expect(subjects(main, "stream-layer")).toEqual(["Check proposal", "Fresh &lt;work&gt;"]);
  const flowing = main.match(/<section class="stream-layer".*?<\/section>/s)![0];
  expect([...flowing.matchAll(/data-depth="(\d+)"/g)].map(m => m[1]).sort()).toEqual(["0", "1"]);
  expect(main).toContain('<span class="stream-status">Needs your input</span>');
  expect(main).toMatch(/<span class="stream-status">Stale · \d+[mhd]<\/span>/);
  expect(main).not.toContain("Finished work");
  expect(main).toContain('class="stream-avatar');
  const withDone = await (await f.req("/", { headers: { cookie: viewer.cookie + "; sima_stream_done=1" } })).text();
  const board = await (await f.req("/", { headers: { cookie: h.cookie + "; sima_stream=0; sima_stream_done=0" } })).text();
  expect(board).toContain("<h3>Finished work</h3>");
  const sinking = withDone.match(/<div\b[^>]*data-status="done"[^>]*>/g);
  expect(sinking).toHaveLength(1);
  expect(sinking![0]).toContain('data-card-id="' + done + '"');

  // Full cards and actions are available only inside the thought dialogs.
  const dialogs = main.match(/<dialog class="stream-dialog".*?<\/dialog>/gs)!;
  expect(dialogs).toHaveLength(4);
  expect(main.match(/<button\b[^>]*class="stream-item"[^>]*aria-haspopup="dialog"/g)).toHaveLength(4);
  expect(main.replace(/<dialog\b.*?<\/dialog>/gs, "")).not.toContain("<article");
  for (const dialog of dialogs) expect(dialog).toContain("<article");
  expect(dialogs.find(dialog => dialog.includes("<h3>Stalled work</h3>"))).toContain('class="stale-mark"');
  const action = "/api/questions/" + q + "/answer";
  const inputDialog = dialogs.find(dialog => dialog.includes("<h3>Choose a plan</h3>"));
  expect(inputDialog).toContain('action="' + action + '"');
  expect(inputDialog).toContain('name="csrf" value="' + h.csrf + '"');
  expect(inputDialog).toContain('name="answer" value="yes"');
  expect(inputDialog).toContain('aria-label="Your answer"');
  expect((await f.form(viewer, action, { answer: "yes" })).status).toBe(303);
  const updated = await (await f.req("/", { headers: { cookie: viewer.cookie } })).text();
  expect(subjects(updated, "stream-attention")).toEqual([]);
  expect(subjects(updated, "stream-stale")).toEqual(["Stalled work"]);
  expect(subjects(updated, "stream-layer")).toContain("Choose a plan");
});

test("legacy open cards of removed bots stay stored but hidden", async () => {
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
  const response = await f.req("/", { headers: { cookie: h.cookie + "; sima_stream=0" } });
  expect(response.status).toBe(200);
  const html = await response.text();
  expect(html).toContain("Visible work");
  expect(html).not.toContain("Legacy progress");
  expect(html).not.toContain("Legacy review");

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
    await f.req("/", { headers: { cookie: h.cookie + "; sima_stream=0" } })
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
    (await f.req("/logout", { headers: { cookie: h.cookie + "; sima_stream=0" } })).status,
  ).toBe(404);
  expect((await f.form(h, "/logout", {}, false)).status).toBe(403);
  expect(
    (await f.form(h, "/logout", {}, true, "https://evil.example")).status,
  ).toBe(403);
  await f.board(h);
  expect((await f.form(h, "/logout", {})).status).toBe(303);
  expect(
    (await f.req("/api/board", { headers: { cookie: h.cookie + "; sima_stream=0" } })).status,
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
    (await f.req("/api/board", { headers: { cookie: h.cookie + "; sima_stream=0" } })).status,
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

test("New task and Connected apps distinguish connections with the same name", async () => {
  const h = await f.human(47);
  for (const name of ["Shared", "Shared", "Solo"]) {
    const { client } = await f.bot(h, name);
    await call(client, "start_workstream", { name: "Writer", subject: "Draft" });
  }
  const { bots } = await f.board(h);
  const html = await (await f.req("/", { headers: { cookie: h.cookie } })).text();
  const choices = html.match(/<label><input type="radio"[\s\S]*?<\/label>/g)!;
  const apps = html.match(/<form method="post" action="\/api\/bots\/[\s\S]*?<\/form>/g)!;
  expect(choices).toHaveLength(6);
  expect(apps).toHaveLength(3);
  for (const { id, name } of bots) {
    const rows = [...choices, ...apps].filter(row => row.includes(id));
    expect(rows).toHaveLength(3);
    for (const row of rows) {
      const text = row.replace(/<[^>]*>/g, "");
      expect(text).toContain(name);
      if (name === "Shared") expect(text).toContain(id.slice(-8));
      else expect(text).not.toContain(id.slice(-8));
    }
  }
});

test("board uses inline branding, intentional empty columns and favicon links", async () => {
  const h = await f.human(43);
  const response = await f.req("/", { headers: { cookie: h.cookie + "; sima_stream=0" } });
  const html = await response.text();
  expect(html).not.toMatch(/\bin review\b(?! \/ blocked| or blocked)/i);
  const header = html.match(/<header>.*?<\/header>/s)?.[0];
  expect(header).toContain((await readFile("assets/logo.svg", "utf8")).trim());
  expect(header).toContain('role="img" aria-label="sima"');
  expect(html).not.toMatch(/<img\b/i);
  for (const markup of [html, await (await f.req("/")).text()]) {
    expect(markup.match(/<link[^>]*rel="[^"]*icon[^"]*"/gi)).toHaveLength(4);
    for (const path of ["/logo.svg", "/favicon-32.png", "/favicon.ico", "/apple-touch-icon.png", "/theme.css"])
      expect(markup).toContain('href="' + path + '"');
    expect(markup).toContain('<script src="/theme.js"></script>');
  }
  for (const [key, label] of [
    ["input", "Cards appear here when a bot asks you something."],
    ["progress", "No active work"], ["review", "Nothing in review or blocked"],
    ["done", "Nothing finished yet"],
  ]) expect(html).toContain('class="column-empty empty-' + key + '">' + label);
  for (const [key, label] of [
    ["input", "Needs your input"], ["progress", "In progress"],
    ["review", "In review / Blocked"], ["done", "Done"],
  ]) {
    const column = html.match(new RegExp('<section class="board-column column-' + key + '">([\\s\\S]*?)</section>'))?.[1];
    expect(column).toContain('</span>' + label + ' <span class="count">');
    expect(column).toContain('</h2><div class="column-cards" tabindex="0" role="region" aria-label="' + label + ' cards"><p class="column-empty');
    expect(column).toMatch(/<\/p><\/div>$/);
  }
  expect(html).toContain('<details class="board-details"><summary>Connected apps (0)</summary>');
  expect(html).toContain("No apps connected yet.");
  const bot = await f.bot(h, "Codex");
  await call(bot.client, "start_workstream", { subject: "Visible work" });
  const populated = await (await f.req("/", { headers: { cookie: h.cookie + "; sima_stream=0" } })).text();
  expect(populated).toContain('class="column-empty empty-input">Nothing needs you');
  expect(populated).not.toContain("empty-progress");
  expect(populated).toContain('In progress <span class="count">1</span></h2>');
  expect(populated).toContain('aria-label="In progress cards"><article>');
  expect(populated).toContain('<details class="board-details"><summary>Connected apps (1)</summary>');
  expect(populated.match(/<details class="board-details">[\s\S]*?<\/details>/)?.[0]).toContain("<button>Remove</button>");
  expect(populated).not.toContain("Creator: Codex");
  const [board, picker] = populated.split('<dialog class="task-dialog');
  const avatar = new RegExp('class="avatar ' + avatarClass("Codex") + '"', "g");
  expect(board.match(avatar)).toHaveLength(2);
  expect(picker.match(avatar)).toHaveLength(1);
});
