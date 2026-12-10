import { beforeAll, afterAll, expect, test } from "vitest";
import pg from "pg";
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createApp } from "../src/app.js";
import { migrate } from "../src/db.js";
const pool = new pg.Pool({
  connectionString:
    process.env.DATABASE_URL_TEST ??
    "postgres://sima@localhost:55432/sima_test",
});
let server: ReturnType<typeof createServer>, base: string;
const gh = {
  url: (state: string) => "https://github.example/?state=" + state,
  user: async (code: string) => ({ id: Number(code), login: "human" + code }),
};
beforeAll(async () => {
  await pool.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public");
  await migrate(pool);
  server = createServer();
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = "http://127.0.0.1:" + (server.address() as { port: number }).port;
  server.on(
    "request",
    createApp(
      pool,
      {
        DATABASE_URL: "test",
        PUBLIC_URL: base,
        GITHUB_CLIENT_ID: "test",
        GITHUB_CLIENT_SECRET: "test",
        PORT: 8080,
      },
      gh,
    ),
  );
});
afterAll(async () => {
  server?.closeAllConnections();
  server?.close();
  await pool.end();
});
const req = (path: string, init: RequestInit = {}) =>
  fetch(base + path, { redirect: "manual", ...init });
async function human(n: number) {
  const l = await req("/login");
  const state = new URL(l.headers.get("location")!).searchParams.get("state");
  const cb = await req("/auth/github/callback?state=" + state + "&code=" + n, {
    headers: { cookie: l.headers.get("set-cookie")!.split(";")[0] },
  });
  const cookie = cb.headers
    .getSetCookie()
    .find((x) => x.startsWith("session="))!
    .split(";")[0];
  const board = await (await req("/api/board", { headers: { cookie } })).json();
  return { cookie, csrf: board.csrf_token };
}
const verifier = "a".repeat(43),
  challenge = createHash("sha256").update(verifier).digest("base64url"),
  redirect = "https://example.com/callback";
async function bot(h: Awaited<ReturnType<typeof human>>) {
  const reg = await req("/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      redirect_uris: [redirect],
      token_endpoint_auth_method: "none",
      client_name: "Bot",
    }),
  });
  expect(reg.status).toBe(201);
  const { client_id } = await reg.json();
  const auth = await req(
    "/authorize?" +
      new URLSearchParams({
        client_id,
        redirect_uri: redirect,
        response_type: "code",
        code_challenge: challenge,
        code_challenge_method: "S256",
        resource: base + "/mcp",
      }),
    { headers: { cookie: h.cookie } },
  );
  expect(auth.status).toBe(200);
  const id = (await auth.text()).match(/name="id" value="([^"]+)"/)![1];
  const approval = await req("/consent", {
    method: "POST",
    headers: {
      cookie: h.cookie,
      origin: base,
      "content-type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({ id, csrf: h.csrf, decision: "approve" }),
  });
  expect(approval.status).toBe(303);
  const code = new URL(approval.headers.get("location")!).searchParams.get(
    "code",
  )!;
  const exchange = (v?: string) =>
    req("/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id,
        code,
        redirect_uri: redirect,
        ...(v ? { code_verifier: v } : {}),
      }),
    });
  expect((await exchange()).status).toBe(400);
  expect((await exchange("b".repeat(43))).status).toBe(400);
  const response = await exchange(verifier);
  expect(response.status).toBe(200);
  const tokens = await response.json();
  expect((await exchange(verifier)).status).toBe(400);
  const client = new Client({ name: "test", version: "1" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(base + "/mcp"), {
      requestInit: {
        headers: { authorization: "Bearer " + tokens.access_token },
      },
    }),
  );
  return { client, tokens, client_id };
}
async function call(
  c: Client,
  name: string,
  args: Record<string, unknown> = {},
) {
  const response = await c.callTool({ name, arguments: args });
  const content = response.content as { text: string }[];
  const data = JSON.parse(content[0].text);
  expect(data.unread_answers).toBeInstanceOf(Array);
  return data;
}
const api = (
  h: Awaited<ReturnType<typeof human>>,
  path: string,
  body: unknown = {},
  method = "POST",
  csrf = true,
) =>
  req("/api" + path, {
    method,
    headers: {
      cookie: h.cookie,
      origin: base,
      "content-type": "application/json",
      ...(csrf ? { "x-csrf-token": h.csrf } : {}),
    },
    body: JSON.stringify(body),
  });
