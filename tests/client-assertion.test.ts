import { beforeEach, describe, expect, test, vi } from "vitest";
import { constants, generateKeyPairSync, randomUUID, sign, type KeyObject } from "node:crypto";
import { EventEmitter } from "node:events";
import { fixture, redirect } from "./helpers.js";
import { assertionType, clientAssertions, matches } from "../src/client-assertion.js";
import { boundedFetchCache, validJwks } from "../src/cimd.js";
import { cleanup, hash } from "../src/db.js";

const mocks = vi.hoisted(() => ({ lookup: vi.fn(), get: vi.fn() }));
vi.mock("node:dns/promises", () => ({ lookup: mocks.lookup }));
vi.mock("node:https", () => ({ default: { get: mocks.get } }));

let f: ReturnType<typeof fixture>;
const docs = new Map<string, unknown>();
const replies = new Map<string, { status?: number; contentType?: string; hung?: boolean }>();
const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
const ec = generateKeyPairSync("ec", { namedCurve: "P-256" });
const ed = generateKeyPairSync("ed25519");
const other = generateKeyPairSync("ed25519");
const pairs = { RS256: rsa, PS256: rsa, ES256: ec, EdDSA: ed };
type Alg = keyof typeof pairs;
const jwk = (alg: Alg, kid = "current") => ({ ...pairs[alg].publicKey.export({ format: "jwk" }), kid, alg, use: "sig", key_ops: ["verify"] });

beforeEach(() => {
  vi.resetAllMocks();
  docs.clear();
  replies.clear();
  mocks.lookup.mockResolvedValue([{ address: "8.8.8.8", family: 4 }]);
  mocks.get.mockImplementation((url: URL, options, callback) => {
    const req = Object.assign(new EventEmitter(), {
      destroy(err: Error) { req.emit("error", err); },
    });
    const reply = replies.get(url.href);
    if (reply?.hung) {
      options.signal.addEventListener("abort", () => req.destroy(new Error("fixture timeout")), { once: true });
      return req;
    }
    const res = Object.assign(new EventEmitter(), {
      statusCode: reply?.status ?? 200,
      headers: { "content-type": reply?.contentType ?? "application/json" },
      destroy() {},
    });
    queueMicrotask(() => {
      callback(res);
      res.emit("data", Buffer.from(JSON.stringify(docs.get(url.href) ?? {})));
      res.emit("end");
    });
    return req;
  });
});

function client(alg: Alg = "EdDSA", overrides: Record<string, unknown> = {}) {
  const id = "https://client.example/" + randomUUID();
  docs.set(id, {
    client_id: id, redirect_uris: [redirect],
    token_endpoint_auth_method: "private_key_jwt",
    jwks: { keys: [jwk(alg)] },
    ...overrides,
  });
  return id;
}

function jwt(id: string, options: {
  alg?: Alg; key?: KeyObject; claims?: Record<string, unknown>;
  header?: Record<string, unknown>; endpoint?: string;
} = {}) {
  const alg = options.alg ?? "EdDSA";
  const key = options.key ?? pairs[alg].privateKey;
  const encode = (x: unknown) => Buffer.from(JSON.stringify(x)).toString("base64url");
  const input = encode({ alg, typ: "JWT", kid: "current", ...options.header }) + "." +
    encode({ iss: id, sub: id, aud: f.base + (options.endpoint ?? "/revoke"),
      exp: Math.floor(Date.now() / 1000) + 120, jti: randomUUID(), ...options.claims });
  const signingKey = alg === "PS256" ? { key, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 32 } :
    alg === "ES256" ? { key, dsaEncoding: "ieee-p1363" as const } : key;
  return input + "." + sign(alg === "EdDSA" ? null : "sha256", Buffer.from(input), signingKey).toString("base64url");
}
const auth = (assertion: string) => ({ client_assertion: assertion, client_assertion_type: assertionType });
function post(path: string, fields: Record<string, string>) {
  return f.req(path, {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields),
  });
}
const revoke = (assertion: string, extras: Record<string, string> = {}) =>
  post("/revoke", { token: "fixture-token", ...auth(assertion), ...extras });
async function rejected(response: Response) {
  expect(response.status).toBe(401);
  expect(await response.json()).toEqual({ error: "invalid_client", error_description: "Client authentication failed" });
}

function assertionFixture() {
  const instance = fixture();
  beforeEach(() => { f = instance; });
}

test.each(["none", "HS256", "RS512"])("key matching independently rejects algorithm %s", alg => {
  expect(matches({ kty: "RSA" }, alg as Parameters<typeof matches>[1])).toBe(false);
});

