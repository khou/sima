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

test("unsupported encodings and bounded inflation use the default color", () => {
  for (const png of [
    testPng(0, 0, 0, { depth: 16 }),
    testPng(0, 0, 0, { interlace: 1 }),
    testPng(0, 0, 0, { raw: Buffer.alloc(1024 * 1024) }),
  ]) expect(parseAvatar(encode(png))).toMatchObject({ color: "#6b7280" });
});

describe("workspace avatars", () => {
  const f = fixture();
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
    const html = await (await get("/")).text();
    expect(html.split('<img class="avatar-img" src="' + path + '" alt="Icon &amp; &quot;bot&quot;">')).toHaveLength(3);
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
    expect(await css.text()).toBe(".avatar-c-a03050{border-left-color:#a03050}");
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