test("OAuth, MCP tools, answers, isolation and CSRF", async () => {
  const unauth = await req("/mcp");
  expect(unauth.status).toBe(401);
  expect(unauth.headers.get("www-authenticate")).toContain("resource_metadata");
  const a = await human(1),
    b = await human(2),
    ba = await bot(a),
    bb = await bot(b);
  const c = ba.client,
    d = bb.client;
  expect((await c.listTools()).tools).toHaveLength(8);
  const thread = (await call(c, "start_thread", { subject: "A" })).result.id;
  const todo = (await call(c, "add_todo", { subject: "Task" })).result.id;
  expect((await call(c, "list_todos")).result[0].id).toBe(todo);
  expect((await call(d, "list_todos")).result).toEqual([]);
  for (const [name, args] of [
    ["update", { thread_id: thread, line: "foreign" }],
    ["set_status", { thread_id: thread, status: "done" }],
    ["ask", { thread_id: thread, question: "?", options: [], context: "" }],
    ["claim_todo", { todo_id: todo }],
  ] as const)
    expect((await call(d, name, args)).error).toBe("not found");
  expect((await call(c, "claim_todo", { todo_id: todo })).result.id).toBe(todo);
  expect(
    (await call(c, "update", { thread_id: thread, line: "Working" })).result.id,
  ).toBe(thread);
  expect(
    (await call(c, "set_status", { thread_id: thread, status: "review" }))
      .result.id,
  ).toBe(thread);
  const question = (
    await call(c, "ask", {
      thread_id: thread,
      question: "Proceed?",
      options: ["yes"],
      context: "Context",
    })
  ).result.id;
  const board = await (
    await req("/api/board", { headers: { cookie: a.cookie } })
  ).json();
  const botId = board.bots[0].id;
  expect(
    (await api(b, "/questions/" + question + "/answer", { answer: "no" }))
      .status,
  ).toBe(404);
  expect((await api(b, "/cards/" + thread + "/park")).status).toBe(404);
  expect((await api(b, "/bots/" + botId, {}, "DELETE")).status).toBe(404);
  expect((await api(a, "/todos", { subject: "x" }, "POST", false)).status).toBe(
    403,
  );
  expect(
    (await api(a, "/questions/" + question + "/answer", { answer: "yes" }))
      .status,
  ).toBe(200);
  expect(
    (await call(c, "update", { thread_id: thread, line: "Continuing" }))
      .unread_answers[0].answer,
  ).toBe("yes");
  expect((await call(c, "check_answers")).unread_answers).toEqual([]);
  // Every tool delivers pending answers exactly once, including check_answers.
  for (const [name, args] of [
    ["start_thread", { subject: "Another" }],
    ["update", { thread_id: thread, line: "Current" }],
    ["set_status", { thread_id: thread, status: "review" }],
    ["ask", { thread_id: todo, question: "Next?", options: [], context: "" }],
    ["check_answers", {}],
    ["add_todo", { subject: "New" }],
    ["list_todos", {}],
    [
      "claim_todo",
      {
        todo_id: (await call(c, "add_todo", { subject: "Claim me" })).result.id,
      },
    ],
  ] as const) {
    const q = (
      await call(c, "ask", {
        thread_id: thread,
        question: "Ready?",
        options: [],
        context: "",
      })
    ).result.id;
    expect(
      (await api(a, "/questions/" + q + "/answer", { answer: name })).status,
    ).toBe(200);
    expect((await call(c, name, args)).unread_answers[0].answer).toBe(name);
    expect((await call(c, "check_answers")).unread_answers).toEqual([]);
  }
  const refresh = () =>
    req("/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: ba.client_id,
        refresh_token: ba.tokens.refresh_token,
      }),
    });
  const rotated = await refresh();
  expect(rotated.status).toBe(200);
  const fresh = await rotated.json();
  expect(fresh.refresh_token).not.toBe(ba.tokens.refresh_token);
  expect((await refresh()).status).toBe(400);
  expect(
    (
      await req("/mcp", {
        headers: { authorization: "Bearer " + fresh.access_token },
      })
    ).status,
  ).not.toBe(401);
  expect((await api(a, "/bots/" + botId, {}, "DELETE")).status).toBe(200);
  expect(
    (
      await req("/mcp", {
        headers: { authorization: "Bearer " + ba.tokens.access_token },
      })
    ).status,
  ).toBe(401);
  expect(
    (
      await req("/mcp", {
        headers: { authorization: "Bearer " + fresh.access_token },
      })
    ).status,
  ).toBe(401);
  await c.close();
  await d.close();
});
