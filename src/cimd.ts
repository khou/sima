import { lookup } from "node:dns/promises";
import https from "node:https";
import ipaddr from "ipaddr.js";
import { redirectUriMatches } from "@modelcontextprotocol/sdk/server/auth/handlers/authorize.js";
import { OAuthClientInformationFullSchema } from "@modelcontextprotocol/sdk/shared/auth.js";
export function validRedirect(uri: string) {
  try {
    if (uri.length > 2000 || /[\0\r\n]/.test(uri) || uri !== uri.trim())
      return false;
    const u = new URL(uri);
    return (
      !u.hash &&
      !u.username &&
      !u.password &&
      (u.protocol === "https:" ||
        (u.protocol === "http:" &&
          ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname)))
    );
  } catch {
    return false;
  }
}
// RFC 8252 section 7.3: a registered loopback URI without a port accepts any port.
// A registered port, or a non-loopback URI, still needs an exact match.
// An explicit ":80" is normalized away by URL, so check the raw registered string.
function portlessHttp(r: string) {
  const authority = /^http:\/\/([^/?#]*)/i.exec(r)?.[1];
  if (authority === undefined) return false;
  const host = authority.slice(authority.lastIndexOf("@") + 1);
  return !(host.startsWith("[") ? host.slice(host.indexOf("]") + 1) : host).includes(":");
}
export function redirectRegistered(uri: string, registered: readonly string[]) {
  return registered.some(r => r === uri || (portlessHttp(r) && validRedirect(uri) && redirectUriMatches(uri, r)));
}
function guardedUrl(id: string, jwks = false) {
  const url = new URL(id);
  if (
    url.protocol !== "https:" || url.port ||
    url.username || url.password || url.hash
  ) throw new Error("Invalid HTTPS URL");
  // URL normalizes an explicit default port and empty credentials/fragments.
  // Do not allow those in a key URL, even when the parsed fields are empty.
  if (jwks && (!/^https:\/\/(?:\[[^\]]+\]|[^/?#:@\\]+)(?:[/?]|$)/i.test(id) || id.includes("#") ||
    /[\0\r\n\t\\]/.test(id) || id !== id.trim())) throw new Error("Invalid key URL");
  return url;
}

export const privateJwkMembers = ["d", "p", "q", "dp", "dq", "qi", "oth", "k"] as const;
export function validJwks(value: unknown): value is { keys: unknown[] } {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const keys = (value as { keys?: unknown }).keys;
  return Array.isArray(keys) && keys.length > 0 && keys.length <= 10 &&
    keys.every(key => key && typeof key === "object" && !Array.isArray(key) && typeof key.kty === "string" &&
      !privateJwkMembers.some(member => Object.hasOwn(key, member)));
}

export function boundedFetchCache<T extends object>(valid: (value: T) => boolean, active: { count: number }) {
  type Entry = T & { expires: number; fetched: number };
  const cache = new Map<string, Entry>();
  const inflight = new Map<string, Promise<Entry>>();
  return {
    cache,
    fetch(id: string, load: () => Promise<T>, keep?: (old: T, value: T) => boolean) {
      if (inflight.has(id)) return inflight.get(id);
      if (active.count >= 16) return;
      active.count++;
      const old = cache.get(id);
      if (!keep) cache.delete(id);
      const pending = Promise.resolve().then(load).then(value => {
        const fetched = Date.now(), ok = valid(value);
        const entry = old && old.expires > fetched && !ok && keep?.(old, value)
          ? { ...old, fetched }
          : { ...value, fetched, expires: fetched + (ok ? 300_000 : 60_000) };
        cache.delete(id); cache.set(id, entry);
        while (cache.size > 256) cache.delete(cache.keys().next().value!);
        return entry;
      }).finally(() => { active.count--; inflight.delete(id); });
      inflight.set(id, pending); return pending;
    },
  };
}

export async function guardedJson(id: string, jwks = false): Promise<unknown> {
  try {
    const url = guardedUrl(id, jwks);
    if (!jwks && url.pathname === "/") return;
    const signal = AbortSignal.timeout(5000);
    const addresses = await Promise.race([
      lookup(url.hostname.replace(/^\[|\]$/g, ""), { all: true }),
      new Promise<never>((_, reject) =>
        signal.addEventListener(
          "abort",
          () => reject(new Error("metadata timeout")),
          { once: true },
        ),
      ),
    ]);
    if (
      !addresses.length ||
      addresses.some((a) => ipaddr.process(a.address).range() !== "unicast")
    )
      return;
    const contentType = jwks
      ? /^application\/(?:json|jwk-set\+json)(?:\s*;|$)/i
      : /^application\/json(?:\s*;|$)/i;
    const data = await new Promise<string>((resolve, reject) => {
      const req = https.get(
        url,
        {
          signal,
          lookup: (_host, opts, cb) => {
            const a = addresses[0];
            if (opts.all) cb(null, [a]);
            else cb(null, a.address, a.family);
          },
        },
        (res) => {
          if (
            res.statusCode !== 200 ||
            !contentType.test(
              String(res.headers["content-type"]),
            )
          ) {
            res.destroy();
            reject(new Error("metadata status"));
            return;
          }
          let size = 0;
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => {
            size += chunk.length;
            if (size > 65536) {
              req.destroy(new Error("metadata size"));
              return;
            }
            chunks.push(chunk);
          });
          res.on("end", () => resolve(Buffer.concat(chunks).toString()));
          res.on("error", reject);
        },
      );
      req.on("error", reject);
    });
    return JSON.parse(data);
  } catch {
    return undefined;
  }
}

export async function metadata(id: string) {
  try {
    const parsed = OAuthClientInformationFullSchema.parse(await guardedJson(id));
    const method = parsed.token_endpoint_auth_method ?? "none";
    if (
      parsed.client_id !== id ||
      !parsed.redirect_uris.length ||
      parsed.redirect_uris.length > 5 ||
      (parsed.client_name !== undefined &&
        (!parsed.client_name.trim() ||
          parsed.client_name.length > 100 ||
          parsed.client_name.includes("\0"))) ||
      !parsed.redirect_uris.every(validRedirect) ||
      !["none", "private_key_jwt"].includes(method) ||
      parsed.client_secret !== undefined
    )
      return;
    if (method === "private_key_jwt") {
      if ((parsed.jwks === undefined) === (parsed.jwks_uri === undefined)) return;
      if (parsed.jwks !== undefined && !validJwks(parsed.jwks)) return;
      if (parsed.jwks_uri !== undefined) guardedUrl(parsed.jwks_uri, true);
    }
    return {
      ...parsed,
      client_name: parsed.client_name?.trim(),
      token_endpoint_auth_method: method,
    };
  } catch {
    return undefined;
  }
}
