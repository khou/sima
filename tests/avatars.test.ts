import { describe, expect, test } from "vitest";
import { createHash } from "node:crypto";
import { parseAvatar } from "../src/avatar.js";
import { fixture, call } from "./helpers.js";
import { testPng } from "./png-fixture.js";

const encode = (png: Buffer) => png.toString("base64");
const digest = (png: Buffer) => createHash("sha256").update(png).digest("hex");

test("dominant color ignores transparent and near-white pixels and averages a bucket", () => {
  const raw = Buffer.from([0, 32, 80, 144, 255, 36, 84, 148, 255,
    255, 250, 240, 255, 10, 20, 30, 127, 200, 10, 30, 255]);
  expect(parseAvatar(encode(testPng(0, 0, 0, { width: 5, raw })))).toMatchObject({ color: "#225292" });
});

test.each([
  [0, [0, 64], "#404040"],
  [2, [0, 32, 80, 144], "#205090"],
  [3, [0, 0], "#205090"],
  [4, [0, 64, 255], "#404040"],
  [6, [0, 32, 80, 144, 255], "#205090"],
] as const)("supports 8-bit color type %s", (colorType, bytes, color) => {
  expect(parseAvatar(encode(testPng(0, 0, 0, {
    colorType, raw: Buffer.from(bytes), palette: colorType === 3 ? Buffer.from([32, 80, 144]) : undefined,
  })))).toMatchObject({ color });
});

test.each([0, 1, 2, 3, 4])("unfilters scanlines using filter %s", filter => {
  // Both rows contain two identical grayscale pixels of value 64.
  const second = [[64, 64], [64, 0], [0, 0], [32, 0], [0, 0]][filter];
  expect(parseAvatar(encode(testPng(0, 0, 0, {
    colorType: 0, width: 2, height: 2, raw: Buffer.from([0, 64, 64, filter, ...second]),
  })))).toMatchObject({ color: "#404040" });
});

test("unsupported encodings use the default color", () => {
  for (const png of [
    testPng(0, 0, 0, { depth: 16 }),
    testPng(0, 0, 0, { interlace: 1 }),
  ]) expect(parseAvatar(encode(png))).toMatchObject({ color: "#6b7280" });
});

test("rejects PNG data that exceeds the inflate cap", () => {
  expect(parseAvatar(encode(testPng(0, 0, 0, { raw: Buffer.alloc(1024 * 1024) })))).toBe("Invalid PNG data");
});

function badHeaderCrc() {
  const png = testPng();
  png[32] ^= 1;
  return png;
}

test("rejects a bad IHDR CRC", () => {
  expect(parseAvatar(encode(badHeaderCrc()))).toBe("Invalid PNG chunk");
});

test("rejects a bad IDAT CRC", () => {
  const png = testPng();
  png[33 + png.readUInt32BE(33) + 11] ^= 1;
  expect(parseAvatar(encode(png))).toBe("Invalid PNG chunk");
});

test("rejects a second IHDR chunk", () => {
  const png = testPng();
  expect(parseAvatar(encode(Buffer.concat([png.subarray(0, 33), png.subarray(8, 33), png.subarray(33)])))).toBe("Invalid PNG chunk");
});

test("rejects non-zlib IDAT data", () => {
  expect(parseAvatar(encode(testPng(0, 0, 0, { idat: Buffer.from("not zlib") })))).toBe("Invalid PNG data");
});

describe("workspace avatar limit", () => {
  const f = fixture(undefined, { avatarsPerWorkspace: 2 });

  test("refuses new names at the cap and still refreshes and replaces existing avatars", async () => {
    const { client } = await f.bot(await f.human(811));
    const png = testPng();
    const upload = (name: string, image = png) =>
      call(client, "set_avatar", { name, image_base64: encode(image) });

    for (const name of ["First", "Second"])
      expect((await upload(name)).result).toEqual({ message: "Avatar saved" });
    expect((await upload("Third")).error).toBe("Avatar limit reached (2 per workspace)");
    expect((await upload("First")).result).toEqual({ message: "Avatar saved" });
    const replacement = testPng(160, 48, 80);
    expect((await upload("First", replacement)).result).toEqual({ message: "Avatar saved" });
    expect((await f.pool.query("SELECT bot_name,sha256 FROM bot_avatars ORDER BY bot_name")).rows).toEqual([
      { bot_name: "First", sha256: digest(replacement) },
      { bot_name: "Second", sha256: digest(png) },
    ]);
  });
});

