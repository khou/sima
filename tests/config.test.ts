import { spawnSync } from "node:child_process";
import { beforeAll, test, expect } from "vitest";
import { configSchema } from "../src/config.js";

beforeAll(() => {
  const result = spawnSync(process.execPath, ["node_modules/typescript/bin/tsc"], { encoding: "utf8", timeout: 20000 });
  expect(result.status).toBe(0);
}, 25000);

const key = Buffer.from("Fixed public SIMA test fixture: 0123456789 ABCDE").toString("base64");
const env = {
  DATABASE_URL: "postgres://sima@localhost:55432/sima_test",
  PUBLIC_URL: "http://localhost",
  GITHUB_CLIENT_ID: "test",
  GITHUB_CLIENT_SECRET: "test",
};

test.each([
  ["missing", undefined],
  ["identical characters", "a".repeat(32)],
  ["few distinct characters", "abcd".repeat(16)],
  ["short decoded key", Buffer.from("Public fixture: 0123456789 ABCD").toString("base64")],
  ["not base64", key.slice(0, -1) + "!"],
])("rejects a %s cookie key", (_description, value) => {
  expect(configSchema.safeParse({ ...env, SIMA_COOKIE_KEY: value }).success).toBe(false);
});

test("accepts a 48-byte base64 test fixture", () => {
  expect(configSchema.safeParse({ ...env, SIMA_COOKIE_KEY: key }).success).toBe(true);
});

test.each([undefined, "verify-full", "disable"])("accepts DATABASE_SSL=%s", (mode) => {
  expect(configSchema.parse({ ...env, SIMA_COOKIE_KEY: key, DATABASE_SSL: mode }).DATABASE_SSL).toBe(mode);
});

test.each(["require", ""])("rejects DATABASE_SSL=%j", (mode) => {
  expect(configSchema.safeParse({ ...env, SIMA_COOKIE_KEY: key, DATABASE_SSL: mode }).success).toBe(false);
});

test.each([
  [{ ...env }, "SIMA_COOKIE_KEY is missing or weak. Generate it with: openssl rand -base64 48"],
  [{ ...env, SIMA_COOKIE_KEY: key, DATABASE_URL: "" }, "Invalid configuration: DATABASE_URL"],
  [{ ...env, SIMA_COOKIE_KEY: key, PUBLIC_URL: "not a URL", PORT: "invalid" }, "Invalid configuration: PUBLIC_URL, PORT"],
])("startup reports invalid configuration without a stack trace", (variables, message) => {
  const result = spawnSync(process.execPath, ["dist/server.js"], {
    env: variables,
    encoding: "utf8",
    timeout: 10000,
  });
  expect(result.status).toBe(1);
  expect(result.stderr.trim()).toBe(message);
});