test.each(["none", "HS256", "RS512"])("algorithm policy rejects %s before client lookup", async alg => {
  const authenticate = clientAssertions({} as Parameters<typeof clientAssertions>[0]);
  const getClient = vi.fn();
  const header = Buffer.from(JSON.stringify({ alg })).toString("base64url");
  await expect(authenticate(auth(header + ".e30.AA"), getClient, "https://sima.example/revoke", "https://sima.example/"))
    .rejects.toThrow("assertion_algorithm");
  expect(getClient).not.toHaveBeenCalled();
});

test.each(["d", "p", "q", "dp", "dq", "qi", "oth", "k"])("rejects JWK member %s", member => {
  const key = { ...jwk("RS256"), [member]: "fixture" };
  expect(validJwks({ keys: [key] })).toBe(false);
  expect(matches(key, "RS256")).toBe(false);
});

test.each([["not-a-jwk"], [null], [[]], [{}], [{ kty: 1 }]])("rejects malformed JWK %#", key => {
  expect(validJwks({ keys: [jwk("EdDSA"), key] })).toBe(false);
});

test("bounded fetch cache applies both TTLs and the LRU limit", async () => {
  const { cache, fetch } = boundedFetchCache<{ ok: boolean }>(value => value.ok, { count: 0 });
  const good = (await fetch("good", async () => ({ ok: true })))!;
  const bad = (await fetch("bad", async () => ({ ok: false })))!;
  expect(good.expires - good.fetched).toBe(300_000);
  expect(bad.expires - bad.fetched).toBe(60_000);
  cache.delete("good");
  cache.set("good", good);
  for (let i = 0; i < 255; i++) await fetch(String(i), async () => ({ ok: true }));
  expect(cache.size).toBe(256);
  expect(cache.has("good")).toBe(true);
  expect(cache.has("bad")).toBe(false);
});

test("bounded fetch cache shares in-flight work and respects its concurrency limit", async () => {
  const active = { count: 0 };
  const first = boundedFetchCache<{ ok: boolean }>(value => value.ok, active);
  const second = boundedFetchCache<{ ok: boolean }>(value => value.ok, active);
  let release!: (value: { ok: boolean }) => void;
  const blocked = new Promise<{ ok: boolean }>(resolve => { release = resolve; });
  const load = () => blocked;
  const pending = Array.from({ length: 16 }, (_, i) => first.fetch(String(i), load));
  try {
    expect(first.fetch("0", load)).toBe(pending[0]);
    expect(second.fetch("other", load)).toBeUndefined();
  } finally {
    release({ ok: true });
    await Promise.all(pending);
  }
  expect((await second.fetch("other", load))?.ok).toBe(true);
  expect(first.cache.size).toBe(16);
  expect(second.cache.size).toBe(1);
});

test("bounded fetch cache retains a good entry only until its original expiry", async () => {
  const { fetch } = boundedFetchCache<{ ok: boolean }>(value => value.ok, { count: 0 });
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  try {
    const good = await fetch("client", async () => ({ ok: true }));
    const fail = () => fetch("client", async () => ({ ok: false }), old => old.ok);
    clock.mockReturnValue(now + 61_000);
    expect(await fail()).toEqual({ ...good, fetched: now + 61_000 });
    clock.mockReturnValue(now + 301_000);
    expect(await fail()).toEqual({ ok: false, fetched: now + 301_000, expires: now + 361_000 });
  } finally { clock.mockRestore(); }
});

