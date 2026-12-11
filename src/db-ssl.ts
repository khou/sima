import type { Config } from "./config.js";

const sslParams = new Set([
  "sslmode", "ssl", "sslcert", "sslkey", "sslrootcert", "sslnegotiation", "uselibpqcompat",
]);

function isLocal(connectionString: string) {
  if (connectionString.startsWith("/")) return true;
  // Match pg's handling of spaces and malformed percent escapes before reading the host.
  const input = / |%[^a-f0-9]|%[a-f0-9][^a-f0-9]/i.test(connectionString)
    ? encodeURI(connectionString).replace(/%25(\d\d)/g, "%$1")
    : connectionString;
  // pg accepts Unix socket URLs and URLs with credentials but no host.
  const base = "postgres://base";
  const parsed = URL.parse(input, base);
  const url = parsed ?? URL.parse(input.replace("@/", "@___DUMMY___/"), base);
  if (!url) throw new Error("Invalid DATABASE_URL");
  if (url.protocol === "socket:") return true;

  const hostname = parsed ? url.hostname : "";
  const host = url.searchParams.getAll("host").at(-1) || decodeURIComponent(hostname);
  return ["", "localhost", "127.0.0.1", "::1", "[::1]"].includes(host.toLowerCase())
    || host.startsWith("/");
}

export function pgOptions(databaseUrl: string, mode?: Config["DATABASE_SSL"]) {
  // Keep credentials and unrelated query parameters in their original encoding.
  const hash = databaseUrl.indexOf("#");
  const end = hash === -1 ? databaseUrl.length : hash;
  const query = databaseUrl.indexOf("?");
  let connectionString = databaseUrl;
  if (query !== -1 && query < end) {
    const params = databaseUrl.slice(query + 1, end).split("&");
    const kept = params.filter((param) => {
      // URL parsing removes tabs and newlines and can trim trailing control bytes.
      const part = param.replace(/[\t\n\r]/g, "").replace(/[\x00-\x1f]+$/, "");
      const key = new URLSearchParams("&" + part).keys().next().value;
      return key === undefined || !sslParams.has(key);
    });
    if (kept.length !== params.length) {
      connectionString = databaseUrl.slice(0, query)
        + (kept.length ? "?" + kept.join("&") : "")
        + databaseUrl.slice(end);
    }
  }
  const verify = mode === undefined ? !isLocal(connectionString) : mode === "verify-full";
  return { connectionString, ssl: verify ? { rejectUnauthorized: true } : false as const };
}
