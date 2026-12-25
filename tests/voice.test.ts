import { randomBytes } from "node:crypto";
import { afterEach, expect, test, vi } from "vitest";
import { expectedCsp, fixture, type Human } from "./helpers.js";

const f = fixture();
const url = "https://example.org/transcribe";
const key = randomBytes(20).toString("hex");
const clip = (h: Human, bytes = 32000) => f.req("/api/transcribe", {
  method: "POST", body: new Uint8Array(bytes),
  headers: { "Content-Type": "audio/pcm", cookie: h.cookie, origin: f.base, "X-CSRF-Token": h.csrf },
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

test("microphone permission is same-origin and the optional endpoint needs both settings", async () => {
  const h = await f.human(1);
  for (const [apiKey, endpoint] of [[undefined, undefined], [key, undefined], [undefined, url]]) {
    vi.stubEnv("SIMA_TRANSCRIBE_URL", endpoint);
    vi.stubEnv("SIMA_TRANSCRIBE_API_KEY", apiKey);
    await f.restartApp();
    const board = await f.req("/", { headers: { cookie: h.cookie } });
    expect(board.headers.get("permissions-policy")).toBe("microphone=(self)");
    expect(board.headers.get("content-security-policy")).toBe(expectedCsp);
    expect(await board.text()).not.toContain("data-transcribe");
    expect((await clip(h)).status).toBe(404);
    expect((await f.req("/api/transcribe", { method: "POST" })).status).toBe(404);
  }
});

test("transcription enforces session, CSRF, sample count and workspace quota before forwarding", async () => {
  vi.stubEnv("SIMA_TRANSCRIBE_URL", url);
  vi.stubEnv("SIMA_TRANSCRIBE_API_KEY", key);
  const local = fetch;
  const upstream = vi.fn(async (init: RequestInit) => {
    expect(init.headers).toMatchObject({ Authorization: "Bearer " + key });
    expect(init.redirect).toBe("error");
    const file = (init.body as FormData).get("file") as File;
    expect(file.type).toBe("audio/wav");
    const data = Buffer.from(await file.arrayBuffer());
    expect(data.toString("ascii", 0, 4)).toBe("RIFF");
    expect(data.readUInt32LE(24)).toBe(16000);
    expect(data.readUInt32LE(40)).toBe(data.length - 44);
    return Response.json({ text: "Review this draft.", ignored: "metadata" });
  });
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init: RequestInit = {}) =>
    String(input) === url ? upstream(init) : local(input, init));
  await f.restartApp();
  const h = await f.human(2);
  const second = await f.human(2);
  const board = await (await f.req("/", { headers: { cookie: h.cookie } })).text();
  expect(board).toContain("data-transcribe");
  expect(board).not.toContain(key);
  expect(board).not.toContain(url);
  expect((await clip({ ...h, cookie: "" })).status).toBe(401);
  expect((await clip({ ...h, csrf: "" })).status).toBe(403);
  expect((await clip(h, 0)).status).toBe(400);
  expect((await clip(h, 1)).status).toBe(400);
  expect((await clip(h, 60 * 32000 + 2)).status).toBe(413);
  expect((await clip(h, 5000001)).status).toBe(413);
  expect(upstream).not.toHaveBeenCalled();
  expect(await (await clip(h, 60 * 32000)).json()).toEqual({ text: "Review this draft." });
  upstream.mockResolvedValueOnce(new Response("private error", { status: 500 }));
  const failed = await clip(h);
  expect(failed.status).toBe(502);
  expect(await failed.text()).not.toContain("private error");
  for (let i = 6; i < 20; i++) expect((await clip(h)).status).toBe(200);
  expect((await clip(second)).status).toBe(429);
  expect((await clip(await f.human(3))).status).toBe(200);
});
