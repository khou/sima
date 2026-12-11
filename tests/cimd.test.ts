import { beforeEach, expect, test, vi } from "vitest";
import { EventEmitter } from "node:events";
import { metadata } from "../src/cimd.js";

const mocks = vi.hoisted(() => ({ lookup: vi.fn(), get: vi.fn() }));
vi.mock("node:dns/promises", () => ({ lookup: mocks.lookup }));
vi.mock("node:https", () => ({ default: { get: mocks.get } }));
const id = "https://client.example/metadata";
const doc = {
  client_id: id,
  redirect_uris: ["https://client.example/callback"],
  token_endpoint_auth_method: "none",
};

beforeEach(() => {
  vi.resetAllMocks();
  mocks.lookup.mockResolvedValue([{ address: "8.8.8.8", family: 4 }]);
});
function serve(body: string, contentType = "application/json") {
  mocks.get.mockImplementation((_url, _options, callback) => {
    const req = new EventEmitter() as EventEmitter & {
      destroy: (err: Error) => void;
    };
    req.destroy = (err) => {
      req.emit("error", err);
    };
    const res = Object.assign(new EventEmitter(), {
      statusCode: 200,
      headers: { "content-type": contentType },
      destroy() {},
    });
    queueMicrotask(() => {
      callback(res);
      res.emit("data", Buffer.from(body));
      res.emit("end");
    });
    return req;
  });
}

test("rejects HTTP client metadata URLs before DNS or network access", async () => {
  expect(await metadata("http://client.example/metadata")).toBeUndefined();
  expect(mocks.lookup).not.toHaveBeenCalled();
  expect(mocks.get).not.toHaveBeenCalled();
});

test.each(["127.0.0.1", "10.0.0.1", "192.168.1.1", "::1", "169.254.169.254"])(
  "rejects non-public DNS address %s",
  async (address) => {
    mocks.lookup.mockResolvedValue([
      { address, family: address.includes(":") ? 6 : 4 },
    ]);
    expect(await metadata(id)).toBeUndefined();
    expect(mocks.get).not.toHaveBeenCalled();
  },
);

test("accepts a matching public HTTPS metadata document", async () => {
  serve(JSON.stringify(doc));
  expect(await metadata(id)).toMatchObject(doc);
  expect(mocks.get).toHaveBeenCalledOnce();
});

test("rejects mismatched client_id", async () => {
  serve(
    JSON.stringify({ ...doc, client_id: "https://other.example/metadata" }),
  );
  expect(await metadata(id)).toBeUndefined();
  expect(mocks.get).toHaveBeenCalledOnce();
});

test("rejects oversized metadata", async () => {
  serve(JSON.stringify({ ...doc, client_name: "x".repeat(65536) }));
  expect(await metadata(id)).toBeUndefined();
  expect(mocks.get).toHaveBeenCalledOnce();
});

test("rejects nonstandard port and root path", async () => {
  for (const url of [
    "https://client.example:444/metadata",
    "https://client.example/",
  ])
    expect(await metadata(url)).toBeUndefined();
  expect(mocks.get).not.toHaveBeenCalled();
});
test.each(["::ffff:127.0.0.1", "::ffff:10.0.0.1", "fc00::1"])(
  "rejects non-global %s",
  async (address) => {
    mocks.lookup.mockResolvedValue([{ address, family: 6 }]);
    expect(await metadata(id)).toBeUndefined();
    expect(mocks.get).not.toHaveBeenCalled();
  },
);

test("requires JSON and bounded client metadata", async () => {
  serve(JSON.stringify(doc), "text/html");
  expect(await metadata(id)).toBeUndefined();
  serve(JSON.stringify({ ...doc, client_name: "x".repeat(101) }));
  expect(await metadata(id)).toBeUndefined();
  serve(
    JSON.stringify({
      ...doc,
      redirect_uris: Array(6).fill(doc.redirect_uris[0]),
    }),
  );
  expect(await metadata(id)).toBeUndefined();
});

import express from "express";
import { oauth } from "../src/oauth.js";
import { fixture } from "./helpers.js";
const f = fixture();
function metadataProvider() {
  return oauth(express(), f.pool, {
    PUBLIC_URL: "https://sima.example",
    DATABASE_URL: "",
    GITHUB_CLIENT_ID: "",
    GITHUB_CLIENT_SECRET: "",
    SIMA_COOKIE_KEY: Buffer.from("Fixed public SIMA test fixture: 0123456789 ABCDE").toString("base64"),
    PORT: 8080,
  });
}
test("metadata fetches are deduplicated and failures cached", async () => {
  const provider = metadataProvider();
  serve(JSON.stringify(doc));
  const clients = await Promise.all(
    Array.from({ length: 5 }, () => provider.clientsStore.getClient(id)),
  );
  expect(clients.every((c) => c?.client_id === id)).toBe(true);
  expect(mocks.get).toHaveBeenCalledOnce();
  await provider.clientsStore.getClient(id);
  expect(mocks.get).toHaveBeenCalledOnce();
  const bad = "https://client.example/bad";
  await provider.clientsStore.getClient(bad);
  await provider.clientsStore.getClient(bad);
  expect(mocks.get).toHaveBeenCalledTimes(2);
});

