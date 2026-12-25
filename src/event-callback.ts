import { createHmac, timingSafeEqual } from "node:crypto";
import { lookup } from "node:dns/promises";
import https from "node:https";
import { isIP } from "node:net";
import ipaddr from "ipaddr.js";
import { boundedFetchCache } from "./cimd.js";
import { hash, token } from "./db.js";
import { EventError } from "./event-log.js";

function publicAddress(address: string) {
  const ip = ipaddr.parse(address);
  return ip.range() === "unicast" && (ip.kind() === "ipv4" || ip.match(ipaddr.IPv6.parse("2000::"), 3));
}

function callbackUrl(value: string) {
  const url = URL.parse(value);
  // URL normalizes empty credentials and fragments away.
  if (!url || value.length > 2000 || !/^https:\/\/[^/?@]+(?:[/?]|$)/i.test(value) ||
      /[\s\0#\\]/.test(value) || url.username || url.password)
    throw new EventError(-32602, "InvalidParams");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host) && !publicAddress(host)) throw new EventError(-32602, "InvalidParams");
  return { url, host };
}

export function validateCallback(url: string, secret?: string) {
  callbackUrl(url);
  if (secret === undefined) return;
  const key = Buffer.from(secret.slice(6), "base64");
  if (key.length < 24 || key.length > 64 || "whsec_" + key.toString("base64") !== secret)
    throw new EventError(-32602, "InvalidParams");
}

function failed(reason: string) {
  return new EventError(-32027, "CallbackEndpointError", { reason });
}

export async function postCallback(value: string, signingKeys: string[] | (() => Promise<string[] | undefined>),
  subscriptionId: string, messageId: string, body: object, challenge?: string) {
  const { url, host } = callbackUrl(value);
  const raw = JSON.stringify(body);
  if (Buffer.byteLength(raw) > 256 * 1024) return 413;
  const signal = AbortSignal.timeout(5000);
  const deadline = new Promise<never>((_, reject) =>
    signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  try {
    const addresses = await Promise.race([deadline, lookup(host, { all: true })]);
    if (!addresses.length) throw failed("connection_refused");
    if (addresses.some(a => !publicAddress(a.address))) throw new EventError(-32602, "InvalidParams");
    // DNS can take seconds. Check the lease and read current keys just before signing.
    const secrets = typeof signingKeys === "function" ? await Promise.race([deadline, signingKeys()]) : signingKeys;
    if (!secrets) return 0;
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = secrets.map(secret => "v1," + createHmac("sha256", Buffer.from(secret.slice(6), "base64"))
      .update(messageId + "." + timestamp + "." + raw).digest("base64")).join(" ");
    const response = new Promise<number>((resolve, reject) => {
      // Keep the original host for TLS. Never reuse sockets, repeat DNS or follow redirects.
      const req = https.request(url, {
        method: "POST", signal, agent: false, rejectUnauthorized: true,
        lookup: (_host, options, cb) => {
          const a = addresses[0];
          if (options.all) cb(null, [a]);
          else cb(null, a.address, a.family);
        },
        headers: {
          "Content-Type": "application/json",
          "webhook-id": messageId, "webhook-timestamp": timestamp,
          "webhook-signature": signature, "X-MCP-Subscription-Id": subscriptionId,
        },
      }, res => {
        const status = res.statusCode!;
        if (!challenge || status < 200 || status >= 300) {
          res.destroy();
          resolve(status);
          return;
        }
        let size = 0;
        const chunks: Buffer[] = [];
        res.on("error", reject);
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size <= 4096) chunks.push(chunk);
          else {
            reject(failed("challenge_failed"));
            res.destroy();
          }
        });
        res.on("end", () => {
          try {
            const echo = JSON.parse(Buffer.concat(chunks).toString()).challenge;
            if (typeof echo === "string" && Buffer.byteLength(echo) === challenge.length &&
                timingSafeEqual(Buffer.from(echo), Buffer.from(challenge))) return resolve(status);
          } catch {}
          reject(failed("challenge_failed"));
        });
      });
      req.on("error", reject);
      req.once("upgrade", (_res, socket) => {
        socket.destroy();
        reject(failed("connection_refused"));
      });
      // Node can close without a response or an error. A settled promise ignores close.
      req.once("close", () => reject(failed("connection_refused")));
      req.end(raw);
    });
    return await Promise.race([deadline, response]);
  } catch (err) {
    if (err instanceof EventError) throw err;
    const code = (err as NodeJS.ErrnoException).code ?? "";
    if (signal.aborted || code === "ETIMEDOUT") throw failed("timeout");
    throw failed(/CERT|TLS|SSL|SELF_SIGNED|ISSUER/.test(code) ? "tls_error" : "connection_refused");
  }
}

const verified = boundedFetchCache(() => true, { count: 0 });
const attempts = new Map<string, { count: number; reset: number }>();

export async function verifyCallback(principal: string, url: string, secret: string, subscriptionId: string) {
  validateCallback(url, secret);
  const id = hash(JSON.stringify([principal, url]));
  const entry = verified.cache.get(id);
  if (entry && entry.expires > Date.now()) return;
  const pending = verified.fetch(id, async () => {
    const host = new URL(url).hostname;
    const now = Date.now();
    let window = attempts.get(host);
    if (!window || window.reset <= now) {
      window = { count: 0, reset: now + 60_000 };
      attempts.set(host, window);
      if (attempts.size > 256) attempts.delete(attempts.keys().next().value!);
    }
    if (++window.count > 60)
      throw new EventError(-32025, "ResourceExhausted", { limit: "verification", retryAfterMs: window.reset - now });
    const challenge = token();
    const status = await postCallback(url, [secret], subscriptionId, "msg_verification_" + token(),
      { type: "verification", challenge }, challenge);
    if (status < 200 || status >= 300)
      throw failed(status >= 500 ? "http_5xx" : status >= 400 ? "http_4xx" : "challenge_failed");
    return {};
  });
  if (!pending) throw new EventError(-32025, "ResourceExhausted", { limit: "verification" });
  await pending;
}
