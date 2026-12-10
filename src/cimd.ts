import { lookup } from "node:dns/promises";
import https from "node:https";
import ipaddr from "ipaddr.js";
import { OAuthClientInformationFullSchema } from "@modelcontextprotocol/sdk/shared/auth.js";
export function validRedirect(uri: string) {
  try {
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
export async function metadata(id: string) {
  try {
    const url = new URL(id);
    if (url.protocol !== "https:" || url.username || url.password || url.hash)
      return;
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
          if (res.statusCode !== 200) {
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
    const parsed = OAuthClientInformationFullSchema.parse(JSON.parse(data));
    if (
      parsed.client_id !== id ||
      !parsed.redirect_uris.length ||
      !parsed.redirect_uris.every(validRedirect) ||
      (parsed.token_endpoint_auth_method ?? "none") !== "none" ||
      parsed.client_secret !== undefined
    )
      return;
    return { ...parsed, token_endpoint_auth_method: "none" };
  } catch {
    return undefined;
  }
}
