import { expect, test, vi } from "vitest";
import { fixture, call, expectedCsp, type Human } from "./helpers.js";
import { boardThemeCss, boardThemeSettings, boardThemeVersion } from "../src/board-theme.js";
import { hash } from "../src/db.js";

const f = fixture();
const defaults = { mode: "system", accent: null, font: "inter", font_size: "default" };
const settings = async (human: number) => (await f.pool.query(
  "SELECT s.*,s.xmin::text AS version FROM workspace_settings s JOIN workspaces w ON w.id=s.workspace_id JOIN users u ON u.id=w.user_id WHERE u.login=$1",
  ["human" + human],
)).rows;
const get = (h: Human, path = "/") => f.req(path, { headers: { cookie: h.cookie } });
const stylesheet = async (h: Human) => (await get(h, "/board-theme.css")).text();
const version = (html: string) => html.match(/href="(\/board-theme\.css\?v=[0-9a-f]+)"/)?.[1];

test("invalid board theme fields return MCP errors without changing settings", async () => {
  const h = await f.human(201), { client } = await f.bot(h);
  const before = await settings(201);
  expect(before).toEqual([]);
  const invalid = [
    { name: "Bot", mode: "invalid" },
    ...["red", "#fff", "#12345g", "#1234567", "url(x)", "#fff;}body{}", "#123456\n", " #123456"].map(accent => ({ name: "Bot", accent })),
    { name: "Bot", accent: null },
    { name: "Bot", font: "Arial" },
    { name: "Bot", font_size: "huge" },
    { mode: "glass" },
    { name: "", mode: "glass" },
    { name: "   ", mode: "glass" },
    { name: "x".repeat(101), mode: "glass" },
  ];
  for (const args of invalid) {
    expect((await client.callTool({ name: "set_board_theme", arguments: args })).isError).toBe(true);
    expect(await settings(201)).toEqual(before);
  }
  await call(client, "set_board_theme", { name: "Bot", mode: "dark" });
  const stored = await settings(201);
  for (const args of invalid) {
    expect((await client.callTool({ name: "set_board_theme", arguments: args })).isError).toBe(true);
    expect(await settings(201)).toEqual(stored);
  }
});

test("workspace settings CHECKs reject each invalid field and allow NULL accent", async () => {
  await f.human(211);
  const { rows: [workspace] } = await f.pool.query(
    "SELECT w.id FROM workspaces w JOIN users u ON u.id=w.user_id WHERE u.github_id=$1", ["211"],
  );
  const insert = (row: { mode: string; accent: string | null; font: string; font_size: string }) =>
    f.pool.query("INSERT INTO workspace_settings(workspace_id,mode,accent,font,font_size) VALUES($1,$2,$3,$4,$5)",
      [workspace.id, row.mode, row.accent, row.font, row.font_size]);
  const valid = { ...defaults, accent: "#abcdef" };
  for (const [field, invalid] of [
    ["mode", "invalid"], ["accent", "#1234567"], ["font", "invalid"], ["font_size", "invalid"],
  ]) {
    await expect(insert({ ...valid, [field]: invalid })).rejects.toMatchObject({
      code: "23514", constraint: "workspace_settings_" + field + "_check",
    });
  }
  expect((await insert(defaults)).rowCount).toBe(1);
  expect(await settings(211)).toEqual([expect.objectContaining(defaults)]);
});

test("board theme merges partial updates and reads defaults and current settings without writing", async () => {
  const h = await f.human(202), { client } = await f.bot(h);
  const set = async (args: Record<string, unknown> = {}) =>
    (await call(client, "set_board_theme", { name: "Bot", ...args })).result;
  expect(await set()).toEqual(defaults);
  expect(await settings(202)).toEqual([]);
  expect(await set({ mode: "glass" })).toEqual({ ...defaults, mode: "glass" });
  expect(await set({ accent: "#3B82F6" })).toEqual({ ...defaults, mode: "glass", accent: "#3b82f6" });
  const expected = { mode: "glass", accent: "#3b82f6", font: "serif", font_size: "large" };
  expect(await set({ name: "Second name", font: "serif", font_size: "large" })).toEqual(expected);
  const stored = await settings(202);
  expect(stored).toEqual([expect.objectContaining({ ...expected, updated_by_name: "Second name", updated_at: expect.any(Date) })]);
  expect(await set({ name: "Reader" })).toEqual(expected);
  expect(await settings(202)).toEqual(stored);
  expect(await set({ mode: "system", font: "inter", font_size: "default" })).toEqual({ ...defaults, accent: "#3b82f6" });
});

