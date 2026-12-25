import { createHmac, randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { Socket } from "node:net";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { postCallback, validateCallback, verifyCallback } from "../src/event-callback.js";

const mocks = vi.hoisted(() => ({ lookup: vi.fn(), request: vi.fn() }));
vi.mock("node:dns/promises", () => ({ lookup: mocks.lookup }));
vi.mock("node:https", () => ({ default: { request: mocks.request } }));

const url = "https://receiver.example/callback";
const key = (length = 32) => "whsec_" + randomBytes(length).toString("base64");
const secret = key();
const address = { address: "8.8.8.8", family: 4 };
const invalid = { code: -32602 };

beforeEach(() => {
  vi.resetAllMocks();
  mocks.lookup.mockResolvedValue([address]);
});
afterEach(() => { vi.restoreAllMocks(); });

function serve(status = 200, reply = (challenge: string) => JSON.stringify({ challenge })) {
  const posts: { raw: string; headers: Record<string, string> }[] = [];
  mocks.request.mockImplementation((_url, options, callback) => Object.assign(new EventEmitter(), {
    end(raw: string) {
      posts.push({ raw, headers: options.headers });
      const res = Object.assign(new EventEmitter(), {
        statusCode: status, headers: { location: "https://localhost/" }, destroy() {},
      });
      callback(res);
      res.emit("data", Buffer.from(reply(JSON.parse(raw).challenge)));
      res.emit("end");
    },
  }));
  return posts;
}

test("accepts only canonical whsec_ base64 for keys of 24 to 64 bytes", () => {
  for (const valid of [key(24), key(25), key(64)]) validateCallback(url, valid);
  for (const bad of ["", secret.slice(6), key(23), key(65), secret + "!", secret + "\n", secret.slice(0, -1)])
    expect(() => validateCallback(url, bad)).toThrow(expect.objectContaining(invalid));
});

test("rejects malformed or local callbacks even when the URL parser normalizes the input", async () => {
  for (const bad of ["http://receiver.example", "https://@receiver.example", "https://user@receiver.example",
    url + "#", url + "#part", "https://127.1", "https://[::1]", "https://[::ffff:127.0.0.1]",
    "https://[::ffff:8.8.8.8]", "https://0x7f000001", "https://169.254.169.254"])
    await expect(verifyCallback("bad", bad, secret, "sub")).rejects.toMatchObject(invalid);
  expect(mocks.lookup).not.toHaveBeenCalled();
  expect(mocks.request).not.toHaveBeenCalled();
});

test("one non-public DNS address blocks the entire callback", async () => {
  for (const ip of ["127.0.0.1", "10.0.0.1", "172.16.0.1", "192.168.0.1", "100.64.0.1", "169.254.169.254",
    "0.0.0.0", "::", "::1", "fe80::1", "fc00::1", "::ffff:10.0.0.1", "64:ff9b::a00:1", "2001:db8::1"]) {
    mocks.lookup.mockResolvedValue([address, { address: ip, family: ip.includes(":") ? 6 : 4 }]);
    await expect(verifyCallback("private", url, secret, "sub")).rejects.toMatchObject(invalid);
  }
  expect(mocks.request).not.toHaveBeenCalled();
});

test("pins the validated address for TLS and checks DNS again for each delivery", async () => {
  const posts = serve();
  await verifyCallback("rebind", url, secret, "sub");
  expect(posts).toHaveLength(1);
  mocks.lookup.mockResolvedValue([{ address: "169.254.169.254", family: 4 }]);
  const [target, options] = mocks.request.mock.calls[0];
  expect(target.hostname).toBe("receiver.example");
  expect(options.agent).toBe(false);
  expect(options.rejectUnauthorized).not.toBe(false);
  const dial = vi.fn();
  options.lookup(target.hostname, { all: true }, dial);
  expect(dial).toHaveBeenCalledWith(null, [address]);
  options.lookup(target.hostname, {}, dial);
  expect(dial).toHaveBeenCalledWith(null, address.address, address.family);
  await expect(postCallback(url, [secret], "sub", "msg", {})).rejects.toMatchObject(invalid);
  expect(posts).toHaveLength(1);
});

test("signs the verification and each exact delivery body with the supplied keys", async () => {
  const posts = serve();
  const old = key(24);
  const now = Date.now();
  vi.spyOn(Date, "now").mockReturnValue(now);
  await verifyCallback("sign", url, secret, "sub");
  const body = { eventId: "msg", data: { title: "New café" } };
  await expect(postCallback(url, [secret, old], "sub", "msg", body)).resolves.toBe(200);
  expect(JSON.parse(posts[0].raw)).toEqual({ type: "verification", challenge: expect.any(String) });
  expect(posts[0].headers["webhook-id"]).toMatch(/^msg_verification_[a-zA-Z0-9_-]+$/);
  expect(JSON.parse(posts[1].raw)).toEqual(body);
  expect(posts[1].headers["webhook-id"]).toBe("msg");
  posts.forEach(({ raw, headers }, i) => {
    expect(headers["X-MCP-Subscription-Id"]).toBe("sub");
    expect(headers["webhook-timestamp"]).toBe(String(Math.floor(now / 1000)));
    const signed = [headers["webhook-id"], headers["webhook-timestamp"], raw].join(".");
    const expected = (i ? [secret, old] : [secret]).map(k =>
      "v1," + createHmac("sha256", Buffer.from(k.slice(6), "base64")).update(signed).digest("base64"));
    expect(headers["webhook-signature"].split(" ")).toEqual(expected);
  });
});

test("coalesces verification by principal and URL and expires the cache", async () => {
  const posts = serve();
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  await Promise.all(["a", "b"].map(id => verifyCallback("cache", url, secret, id)));
  await verifyCallback("cache", url, key(), "c");
  expect(posts).toHaveLength(1);
  await verifyCallback("other", url, secret, "a");
  await verifyCallback("cache", url + "/new", secret, "a");
  clock.mockReturnValue(now + 301_000);
  await verifyCallback("cache", url, secret, "a");
  expect(new Set(posts.map(post => JSON.parse(post.raw).challenge)).size).toBe(4);
});

test("reports temporary verification limits and the remaining host cooldown when known", async () => {
  serve();
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  const verify = (i: number) => verifyCallback("limit", "https://limit.example/" + i, secret, "sub");
  const pending = Array.from({ length: 16 }, (_, i) => verify(i));
  await expect(verify(16)).rejects.toMatchObject({ code: -32025, data: { limit: "verification" } });
  await Promise.all(pending);
  for (let i = 16; i < 60; i++) await verify(i);
  clock.mockReturnValue(now + 15_000);
  await expect(verify(60)).rejects.toMatchObject({
    code: -32025, data: { limit: "verification", retryAfterMs: 45_000 },
  });
  clock.mockReturnValue(now + 60_000);
  await verify(60);
});

test("requires an exact challenge in a bounded 2xx body and never follows redirects", async () => {
  for (const reply of [() => "", () => "{}", (value: string) => JSON.stringify({ challenge: "!" + value.slice(1) }),
    (challenge: string) => " ".repeat(4096) + JSON.stringify({ challenge })]) {
    serve(200, reply);
    await expect(verifyCallback("fail", url, secret, "sub")).rejects.toMatchObject({
      code: -32027, data: { reason: "challenge_failed" },
    });
  }
  const posts = serve(307);
  await expect(verifyCallback("fail", url, secret, "sub")).rejects.toMatchObject({ code: -32027 });
  await expect(postCallback(url, [secret], "sub", "msg", {})).resolves.toBe(307);
  expect(posts).toHaveLength(2);
});

test("never returns callback URLs or raw endpoint errors", async () => {
  mocks.lookup.mockRejectedValue(new Error(url));
  await expect(verifyCallback("dns", url, secret, "sub")).rejects.toMatchObject({
    code: -32027, message: "CallbackEndpointError", data: { reason: "connection_refused" },
  });
});

test("times out before a slow DNS response can start a request", async () => {
  const slow = new AbortController();
  vi.spyOn(AbortSignal, "timeout").mockReturnValue(slow.signal);
  mocks.lookup.mockImplementation(() => {
    queueMicrotask(() => slow.abort());
    return new Promise(() => {});
  });
  await expect(verifyCallback("timeout", url, secret, "sub")).rejects.toMatchObject({
    code: -32027, data: { reason: "timeout" },
  });
  expect(mocks.request).not.toHaveBeenCalled();
});

test("the callback deadline stops waiting for signing keys and prevents a late POST", async () => {
  const slow = new AbortController();
  vi.spyOn(AbortSignal, "timeout").mockReturnValue(slow.signal);
  const posts = serve();
  let release!: () => void;
  const keys = () => new Promise<string[]>(resolve => {
    release = () => resolve([secret]);
    slow.abort();
  });
  await expect(postCallback(url, keys, "sub", "msg", {})).rejects.toMatchObject({ data: { reason: "timeout" } });
  release();
  await new Promise(resolve => setImmediate(resolve));
  expect(posts).toHaveLength(0);
});

test.each(["close", "upgrade", "timeout"])("fails verification on %s without a response or error", async event => {
  const slow = new AbortController();
  vi.spyOn(AbortSignal, "timeout").mockReturnValue(slow.signal);
  const socket = new Socket();
  const req = Object.assign(new EventEmitter(), {
    end() {
      if (event === "timeout") slow.abort();
      else req.emit(event, {}, socket);
    },
  });
  mocks.request.mockReturnValue(req);
  await expect(verifyCallback(event, url, secret, "sub")).rejects.toMatchObject({
    code: -32027, data: { reason: event === "timeout" ? "timeout" : "connection_refused" },
  });
  if (event === "upgrade") expect(socket.destroyed).toBe(true);
});
