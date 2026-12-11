import { constants, createPublicKey, verify, type JsonWebKey } from "node:crypto";
import type pg from "pg";
import type { OAuthClientInformationFull } from "@modelcontextprotocol/sdk/shared/auth.js";
import { guardedJson, validJwks } from "./cimd.js";
import { hash, tx } from "./db.js";

export const assertionType = "urn:ietf:params:oauth:client-assertion-type:jwt-bearer";
export const signingAlgorithms = ["RS256", "PS256", "ES256", "EdDSA"] as const;
type Algorithm = typeof signingAlgorithms[number];
const skew = 30;
const ttl = 300_000;
let activeJwks = 0;

export class AssertionError extends Error {}
function requireAssertion(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new AssertionError(reason);
}

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function decode(part: string) {
  try {
    const value: unknown = JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
    if (object(value)) return value;
  } catch {}
  throw new AssertionError("assertion_json");
}

function matches(key: unknown, alg: Algorithm): key is JsonWebKey & Record<string, unknown> {
  if (!object(key)) return false;
  return (key.alg === undefined || key.alg === alg) &&
    (key.use === undefined || key.use === "sig") &&
    (key.key_ops === undefined || (Array.isArray(key.key_ops) && key.key_ops.includes("verify"))) &&
    (alg === "ES256" ? key.kty === "EC" && key.crv === "P-256" :
      alg === "EdDSA" ? key.kty === "OKP" && key.crv === "Ed25519" :
      key.kty === "RSA");
}