describe("workspace avatars", () => {
  const f = fixture();
  test("check_answers name describes answer ownership and the avatar reminder", async () => {
    const h = await f.human(808);
    const { client } = await f.bot(h);
    const { tools } = await client.listTools();
    expect(tools.find(tool => tool.name === "check_answers")?.inputSchema.properties?.name).toHaveProperty(
      "description", "Your own bot name. sima returns only answers for cards owned by this name and tells you when your bot icon is missing. Without a name, it returns only answers on unnamed cards.",
    );
  });

  test("board avatars do not cross workspaces with the same bot name", async () => {
    const a = await f.human(806), b = await f.human(807);
    const name = "Shared bot";
    const { client } = await f.bot(a, name);
    const { client: otherClient } = await f.bot(b, name);
    const png = testPng();
    expect((await call(client, "set_avatar", { name, image_base64: encode(png) })).result).toEqual({ message: "Avatar saved" });
    await call(client, "start_workstream", { subject: "Workspace A", name });
    const card = (await call(otherClient, "start_workstream", { subject: "Workspace B", name })).result.id;
    const html = await (await f.req("/", { headers: { cookie: b.cookie } })).text();
    expect(html).toContain('<article><div class="card-heading"><h3>Workspace B</h3>');
    expect(html).not.toContain('<img class="avatar-img"');
    expect(html).not.toContain('class="avatar-c-');
    expect(html).toMatch(/<span class="avatar avatar-\d" aria-hidden="true">S<\/span>/);
    const board = await f.board(b);
    expect(board.cards).toEqual([expect.objectContaining({ id: card, bot_name: name, avatar_hash: null })]);
    expect(board.bots).toEqual([expect.objectContaining({ name, avatar_hash: null })]);
    expect(await (await f.req("/", { headers: { cookie: a.cookie } })).text()).toContain(
      '<img class="avatar-img" src="/avatars/' + digest(png) + '.png" alt="Shared bot">',
    );
  });

  test("set_avatar rejects a bad CRC without storing an avatar", async () => {
    const h = await f.human(809);
    const { client } = await f.bot(h);
    const name = "Invalid CRC bot";
    expect((await call(client, "set_avatar", { name, image_base64: encode(badHeaderCrc()) })).error).toBe("Invalid PNG chunk");
    expect((await f.pool.query("SELECT * FROM bot_avatars WHERE bot_name=$1", [name])).rowCount).toBe(0);
  });

  test("MCP authenticates before parsing JSON and returns JSON parse errors", async () => {
    const h = await f.human(810);
    const { tokens } = await f.bot(h);
    const post = (body: string, authenticated = false) => f.req("/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(authenticated ? { authorization: "Bearer " + tokens.access_token } : {}),
      },
      body,
    });
    for (const size of [70, 513])
      expect((await post(JSON.stringify({ padding: "a".repeat(size * 1024) }))).status).toBe(401);
    const malformed = await post("{", true);
    expect(malformed.status).toBe(400);
    expect(await malformed.json()).toEqual({ error: "bad request" });
  });

  test("check_answers requests an avatar only for a missing named bot in this workspace", async () => {
    const h = await f.human(804), other = await f.human(805);
    const { client } = await f.bot(h);
    const { client: otherClient } = await f.bot(other);
    const name = "Named bot";
    const missing = {
      avatar_missing: true,
      avatar_hint: "Send your app icon as a PNG with set_avatar, using your name and the image.",
    };
    const check = (args = {}) => call(client, "check_answers", args);
    const expectAbsent = (response: unknown) => {
      expect(response).not.toHaveProperty("avatar_missing");
      expect(response).not.toHaveProperty("avatar_hint");
    };
    expect(await check({ name })).toMatchObject(missing);
    expectAbsent(await check());
    expect((await call(client, "set_avatar", {
      name, image_base64: encode(testPng(32, 80, 144)),
    })).result).toEqual({ message: "Avatar saved" });
    expectAbsent(await check({ name: "  Named bot  " }));
    expectAbsent(await check());
    expect(await check({ name: "Another bot" })).toMatchObject(missing);
    expect(await call(otherClient, "check_answers", { name })).toMatchObject(missing);
  });

  test("upload, serve, refresh and replace an avatar by bot name", async () => {
    const h = await f.human(801), other = await f.human(802);
    const { client } = await f.bot(h, 'Icon & "bot"');
    const name = 'Icon & "bot"';
    const png = testPng(32, 80, 144, { padding: 70000 });
    const sha = digest(png);
    const upload = (image: Buffer, botName = name) => call(client, "set_avatar", { name: botName, image_base64: encode(image) });
    const get = (path: string, cookie = h.cookie) => f.req(path, { headers: { cookie } });
    const path = "/avatars/" + sha + ".png";
    await call(client, "start_workstream", { subject: "Named", name });
    await call(client, "start_workstream", { subject: "Fallback", name: "Another bot" });
    expect((await upload(png)).result).toEqual({ message: "Avatar saved" });
    const row = async () => (await f.pool.query("SELECT * FROM bot_avatars WHERE bot_name=$1", [name])).rows[0];
    const first = await row();
    expect(first).toMatchObject({ png, sha256: sha, color: "#205090" });
    const board = await f.board(h);
    expect(board.cards).toEqual(expect.arrayContaining([
      expect.objectContaining({ bot_name: name, avatar_hash: sha, avatar_color: "#205090" }),
      expect.objectContaining({ bot_name: "Another bot", avatar_hash: null, avatar_color: null }),
    ]));
    expect(board.bots[0]).toMatchObject({ name, avatar_hash: sha, avatar_color: "#205090" });
    const response = await get(path);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/png");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
    expect(Buffer.from(await response.arrayBuffer())).toEqual(png);
    expect((await f.req(path)).status).toBe(401);
    expect((await get(path, other.cookie)).status).toBe(404);
    expect((await get("/avatars/invalid.png")).status).toBe(404);
    expect((await get("/avatars/" + "0".repeat(64) + ".png")).status).toBe(404);
    const stream = await (await get("/")).text();
    expect(stream).toContain('class="stream-float avatar-c-205090"');
    expect(stream).toContain('<span class="stream-avatar"');
    const html = await (await get("/", h.cookie + "; sima_stream=0")).text();
    const [boardHtml, picker] = html.split('<dialog class="task-dialog');
    const avatar = '<img class="avatar-img" src="' + path + '" alt="Icon &amp; &quot;bot&quot;">';
    expect(boardHtml.split(avatar)).toHaveLength(3);
    expect(picker.split(avatar)).toHaveLength(3); // Connected client and named bot.
    expect(html).toContain('class="avatar-c-205090"');
    expect(html).toContain('aria-hidden="true">A</span>');
    expect(html).toContain('href="/avatar-colors.css"');
    expect((await f.req("/avatar-colors.css")).status).toBe(401);
    expect(await (await get("/avatar-colors.css", other.cookie)).text()).toBe("");
    await f.pool.query("UPDATE bot_avatars SET updated_at=now()-interval '1 day',color='#abcdef' WHERE bot_name=$1", [name]);
    const old = await row();
    await upload(png);
    const updated = await row();
    expect(updated.updated_at.getTime()).toBeGreaterThan(old.updated_at.getTime());
    expect({ ...updated, updated_at: old.updated_at }).toEqual(old);
    const replacement = testPng(160, 48, 80);
    await upload(replacement);
    expect(await row()).toMatchObject({ png: replacement, sha256: digest(replacement), color: "#a03050" });
    expect((await get(path)).status).toBe(404);
    expect((await get("/avatars/" + digest(replacement) + ".png")).status).toBe(200);
    await upload(replacement, "Same color");
    await upload(replacement, "Invalid color");
    await f.pool.query("UPDATE bot_avatars SET color='red}body{display:none' WHERE bot_name='Invalid color'");
    const css = await get("/avatar-colors.css");
    expect(css.headers.get("content-type")).toContain("text/css");
    const rules = await css.text();
    expect(rules).toBe(".avatar-c-a03050{border-left-color:#a03050;--bot-color:#a03050}");
    const cacheBusted = await get("/avatar-colors.css?v=1");
    expect(cacheBusted.status).toBe(200);
    expect(await cacheBusted.text()).toBe(rules);
  });

  test("rejects bad base64, non-PNG, oversize and invalid dimensions", async () => {
    const h = await f.human(803);
    const { client } = await f.bot(h);
    for (const [image_base64, error] of [
      ["not base64!", "Invalid base64"],
      [encode(Buffer.from("not PNG")), "Invalid PNG header"],
      [encode(testPng(0, 0, 0, { padding: 256 * 1024 })), "256 KB"],
      ...[0, 1025, 0xffffffff].map(width => [encode(testPng(0, 0, 0, { width })), "dimensions"]),
      [encode(testPng(0, 0, 0, { height: 1025 })), "dimensions"],
    ]) {
      expect((await call(client, "set_avatar", { name: "Bot", image_base64 })).error).toContain(error);
    }
    expect((await f.pool.query("SELECT * FROM bot_avatars WHERE bot_name='Bot'")).rowCount).toBe(0);
  });
});