test("default accent resets the stored color without changing other settings", async () => {
  const h = await f.human(207), { client } = await f.bot(h);
  const set = async (args: Record<string, unknown>) =>
    (await call(client, "set_board_theme", { name: "Bot", ...args })).result;
  expect(await settings(207)).toEqual([]);
  expect(await set({ accent: "default" })).toEqual(defaults);
  expect(await settings(207)).toEqual([expect.objectContaining({ accent: null })]);
  expect(await set({ accent: "#3b82f6", mode: "glass" })).toEqual({ ...defaults, accent: "#3b82f6", mode: "glass" });
  expect(await stylesheet(h)).toContain("--accent: #3b82f6;");
  expect(await set({ accent: "default" })).toEqual({ ...defaults, mode: "glass" });
  expect(await settings(207)).toEqual([expect.objectContaining({ accent: null, mode: "glass" })]);
  expect(await stylesheet(h)).not.toContain("--accent");
  expect(await set({ font: "serif" })).toEqual({ ...defaults, mode: "glass", font: "serif" });
  expect(await settings(207)).toEqual([expect.objectContaining({ accent: null, mode: "glass", font: "serif" })]);
});

test("board theme is shared by bots in one workspace and isolated from other workspaces", async () => {
  const a = await f.human(203), b = await f.human(204);
  const { client } = await f.bot(a, "First"), { client: second } = await f.bot(a, "Second");
  const { client: other } = await f.bot(b, "Other");
  const before = await stylesheet(b);
  const beforeVersion = version(await (await get(b)).text());
  const expected = { mode: "dark", accent: "#abcdef", font: "mono", font_size: "small" };
  expect((await call(client, "set_board_theme", { name: "First", ...expected })).result).toEqual(expected);
  expect((await call(second, "set_board_theme", { name: "Second" })).result).toEqual(expected);
  expect((await call(other, "set_board_theme", { name: "Other" })).result).toEqual(defaults);
  expect(await stylesheet(a)).toContain("--accent: #abcdef;");
  expect(await stylesheet(b)).toBe(before);
  expect(version(await (await get(b)).text())).toBe(beforeVersion);
  const foreignVersion = await get(b, version(await (await get(a)).text())!);
  expect(foreignVersion.status).toBe(200);
  expect(foreignVersion.headers.get("cache-control")).toBe("no-store");
  expect(await foreignVersion.text()).toBe(before);
  expect(await settings(204)).toEqual([]);
});

test("board stylesheet requires a session and uses safe variables and a content-based version", async () => {
  expect((await f.req("/board-theme.css")).status).toBe(401);
  const h = await f.human(205), { client } = await f.bot(h);
  const initial = await (await get(h)).text();
  expect(initial).toContain('data-board-mode="system"');
  const initialVersion = version(initial);
  expect(initialVersion).toBeTruthy();
  expect(await stylesheet(h)).toBe("");
  const inputs = { mode: "glass", accent: "#D9480F", font: "serif", font_size: "large" };
  const name = "Theme bot <b>&";
  await call(client, "set_board_theme", { name, ...inputs });
  const html = await (await get(h)).text();
  expect(html).toContain('data-board-mode="glass"');
  expect(html).toMatch(/href="\/theme\.css".*href="\/style\.css".*href="\/avatar-colors\.css".*href="\/board-theme\.css\?v=[0-9a-f]+"/s);
  const changedVersion = version(html);
  expect(changedVersion).toBeTruthy();
  expect(changedVersion).not.toBe(initialVersion);
  const response = await get(h, changedVersion!);
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toContain("text/css");
  expect(response.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
  expect(await response.text()).toBe(
    ':root:is([data-theme], :not([data-theme])) {\n' +
    '  --accent: #d9480f;\n' +
    '  --accent-hover: color-mix(in srgb, #d9480f 85%, var(--text));\n' +
    '  --accent-contrast: #111111;\n' +
    '  --font-family: Georgia, "Times New Roman", serif;\n' +
    '  --font-scale: 1.15;\n}\n',
  );
  await call(client, "set_board_theme", { name: "New name", ...inputs });
  expect(version(await (await get(h)).text())).toBe(changedVersion);
  await call(client, "set_board_theme", { name, mode: "light" });
  expect(version(await (await get(h)).text())).not.toBe(changedVersion);
  for (const response of [await f.req("/"), await f.authorize(await f.register(), h), await f.req("/consent"), await f.req("/auth/github/callback")]) {
    const body = await response.text();
    expect(body).not.toContain("/board-theme.css");
    expect(body).not.toContain("data-board-mode");
    expect(body).toContain('data-theme-fixed="glass"');
  }
});

test("only the current stylesheet version gets immutable caching and all authenticated stylesheets vary by cookie", async () => {
  const h = await f.human(208), { client } = await f.bot(h);
  await call(client, "set_board_theme", { name: "Bot", accent: "#3b82f6" });
  const stale = version(await (await get(h)).text())!;
  expect(stale).toBeTruthy();
  await call(client, "set_board_theme", { name: "Bot", accent: "#d9480f" });
  const current = version(await (await get(h)).text())!;
  expect(current).toBeTruthy();
  expect(current).not.toBe(stale);
  const css = boardThemeCss({ ...defaults, accent: "#d9480f" });
  const response = await get(h, current);
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
  expect(response.headers.get("vary")).toMatch(/\bCookie\b/i);
  expect(await response.text()).toBe(css);
  for (const path of [stale, "/board-theme.css?v=bogus", "/board-theme.css", current + "&" + current.split("?")[1]]) {
    const response = await get(h, path);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("vary")).toMatch(/\bCookie\b/i);
    expect(await response.text()).toBe(css);
  }
});