export function clientAssertions(pool: pg.Pool) {
  type Entry = { uri: string; keys?: unknown[]; expires: number; fetched: number };
  const cache = new Map<string, Entry>();
  const inflight = new Map<string, Promise<Entry>>();
  async function fetchKeys(id: string, uri: string): Promise<Entry> {
    const running = inflight.get(id);
    if (running) {
      const entry = await running;
      requireAssertion(entry.uri === uri, "assertion_jwks_changed");
      return entry;
    }
    requireAssertion(activeJwks < 16, "assertion_jwks_busy");
    activeJwks++;
    const pending = (async () => {
      const value = await guardedJson(uri, true);
      const fetched = Date.now();
      const entry: Entry = {
        uri, fetched, expires: fetched + (validJwks(value) ? ttl : 60_000),
        keys: validJwks(value) ? value.keys : undefined,
      };
      cache.delete(id);
      cache.set(id, entry);
      while (cache.size > 256) cache.delete(cache.keys().next().value!);
      return entry;
    })();
    inflight.set(id, pending);
    try {
      return await pending;
    } finally {
      activeJwks--;
      inflight.delete(id);
    }
  }

  async function selectKey(client: OAuthClientInformationFull, alg: Algorithm, kid: unknown) {
    const select = (keys: unknown[]) => keys.filter(key =>
      matches(key, alg) && (kid === undefined || key.kid === kid));
    if (validJwks(client.jwks)) {
      const candidates = select(client.jwks.keys);
      requireAssertion(candidates.length === 1, "assertion_key_selection");
      return candidates[0];
    }
    const uri = client.jwks_uri;
    requireAssertion(uri, "assertion_jwks_missing");
    const id = client.client_id;
    let entry = cache.get(id);
    if (!entry || entry.uri !== uri || entry.expires <= Date.now()) {
      entry = await fetchKeys(id, uri);
    } else {
      cache.delete(id);
      cache.set(id, entry);
    }
    requireAssertion(entry.keys, "assertion_jwks_fetch");
    let candidates = select(entry.keys);
    if (kid !== undefined && candidates.length === 0 && Date.now() - entry.fetched >= 60_000) {
      entry = await fetchKeys(id, uri);
      requireAssertion(entry.keys, "assertion_jwks_fetch");
      candidates = select(entry.keys);
    }
    requireAssertion(candidates.length === 1, "assertion_key_selection");
    return candidates[0];
  }

  return async function authenticate(
    body: Record<string, unknown>,
    getClient: (id: string) => Promise<OAuthClientInformationFull | undefined>,
    endpoint: string,
    issuer: string,
  ) {
    const raw = body.client_assertion;
    if (raw === undefined && body.client_assertion_type === undefined) {
      const client = typeof body.client_id === "string" ? await getClient(body.client_id) : undefined;
      requireAssertion(client?.token_endpoint_auth_method !== "private_key_jwt", "assertion_required");
      return client;
    }
    requireAssertion(body.client_secret === undefined, "assertion_with_secret");
    requireAssertion(body.client_assertion_type === assertionType, "assertion_type");
    requireAssertion(typeof raw === "string" && raw.length <= 4096, "assertion_length");
    const parts = raw.split(".");
    requireAssertion(parts.length === 3 && parts.every(p => /^[A-Za-z0-9_-]+$/.test(p) && Buffer.from(p, "base64url").toString("base64url") === p), "assertion_shape");
    const [h, p, s] = parts;
    const header = decode(h);
    const claims = decode(p);
    const alg = header.alg as Algorithm;
    requireAssertion(signingAlgorithms.includes(alg), "assertion_algorithm");
    requireAssertion(header.crit === undefined, "assertion_crit");
    requireAssertion(header.typ === undefined || (typeof header.typ === "string" && header.typ.toLowerCase() === "jwt"), "assertion_typ");
    requireAssertion(header.kid === undefined || typeof header.kid === "string", "assertion_kid");
    requireAssertion(typeof claims.sub === "string" && claims.sub.length > 0 && claims.sub.length <= 512 && !claims.sub.includes("\0"), "assertion_sub");
    requireAssertion(body.client_id === undefined || body.client_id === claims.sub, "assertion_sub");
    requireAssertion(claims.iss === claims.sub, "assertion_iss");
    const client = await getClient(claims.sub);
    requireAssertion(client, "assertion_client_unknown");
    requireAssertion(client.token_endpoint_auth_method === "private_key_jwt", "assertion_method");
    requireAssertion(client.client_id === claims.sub, "assertion_sub");
    const aud = typeof claims.aud === "string" ? [claims.aud] : claims.aud;
    requireAssertion(Array.isArray(aud) && aud.every(a => typeof a === "string") &&
      (aud.includes(endpoint) || aud.includes(issuer)), "assertion_aud");
    const now = Date.now() / 1000;
    const exp = claims.exp;
    requireAssertion(typeof exp === "number" && Number.isFinite(exp), "assertion_exp");
    requireAssertion(exp > now - skew, "assertion_expired");
    requireAssertion(exp <= now + 600, "assertion_lifetime");
    for (const field of ["nbf", "iat"] as const) {
      const value = claims[field];
      requireAssertion(value === undefined || (typeof value === "number" && Number.isFinite(value) && value <= now + skew), "assertion_" + field);
    }
    requireAssertion(typeof claims.jti === "string" && claims.jti.length > 0 && claims.jti.length <= 256, "assertion_jti");
    const jwk = await selectKey(client, alg, header.kid);
    let valid = false;
    try {
      const key = createPublicKey({ key: jwk as JsonWebKey, format: "jwk" });
      const options = alg === "PS256" ? { key, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 32 } :
        alg === "RS256" ? { key, padding: constants.RSA_PKCS1_PADDING } :
        alg === "ES256" ? { key, dsaEncoding: "ieee-p1363" as const } : key;
      valid = verify(alg === "EdDSA" ? null : "sha256", Buffer.from(h + "." + p), options, Buffer.from(s, "base64url"));
    } catch {
      throw new AssertionError("assertion_key_invalid");
    }
    requireAssertion(valid, "assertion_signature");
    requireAssertion(exp > Date.now() / 1000 - skew, "assertion_expired");
    const jtiHash = hash(claims.jti);
    const inserted = await tx(pool, async db => {
      await db.query("DELETE FROM client_assertions WHERE ctid IN (SELECT ctid FROM client_assertions WHERE expires_at<now() LIMIT 100 FOR UPDATE SKIP LOCKED)");
      return db.query("INSERT INTO client_assertions(client_id,jti_hash,expires_at) VALUES($1,$2,$3) ON CONFLICT DO NOTHING",
        [client.client_id, jtiHash, new Date((exp + skew) * 1000)]);
    });
    requireAssertion(inserted.rowCount === 1, "assertion_replay");
    body.client_id = client.client_id;
    delete body.client_assertion;
    delete body.client_assertion_type;
    return client;
  };
}
