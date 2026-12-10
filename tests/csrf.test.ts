import type { Request } from "express";
import { expect, test } from "vitest";
import { csrf } from "../src/web.js";
import type { Config } from "../src/config.js";

test.each([
  ["http://localhost", true],
  ["http://localhost:1234", false],
  ["null", false],
  [undefined, false],
])("CSRF origin policy for %s", (origin, allowed) => {
  const fixture = "public-test-token";
  const req = {
    get: (name: string) => name === "origin" ? origin : fixture,
  } as Request;
  const config = { PUBLIC_URL: "http://localhost" } as Config;
  expect(csrf(req, { csrf: fixture }, config)).toBe(allowed);
});