test.each([
  ["positive", true, 300_000],
  ["negative", false, 60_000],
] as const)("metadata cache respects the %s TTL", async (kind, good, ttl) => {
  const provider = metadataProvider();
  const id = "https://client.example/ttl-" + kind;
  serve(JSON.stringify(good ? { ...doc, client_id: id } : {}));
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  try {
    expect((await provider.clientsStore.getClient(id))?.client_id).toBe(good ? id : undefined);
    expect(mocks.get).toHaveBeenCalledOnce();
    clock.mockReturnValue(now + ttl - 1_000);
    expect((await provider.clientsStore.getClient(id))?.client_id).toBe(good ? id : undefined);
    expect(mocks.get).toHaveBeenCalledOnce();
    clock.mockReturnValue(now + ttl + 1_000);
    expect((await provider.clientsStore.getClient(id))?.client_id).toBe(good ? id : undefined);
    expect(mocks.get).toHaveBeenCalledTimes(2);
  } finally { clock.mockRestore(); }
});

test.each([
  ["normal clock", 301_000],
  ["clock moves back during refresh", 299_000],
] as const)("expired metadata is not served after a failed refresh (%s)", async (_name, refreshTime) => {
  const provider = metadataProvider();
  const id = "https://client.example/expired-" + refreshTime;
  const clientDoc = { ...doc, client_id: id };
  serve(JSON.stringify(clientDoc));
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  try {
    expect(await provider.clientsStore.getClient(id)).toMatchObject(clientDoc);
    expect(mocks.get).toHaveBeenCalledOnce();
    clock.mockReturnValue(now + 301_000);
    serve("{}");
    mocks.lookup.mockImplementationOnce(async () => {
      clock.mockReturnValue(now + refreshTime);
      return [{ address: "8.8.8.8", family: 4 }];
    });
    expect(await provider.clientsStore.getClient(id)).toBeUndefined();
    expect(mocks.get).toHaveBeenCalledTimes(2);
  } finally { clock.mockRestore(); }
});

test("global metadata concurrency cap and client ID length", async () => {
  const provider = metadataProvider();
  let release!: (value: unknown) => void;
  const blocked = new Promise(resolve => { release = resolve; });
  mocks.lookup.mockReturnValue(blocked);
  const pending = Array.from({ length: 16 }, (_, i) =>
    provider.clientsStore.getClient("https://client.example/cap" + i));
  try {
    await vi.waitFor(() => expect(mocks.lookup).toHaveBeenCalledTimes(16));
    expect(await provider.clientsStore.getClient("https://client.example/overflow")).toBeUndefined();
    expect(await provider.clientsStore.getClient("https://client.example/" + "x".repeat(512))).toBeUndefined();
    expect(mocks.lookup).toHaveBeenCalledTimes(16);
  } finally {
    release([{ address: "127.0.0.1", family: 4 }]);
    await Promise.all(pending);
  }
});

test("CIMD defaults to none", async () => {
  serve(JSON.stringify({ ...doc, token_endpoint_auth_method: undefined }));
  expect(await metadata(id)).toMatchObject(doc);
});

test("CIMD accepts private_key_jwt with an inline key set or HTTPS key URL", async () => {
  for (const keySource of [{ jwks: { keys: [{ kty: "RSA" }] } }, { jwks_uri: "https://client.example/jwks" }]) {
    const privateDoc = { ...doc, token_endpoint_auth_method: "private_key_jwt", ...keySource };
    serve(JSON.stringify(privateDoc));
    expect(await metadata(id)).toMatchObject(privateDoc);
  }
});

test.each([
  { token_endpoint_auth_method: "client_secret_basic" },
  { token_endpoint_auth_method: "private_key_jwt" },
  { token_endpoint_auth_method: "private_key_jwt", jwks: { keys: [] } },
  { token_endpoint_auth_method: "private_key_jwt", jwks: { keys: ["not-a-jwk"] } },
  { token_endpoint_auth_method: "private_key_jwt", jwks: { keys: Array(11).fill({ kty: "RSA" }) } },
  { token_endpoint_auth_method: "private_key_jwt", jwks: { keys: [{}] }, jwks_uri: "https://client.example/jwks" },
  { token_endpoint_auth_method: "private_key_jwt", jwks_uri: "http://client.example/jwks" },
  { token_endpoint_auth_method: "private_key_jwt", jwks_uri: "https://client.example:444/jwks" },
  { token_endpoint_auth_method: "private_key_jwt", jwks_uri: "https://client.example:443/jwks" },
  { token_endpoint_auth_method: "private_key_jwt", jwks_uri: "https://@client.example/jwks" },
  { token_endpoint_auth_method: "private_key_jwt", jwks_uri: "https://client.example/jwks#" },
  { token_endpoint_auth_method: "private_key_jwt", jwks_uri: "https://user@client.example/jwks" },
  { token_endpoint_auth_method: "private_key_jwt", jwks_uri: "https://client.example/jwks#fragment" },
  { client_secret: "fixture-secret" },
])("rejects unsupported CIMD authentication metadata %#", async (overrides) => {
  serve(JSON.stringify({ ...doc, ...overrides }));
  expect(await metadata(id)).toBeUndefined();
});
