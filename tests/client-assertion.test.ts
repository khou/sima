import { beforeEach, expect, test, vi } from "vitest";
import { constants, generateKeyPairSync, randomUUID, sign, type KeyObject } from "node:crypto";
import { EventEmitter } from "node:events";
import { fixture, redirect } from "./helpers.js";
import { assertionType } from "../src/client-assertion.js";

const mocks = vi.hoisted(() => ({ lookup: vi.fn(), get: vi.fn() }));
vi.mock("node:dns/promises", () => ({ lookup: mocks.lookup }));
vi.mock("node:https", () => ({ default: { get: mocks.get } }));

const f = fixture();
const docs = new Map<string, unknown>();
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
  mocks.lookup.mockResolvedValue([{ address: "8.8.8.8", family: 4 }]);
  mocks.get.mockImplementation((url: URL, _options, callback) => {
    const req = Object.assign(new EventEmitter(), {
      destroy(err: Error) { req.emit("error", err); },
    });
    const res = Object.assign(new EventEmitter(), {
      statusCode: 200,
      headers: { "content-type": "application/json" },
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
