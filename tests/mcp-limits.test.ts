import { request } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import pg from "pg";
import { describe, expect, test, vi } from "vitest";
import { fixture, database } from "./helpers.js";

const ping = JSON.stringify({ jsonrpc: "2.0", method: "ping", id: 1 });
const headers = (token: string) => ({
  authorization: "Bearer " + token,
  accept: "application/json, text/event-stream",
  "content-type": "application/json",
});

async function accessToken(f: ReturnType<typeof fixture>, humanId: number) {
  const human = await f.human(humanId);
  const client = await f.register();
  const response = await f.exchange(client, await f.code(client, human));
  expect(response.status).toBe(200);
  return (await response.json()).access_token as string;
}

function holdPost(base: string, token: string) {
  const req = request(base + "/mcp", {
    method: "POST",
    headers: { ...headers(token), "content-length": Buffer.byteLength(ping) },
  });
  const status = new Promise<number | undefined>((resolve, reject) => {
    req.on("response", res => {
      res.resume();
      res.on("end", () => resolve(res.statusCode));
      res.on("error", reject);
    });
    req.on("error", reject);
  });
  // Cleanup may destroy a request before the test awaits its response.
  void status.catch(() => {});
  req.flushHeaders();
  return { req, status };
}

describe("MCP rate limit", () => {
  const f = fixture(undefined, { mcpRequestsPerBotPerMinute: 5 });

  test("counts all authenticated methods in a per-bot window", async () => {
    const a = await accessToken(f, 901);
    const b = await accessToken(f, 902);
    expect((await f.req("/mcp", { method: "DELETE" })).status).toBe(401);
    for (let i = 0; i < 5; i++) {
      const response = i === 0
        ? await f.req("/mcp", { method: "DELETE", headers: headers(a) })
        : await f.req("/mcp", { method: "POST", headers: headers(a), body: ping });
      expect(response.status).toBe(200);
      expect(response.headers.get("ratelimit-remaining")).toBe(String(4 - i));
      expect(response.headers.has("x-ratelimit-limit")).toBe(false);
      await response.text();
    }
    const limited = await f.req("/mcp", { method: "POST", headers: headers(a), body: "{" });
    expect(limited.status).toBe(429);
    expect(await limited.text()).toBe("Too Many Requests");
    expect((await f.req("/mcp", { method: "POST", headers: headers(b), body: ping })).status).toBe(200);
  });
});

describe("MCP in-flight limits", () => {
  const f = fixture(undefined, { mcpInflightPerBot: 2, mcpInflightTotal: 3 });

  test("overlapping legacy uploads leave room for a modern event stream", async () => {
    const token = await accessToken(f, 907);
    const waitForLimit = (body: string) => vi.waitFor(async () => {
      const response = await f.req("/mcp", { method: "POST", headers: headers(token), body });
      await response.text();
      expect(response.status).toBe(429);
    });
    const uploads = [holdPost(f.base, token), holdPost(f.base, token)];
    try {
      await waitForLimit(ping);
      uploads.push(holdPost(f.base, token), holdPost(f.base, token));
      // Invalid JSON returns 400 until the upload limit rejects it before parsing.
      await waitForLimit("{");
      const version = "2026-07-28", method = "events/stream", name = "card.stale";
      const _meta = {
        "io.modelcontextprotocol/protocolVersion": version,
        "io.modelcontextprotocol/clientCapabilities": { extensions: { "io.modelcontextprotocol/events": {} } },
      };
      const response = await f.req("/mcp", {
        method: "POST",
        headers: { ...headers(token), "MCP-Protocol-Version": version, "Mcp-Method": method, "Mcp-Name": name },
        body: JSON.stringify({ jsonrpc: "2.0", id: 7, method, params: { name, _meta } }),
      });
      await response.body!.cancel();
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain("text/event-stream");

      // The two extra uploads still need an ordinary slot once parsed.
      uploads[2].req.end(ping);
      expect(await uploads[2].status).toBe(429);
      uploads[0].req.end(ping);
      expect(await uploads[0].status).toBe(200);
      uploads[3].req.end(ping);
      expect(await uploads[3].status).toBe(200);
    } finally {
      for (const upload of uploads) upload.req.destroy();
    }
  });

  test("caps POSTs per bot and across bots and releases finished and closed requests", async () => {
    const a = await accessToken(f, 903);
    const b = await accessToken(f, 904);
    const c = await accessToken(f, 905);
    const post = (token: string) => f.req("/mcp", { method: "POST", headers: headers(token), body: ping });
    const expectStatus = async (token: string, status: number) => {
      const response = await post(token);
      await response.text();
      expect(response.status).toBe(status);
      if (status === 429) expect(response.headers.get("retry-after")).toBe("1");
    };
    const first = holdPost(f.base, a);
    const second = holdPost(f.base, a);
    try {
      await vi.waitFor(() => expectStatus(a, 429));
      await expectStatus(c, 200);
      const third = holdPost(f.base, b);
      try {
        await vi.waitFor(() => expectStatus(c, 429));
        const deletion = await f.req("/mcp", { method: "DELETE", headers: headers(c) });
        expect(deletion.status).toBe(200);
        await deletion.text();

        first.req.end(ping);
        expect(await first.status).toBe(200);
        await expectStatus(a, 200);
        await expectStatus(c, 200);

        const replacement = holdPost(f.base, a);
        try {
          await vi.waitFor(() => expectStatus(c, 429));
          second.req.destroy();
          await vi.waitFor(() => expectStatus(c, 200));
        } finally {
          replacement.req.destroy();
        }
      } finally {
        third.req.destroy();
      }
    } finally {
      first.req.destroy();
      second.req.destroy();
    }
  });
});

describe("MCP queue after an abort", () => {
  const f = fixture(undefined, { mcpInflightPerBot: 5 });

  test("does not run queued requests that the client aborted", async () => {
    const token = await accessToken(f, 906);
    const w = (await f.pool.query("SELECT workspace_id FROM bots LIMIT 1")).rows[0].workspace_id;
    const lock = new pg.Client({ connectionString: database });
    await lock.connect();
    await lock.query("BEGIN");
    await lock.query("SELECT id FROM workspaces WHERE id=$1 FOR UPDATE", [w]);
    const body = (subject: string) => JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "start_workstream", arguments: { subject } },
    });
    const send = (subject: string) => {
      const ac = new AbortController();
      const done = fetch(f.base + "/mcp", { method: "POST", headers: headers(token), body: body(subject), signal: ac.signal })
        .then(r => r.status, () => "aborted");
      return { ac, done };
    };
    const first = send("R1");
    await sleep(300);
    for (let i = 0; i < 12; i++) {
      const r = send("X" + i);
      await sleep(120);
      r.ac.abort();
      expect(await r.done).toBe("aborted");
    }
    await lock.query("COMMIT");
    await lock.end();
    expect(await first.done).toBe(200);
    await expect.poll(async () =>
      (await f.pool.query("SELECT count(*)::int AS n FROM cards")).rows[0].n, { timeout: 10000 }).toBe(1);
    await sleep(1000);
    expect((await f.pool.query("SELECT subject FROM cards")).rows).toEqual([{ subject: "R1" }]);
  }, 30000);
});