describe("existing client assertion coverage", () => {
assertionFixture();

test.each(["ES256", "RS256", "EdDSA", "PS256"] as const)("valid %s assertion authenticates", async alg => {
  expect((await revoke(jwt(client(alg), { alg }))).status).toBe(200);
});

test("bad signature", async () => rejected(await revoke(jwt(client(), { key: other.privateKey }))));
test("wrong audience", async () => rejected(await revoke(jwt(client(), { claims: { aud: f.base + "/token" } }))));
test("issuer audience accepted in an array", async () => {
  expect((await revoke(jwt(client(), { claims: { aud: ["https://other.example/", f.base + "/"] } }))).status).toBe(200);
});
test("expired", async () => rejected(await revoke(jwt(client(), { claims: { exp: Date.now() / 1000 - 60 } }))));
test("exp too far away", async () => rejected(await revoke(jwt(client(), { claims: { exp: Date.now() / 1000 + 700 } }))));
test("wrong iss", async () => rejected(await revoke(jwt(client(), { claims: { iss: "wrong" } }))));
test("wrong sub", async () => {
  const id = client();
  await rejected(await revoke(jwt(id, { claims: { sub: "wrong" } }), { client_id: id }));
});
test("replayed jti", async () => {
  const id = client();
  const assertion = jwt(id);
  expect((await revoke(assertion)).status).toBe(200);
  await rejected(await revoke(assertion));
  expect((await f.pool.query("SELECT 1 FROM client_assertions WHERE client_id=$1", [id])).rowCount).toBe(1);
});
test("missing jti", async () => rejected(await revoke(jwt(client(), { claims: { jti: undefined } }))));
test("missing assertion on token and revocation endpoints", async () => {
  const id = client();
  await rejected(await post("/token", { client_id: id, grant_type: "refresh_token", refresh_token: "fixture-token" }));
  await rejected(await post("/revoke", { client_id: id, token: "fixture-token" }));
});
test.each(["none", "HS256"])("rejects %s algorithm", async alg => rejected(await revoke(jwt(client(), { header: { alg } }))));
test("assertion from public CIMD client rejected", async () => rejected(await revoke(jwt(client("EdDSA", { token_endpoint_auth_method: "none" })))));
test("assertion from DCR client rejected", async () => rejected(await revoke(jwt(await f.register()))));
test("assertion plus secret rejected", async () => rejected(await revoke(jwt(client()), { client_secret: "fixture-secret" })));
test("kid selects correct key", async () => {
  const id = client("EdDSA", { jwks: { keys: [{ ...other.publicKey.export({ format: "jwk" }), kid: "other" }, jwk("EdDSA")] } });
  expect((await revoke(jwt(id))).status).toBe(200);
  await rejected(await revoke(jwt(id, { header: { kid: undefined } })));
  await rejected(await revoke(jwt(id, { header: { kid: "unknown" } })));
});
test("single matching key without kid", async () => {
  const id = client("EdDSA", { jwks: { keys: [jwk("ES256"), jwk("EdDSA")] } });
  expect((await revoke(jwt(id, { header: { kid: undefined } }))).status).toBe(200);
});
test("jwks_uri uses guarded fetch, caches keys and throttles kid misses", async () => {
  const uri = "https://keys.example/jwks";
  const id = client("EdDSA", { jwks: undefined, jwks_uri: uri });
  docs.set(uri, { keys: [jwk("EdDSA")] });
  expect((await revoke(jwt(id))).status).toBe(200);
  expect((await revoke(jwt(id))).status).toBe(200);
  await rejected(await revoke(jwt(id, { header: { kid: "unknown" } })));
  expect(mocks.get.mock.calls.filter(([url]) => url.href === uri)).toHaveLength(1);
  expect(mocks.lookup).toHaveBeenCalledWith("keys.example", { all: true });
});
test("jwks_uri resolving to private IP rejected", async () => {
  const uri = "https://keys.example/jwks";
  const id = client("EdDSA", { jwks: undefined, jwks_uri: uri });
  mocks.lookup.mockImplementation(async (host: string) => [{ address: host === "keys.example" ? "10.0.0.1" : "8.8.8.8", family: 4 }]);
  await rejected(await revoke(jwt(id)));
  expect(mocks.get.mock.calls.filter(([url]) => url.href === uri)).toHaveLength(0);
});
test("private_key_jwt CIMD authorization code exchange and refresh", async () => {
  const id = client();
  const h = await f.human(250);
  const code = await f.code(id, h);
  const response = await f.exchange(id, code, { ...auth(jwt(id, { endpoint: "/token" })), client_id: null });
  expect(response.status).toBe(200);
  const tokens = await response.json();
  expect(typeof tokens.access_token).toBe("string");
  expect(typeof tokens.refresh_token).toBe("string");
  const refreshed = await post("/token", { grant_type: "refresh_token", refresh_token: tokens.refresh_token,
    ...auth(jwt(id, { claims: { aud: f.base + "/" } })) });
  expect(refreshed.status).toBe(200);
});
test("public CIMD authorization code exchange and refresh unchanged", async () => {
  const id = client("EdDSA", { token_endpoint_auth_method: "none", jwks: undefined });
  const h = await f.human(251);
  const response = await f.exchange(id, await f.code(id, h));
  expect(response.status).toBe(200);
  const tokens = await response.json();
  expect((await f.refresh(id, tokens.refresh_token)).status).toBe(200);
});

test.each(["nbf", "iat"])("rejects future %s", async field =>
  rejected(await revoke(jwt(client(), { claims: { [field]: Date.now() / 1000 + 60 } }))));
test("rejects critical headers", async () =>
  rejected(await revoke(jwt(client(), { header: { crit: ["extension"] } }))));
test("rejects non-JWT typ", async () =>
  rejected(await revoke(jwt(client(), { header: { typ: "other" } }))));
test("case-insensitive JWT typ accepted", async () => {
  expect((await revoke(jwt(client(), { header: { typ: "jwt" } }))).status).toBe(200);
});
test("rejects missing or wrong assertion type", async () => {
  const id = client();
  await rejected(await post("/revoke", { token: "fixture-token", client_assertion: jwt(id) }));
  await rejected(await revoke(jwt(id), { client_assertion_type: "wrong" }));
});
test("assertion errors log only the internal reason", async () => {
  const raw = jwt(client(), { claims: { aud: "https://other.example/" } });
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    await rejected(await revoke(raw));
    const lines = log.mock.calls.map(([line]) => String(line));
    expect(lines.some(line => line.includes(raw))).toBe(false);
    expect(lines.map(line => JSON.parse(line))).toContainEqual(expect.objectContaining({
      event: "token_error", route: "/revoke", status: 401, error: "invalid_client", reason: "assertion_aud",
    }));
  } finally { log.mockRestore(); }
});
test("JWKS rotation refetches after the kid miss interval", async () => {
  const uri = "https://rotation.example/jwks";
  const id = client("EdDSA", { jwks: undefined, jwks_uri: uri });
  docs.set(uri, { keys: [jwk("EdDSA")] });
  expect((await revoke(jwt(id))).status).toBe(200);
  docs.set(uri, { keys: [{ ...other.publicKey.export({ format: "jwk" }), kid: "next" }] });
  const rotated = () => jwt(id, { key: other.privateKey, header: { kid: "next" } });
  await rejected(await revoke(rotated()));
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now + 61_000);
  try {
    expect((await revoke(rotated())).status).toBe(200);
    expect(mocks.get.mock.calls.filter(([url]) => url.href === uri)).toHaveLength(2);
  } finally { clock.mockRestore(); }
});
});

