import { expect, test } from "vitest";
import { pgOptions } from "../src/db-ssl.js";

test.each([
  "postgres://sima@localhost:55432/sima",
  "postgres://sima@127.0.0.1/sima",
  "postgres://sima@[::1]/sima",
  "postgres:///sima",
  "postgres://sima@/sima",
  "postgres://%2Fvar%2Frun%2Fpostgresql/sima",
  "postgres:///sima?host=/var/run/postgresql",
  "socket:/var/run/postgresql?db=sima",
  "/var/run/postgresql sima",
])("disables TLS by default for %s", (url) => {
  expect(pgOptions(url)).toEqual({ connectionString: url, ssl: false });
});

const remote = "postgres://sima@direct.example.flympg.net/sima";

test.each(["", "?sslmode=disable", "?sslmode=require"])("verifies remote TLS with query %j", (query) => {
  expect(pgOptions(remote + query)).toEqual({
    connectionString: remote,
    ssl: { rejectUnauthorized: true },
  });
});

test("uses the effective host from the query string", () => {
  expect(pgOptions("postgres://localhost/sima?host=direct.example.flympg.net").ssl)
    .toEqual({ rejectUnauthorized: true });
});

test("honors explicit TLS modes", () => {
  expect(pgOptions(remote + "?sslmode=verify-full", "disable")).toEqual({
    connectionString: remote,
    ssl: false,
  });
  expect(pgOptions("postgres://localhost/sima", "verify-full").ssl)
    .toEqual({ rejectUnauthorized: true });
});

test("strips TLS parameters while preserving the original encoding", () => {
  const url = "postgres://sima:p%40ss%3a%2F%3F%23%25+@direct.example.flympg.net:5432/sima%2Ddb";
  const options = pgOptions(url + "?application_name=sima%20test&%73slmode=disable&ssl=0"
    + "&x=%2f&sslcert=cert&sslkey=key&sslrootcert=ca&sslnegotiation=direct&uselibpqcompat=true"
    + "&x=%2F&flag#fragment");
  expect(options).toEqual({
    connectionString: url + "?application_name=sima%20test&x=%2f&x=%2F&flag#fragment",
    ssl: { rejectUnauthorized: true },
  });
});
