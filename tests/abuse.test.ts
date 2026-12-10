import { expect, test, vi } from "vitest";
import { fixture } from "./helpers.js";
import { metadata } from "../src/cimd.js";
import { redact } from "../src/log.js";
vi.mock("../src/cimd.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/cimd.js")>(),
  metadata: vi.fn(async () => undefined),
}));
const f = fixture();
test("login is stateless and shared limiter precedes metadata lookup", async () => {
  const spy = vi.spyOn(f.pool, "query");
  try {
    for (let i = 0; i < 200; i++) {
      const response = await f.req("/login");
      expect(response.status).toBe(i < 100 ? 302 : 429);
      await response.arrayBuffer();
    }
    expect(spy).not.toHaveBeenCalled();
    expect((await f.authorize("https://client.example/metadata")).status).toBe(429);
    expect(metadata).not.toHaveBeenCalled();
  } finally { spy.mockRestore(); }
});
test("redacts credential-shaped error text", () => {
  expect(redact("Bearer sample code=sample state=sample postgres://user:sample@localhost/db")).toBe(
    "Bearer [redacted] [redacted] [redacted] [redacted database URL]",
  );
});

test("500 response correlates with structured redacted log", async () => {
  const query = vi.spyOn(f.pool, "query").mockRejectedValueOnce(Object.assign(new Error("database unavailable code=sample"), { code: "08006" }));
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const response = await f.req("/");
    expect(response.status).toBe(500);
    const body = await response.json();
    expect(log).toHaveBeenCalledTimes(1);
    expect(JSON.parse(log.mock.calls[0][0])).toMatchObject({
      level: "error", request_id: body.request_id, method: "GET", route: "/",
      status: 500, err_name: "Error", err_message: "database unavailable [redacted]", pg_code: "08006",
    });
  } finally { query.mockRestore(); log.mockRestore(); }
});