test("changing any one board theme field changes the page stylesheet version", async () => {
  const h = await f.human(209), { client } = await f.bot(h);
  const base = { mode: "glass", accent: "#3b82f6", font: "serif", font_size: "large" };
  const set = async (args: Record<string, unknown>) => call(client, "set_board_theme", { name: "Bot", ...args });
  const pageVersion = async () => version(await (await get(h)).text());
  await set(base);
  const initial = await pageVersion();
  expect(initial).toBeTruthy();
  const changes = [{ mode: "dark" }, { accent: "#d9480f" }, { font: "mono" }, { font_size: "small" }];
  const versions = [];
  for (const change of changes) {
    await set({ ...base, ...change });
    const changed = await pageVersion();
    expect(changed).toBeTruthy();
    expect(changed).not.toBe(initial);
    versions.push(changed);
  }
  expect(new Set(versions).size).toBe(4);
});

test("stylesheet database failures do not get immutable caching", async () => {
  const h = await f.human(210);
  const current = version(await (await get(h)).text())!;
  expect(current).toBeTruthy();
  const query = f.pool.query.bind(f.pool);
  const spy = vi.spyOn(f.pool, "query").mockImplementationOnce(query).mockRejectedValueOnce(new Error("unavailable"));
  try {
    const response = await get(h, current);
    expect(response.status).toBe(500);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(spy).toHaveBeenNthCalledWith(2, expect.stringContaining("FROM workspace_settings"), expect.any(Array));
  } finally {
    spy.mockRestore();
  }
});

test("board theme CSS uses only allowlisted values and picks the better contrast", () => {
  expect(boardThemeCss()).toBe("");
  expect(boardThemeCss(defaults)).toBe("");
  expect(boardThemeVersion()).toBe(boardThemeVersion(defaults));
  const row = { mode: "dark", accent: "#abcdef", font: "serif", font_size: "large" };
  expect(boardThemeVersion(row)).toBe(hash(JSON.stringify([boardThemeCss(row), boardThemeSettings(row).mode])).slice(0, 16));
  expect(boardThemeCss({ mode: "invalid", accent: "#fff;}body{}", font: "constructor", font_size: "toString" })).toBe("");
  expect(boardThemeCss({ ...defaults, accent: "#000000" })).toContain("--accent-contrast: #ffffff;");
  expect(boardThemeCss({ ...defaults, accent: "#FFFFFF" })).toContain("--accent-contrast: #111111;");
  expect(boardThemeCss({ ...defaults, font: "system", font_size: "small" })).toContain('--font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;\n  --font-scale: 0.9;');
  expect(boardThemeCss({ ...defaults, font: "mono" })).toContain("--font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;");
});

test("board theme leaves the exact CSP unchanged", async () => {
  const h = await f.human(206), { client } = await f.bot(h);
  await call(client, "set_board_theme", { name: "Bot", mode: "glass" });
  expect((await f.req("/")).headers.get("content-security-policy")).toBe(expectedCsp);
  expect((await get(h)).headers.get("content-security-policy")).toBe(expectedCsp);
});