describe("review findings", () => {
  assertionFixture();

  test("cleanup removes only expired client assertions", async () => {
    const id = client(), expired = hash("expired"), live = hash("live");
    await f.pool.query("INSERT INTO client_assertions(client_id,jti_hash,expires_at) VALUES($1,$2,now()-interval '1 minute'),($1,$3,now()+interval '1 minute')",
      [id, expired, live]);
    await cleanup(f.pool);
    expect((await f.pool.query("SELECT jti_hash FROM client_assertions WHERE client_id=$1", [id])).rows).toEqual([{ jti_hash: live }]);
  });

  test("a successful assertion does not delete expired rows", async () => {
    const id = client(), expired = hash("expired-kept");
    await f.pool.query("INSERT INTO client_assertions(client_id,jti_hash,expires_at) VALUES($1,$2,now()-interval '1 minute')", [id, expired]);
    expect((await revoke(jwt(id))).status).toBe(200);
    expect((await f.pool.query("SELECT 1 FROM client_assertions WHERE client_id=$1 AND jti_hash=$2", [id, expired])).rowCount).toBe(1);
  });

  test.each(["none", "HS256", "RS512"])("rejects unsupported %s header for an RSA client", async alg => {
    const id = client("RS256");
    const [, payload] = jwt(id, { alg: "RS256" }).split(".");
    const header = Buffer.from(JSON.stringify({ alg, typ: "JWT", kid: "current" })).toString("base64url");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await rejected(await revoke(header + "." + payload + ".AA"));
      expect(log.mock.calls.map(([line]) => JSON.parse(String(line)))).toContainEqual(expect.objectContaining({
        event: "token_error", route: "/revoke", status: 401, reason: "assertion_algorithm",
      }));
      if (alg === "none") await rejected(await revoke(header + "." + payload + "."));
    } finally { log.mockRestore(); }
  });

  test("inline JWKS with a private member is rejected", async () => {
    const id = client("EdDSA", { jwks: { keys: [{ ...jwk("EdDSA"), d: "fixture" }] } });
    await rejected(await revoke(jwt(id)));
  });

  test("inline JWKS with a malformed key is rejected", async () => {
    const id = client("EdDSA", { jwks: { keys: ["not-a-jwk"] } });
    await rejected(await revoke(jwt(id)));
  });

  test("fetched JWKS with a private member is rejected", async () => {
    const uri = "https://keys.example/jwks";
    const id = client("EdDSA", { jwks: undefined, jwks_uri: uri });
    docs.set(uri, { keys: [{ ...jwk("EdDSA"), d: "fixture" }] });
    await rejected(await revoke(jwt(id)));
  });

  test.each([
    ["failed", { status: 500 }, { keys: [jwk("EdDSA")] }],
    ["malformed", { status: 200 }, { keys: ["not-a-jwk"] }],
  ] as const)("%s JWKS refetch retains good keys until their original expiry", async (_name, reply, body) => {
    const uri = "https://keys.example/jwks";
    const id = client("EdDSA", { jwks: undefined, jwks_uri: uri });
    docs.set(uri, { keys: [jwk("EdDSA")] });
    expect((await revoke(jwt(id))).status).toBe(200);
    docs.set(uri, body);
    replies.set(uri, reply);
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now + 61_000);
    try {
      await rejected(await revoke(jwt(id, { header: { kid: "unknown" } })));
      expect((await revoke(jwt(id))).status).toBe(200);
      expect(mocks.get.mock.calls.filter(([url]) => url.href === uri)).toHaveLength(2);
      clock.mockReturnValue(now + 301_000);
      await rejected(await revoke(jwt(id)));
      expect(mocks.get.mock.calls.filter(([url]) => url.href === uri)).toHaveLength(3);
    } finally { clock.mockRestore(); }
  });

  test.each(["client-authentication+jwt", "CLIENT-AUTHENTICATION+JWT"])("accepts typ %s", async typ => {
    expect((await revoke(jwt(client(), { header: { typ } }))).status).toBe(200);
  });

  test("concurrent use of the same assertion succeeds exactly once", async () => {
    const assertion = jwt(client());
    const responses = await Promise.all(Array.from({ length: 8 }, () => revoke(assertion)));
    expect(responses.map(response => response.status).sort()).toEqual([200, 401, 401, 401, 401, 401, 401, 401]);
  });

  test("bad signature does not record a replay row", async () => {
    const id = client();
    await rejected(await revoke(jwt(id, { key: other.privateKey })));
    expect((await f.pool.query("SELECT 1 FROM client_assertions WHERE client_id=$1", [id])).rowCount).toBe(0);
  });

  test("authorization codes are bound to their authenticated client", async () => {
    const a = client(), b = client("RS256");
    const code = await f.code(a, await f.human(252));
    const response = await f.exchange(b, code, auth(jwt(b, { alg: "RS256", endpoint: "/token" })));
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "invalid_grant" });
  });

  test("refresh tokens are bound to their authenticated client", async () => {
    const a = client(), b = client("RS256");
    const response = await f.exchange(a, await f.code(a, await f.human(253)), auth(jwt(a, { endpoint: "/token" })));
    expect(response.status).toBe(200);
    const { refresh_token } = await response.json();
    const refresh = (assertion: string) => post("/token", { grant_type: "refresh_token", refresh_token, ...auth(assertion) });
    expect((await refresh(jwt(b, { alg: "RS256", endpoint: "/token" }))).status).toBe(400);
    expect((await refresh(jwt(a, { endpoint: "/token" }))).status).toBe(200);
  });

  test.each([
    ["redirect", { status: 302 }, ""],
    ["oversized", {}, "x".repeat(65536)],
    ["wrong content type", { contentType: "text/html" }, ""],
    ["timeout", { hung: true }, ""],
  ] as const)("rejects %s JWKS response", async (_name, reply, padding) => {
    const uri = "https://keys.example/jwks";
    const id = client("EdDSA", { jwks: undefined, jwks_uri: uri });
    docs.set(uri, { keys: [jwk("EdDSA")], padding });
    replies.set(uri, reply);
    await rejected(await revoke(jwt(id)));
    expect(mocks.get.mock.calls.filter(([url]) => url.href === uri)).toHaveLength(1);
  }, 10_000);

  test.each(["/revoke/", "/REVOKE"])("rejects noncanonical audience %s", async endpoint =>
    rejected(await revoke(jwt(client(), { endpoint }))));

  test("replay protection applies across assertion endpoints", async () => {
    const assertion = jwt(client(), { claims: { aud: f.base + "/" } });
    expect((await revoke(assertion)).status).toBe(200);
    await rejected(await post("/token", { grant_type: "refresh_token", refresh_token: "fixture-token", ...auth(assertion) }));
  });

  test("private_key_jwt requires an assertion regardless of request encoding", async () => {
    const id = client();
    const json = await f.req("/revoke", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_id: id, token: "fixture-token" }),
    });
    await rejected(json);
    const basic = await f.req("/revoke", {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", authorization: "Basic " + Buffer.from(id + ":").toString("base64") },
      body: new URLSearchParams({ token: "fixture-token" }),
    });
    expect(basic.status).toBe(400);
    const query = await post("/revoke?" + new URLSearchParams({ client_id: id }), { token: "fixture-token" });
    expect(query.status).toBe(400);
  });
});
