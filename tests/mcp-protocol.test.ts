import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { beforeAll, expect, test } from "vitest";
import { fixture } from "./helpers.js";

const f = fixture();
const version = "2026-07-28";
const clientInfo = { name: "test", version: "1" };
const _meta = {
  "io.modelcontextprotocol/protocolVersion": version,
  "io.modelcontextprotocol/clientCapabilities": {},
};
const capabilities = {
  tools: {}, prompts: {}, resources: {}, events: {},
  extensions: { "io.modelcontextprotocol/events": {} },
};
let authorization: string;
beforeAll(async () => {
  authorization = "Bearer " + (await f.bot(await f.human(1))).tokens.access_token;
});

async function post(method: string, params: object, headers: Record<string, string> = {}) {
  const response = await f.req("/mcp", {
    method: "POST",
    headers: { authorization, "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: "test", method, params }),
  });
  const body = await response.json();
  expect(body.id).toBe("test");
  return { status: response.status, ...body };
}

const modern = (method: string, params: object = {}, headers: Record<string, string> = {}) =>
  post(method, { _meta, ...params }, { "MCP-Protocol-Version": version, "Mcp-Method": method, ...headers });

test("legacy initialization advertises both event capabilities and retains the negotiated revision", async () => {
  for (const protocolVersion of ["2025-03-26", "2025-11-25"]) {
    const { result } = await post("initialize", { protocolVersion, capabilities: {}, clientInfo });
    expect(result).toMatchObject({ protocolVersion, capabilities, serverInfo: { name: "sima" } });
    expect(result.resultType).toBeUndefined();
    const list = await post("tools/list", {}, { "MCP-Protocol-Version": protocolVersion });
    expect(list.result.tools).toContainEqual(expect.objectContaining({ name: "check_answers" }));
    expect(list.result.resultType).toBeUndefined();
    expect(list.result.ttlMs).toBeUndefined();
    expect(list.result.cacheScope).toBeUndefined();
    const events = await post("events/list", {}, { "MCP-Protocol-Version": protocolVersion });
    expect(events.result.events).toContainEqual(expect.objectContaining({ name: "card.answered" }));
  }
  expect(await post("unknown", {})).toMatchObject({ status: 200, error: { code: -32601 } });
});

test("modern discovery and tool calls work without a handshake", async () => {
  const response = await modern("server/discover");
  expect(response).toMatchObject({
    status: 200,
    result: {
      capabilities, resultType: "complete", supportedVersions: expect.arrayContaining([version]),
      ttlMs: 0, cacheScope: "private",
      _meta: { "io.modelcontextprotocol/serverInfo": { name: "sima", version: "1.0.0" } },
      instructions: expect.stringContaining("check_answers"),
    },
  });
  const name = "start_workstream";
  const list = await modern("tools/list");
  expect(list.result.resultType).toBe("complete");
  expect(list.result.tools).toContainEqual(expect.objectContaining({ name }));
  const created = await modern("tools/call", { name, arguments: { subject: "Protocol check" } },
    { "Mcp-Name": "=?base64?" + Buffer.from(name).toString("base64") + "?=" });
  expect(created.result).toMatchObject({ resultType: "complete", isError: false });
  expect(created.result.ttlMs).toBeUndefined();
  expect(created.result.cacheScope).toBeUndefined();
  expect(JSON.parse(created.result.content[0].text).result.id).toEqual(expect.any(String));
  const read = await modern("resources/read", { uri: "sima://schema" }, { "Mcp-Name": "sima://schema" });
  expect(read.result).toMatchObject({ resultType: "complete", contents: [{ uri: "sima://schema" }] });
  expect(await modern("unknown")).toMatchObject({ status: 404, error: { code: -32601 } });
});

test("the official client validates cacheable results on 2026-07-28", async () => {
  const client = new Client(clientInfo, { versionNegotiation: { mode: { pin: version } } });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL("/mcp", f.base), {
      requestInit: { headers: { authorization } },
    }));
    const tools = await client.listTools();
    expect(tools.tools).toContainEqual(expect.objectContaining({ name: "check_answers" }));
    for (const result of [
      tools, await client.listResources(), await client.listResourceTemplates(),
      await client.readResource({ uri: "sima://schema" }), await client.listPrompts(),
    ]) expect(result).toMatchObject({ ttlMs: 0, cacheScope: "private" });
  } finally {
    await client.close();
  }
});

test("modern requests enforce required metadata and mirrored headers before dispatch", async () => {
  const mismatch = { status: 400, error: { code: -32020 } };
  expect(await post("server/discover", { _meta }, { "MCP-Protocol-Version": version })).toMatchObject(mismatch);
  expect(await post("server/discover", { _meta }, { "Mcp-Method": "server/discover" })).toMatchObject(mismatch);
  expect(await modern("tools/list", {}, { "Mcp-Method": "tools/call" })).toMatchObject(mismatch);
  expect(await post("tools/list", {}, { "Mcp-Method": "events/stream", "Mcp-Name": "card.stale" })).toMatchObject(mismatch);
  expect(await modern("tools/list", {}, { "MCP-Protocol-Version": "2025-11-25" })).toMatchObject(mismatch);
  expect(await modern("events/poll", { name: "card.stale" })).toMatchObject(mismatch);
  expect(await modern("events/stream", { name: "card.stale" }, { "Mcp-Name": "card.answered" })).toMatchObject(mismatch);
  expect(await modern("tools/call", { name: "start_workstream" }, { "Mcp-Name": "ask" })).toMatchObject(mismatch);
  expect(await modern("resources/read", { uri: "sima://schema" })).toMatchObject(mismatch);
  expect(await modern("prompts/get", { name: "sima_setup" })).toMatchObject(mismatch);
  expect(await modern("tools/list", { _meta: { "io.modelcontextprotocol/protocolVersion": version } }))
    .toMatchObject({ status: 400, error: { code: -32602 } });
  expect(await post("tools/list", { _meta: { "io.modelcontextprotocol/clientCapabilities": {} } }))
    .toMatchObject({ status: 400, error: { code: -32602 } });
  expect(await modern("tools/list", { _meta: { ..._meta, "io.modelcontextprotocol/clientCapabilities": { extensions: "bad" } } }))
    .toMatchObject({ status: 400, error: { code: -32602 } });
  const requested = "2099-01-01";
  expect(await modern("server/discover", { _meta: { ..._meta, "io.modelcontextprotocol/protocolVersion": requested } },
    { "MCP-Protocol-Version": requested })).toMatchObject({
      status: 400, error: { code: -32022, data: { requested, supported: expect.arrayContaining([version]) } },
    });
});

test("modern requests validate optional client information, capability settings and logging level", async () => {
  const list = (extra: object) => modern("events/list", { _meta: { ..._meta, ...extra } });
  for (const invalid of [
    { "io.modelcontextprotocol/clientInfo": 3 },
    { "io.modelcontextprotocol/clientInfo": {} },
    { "io.modelcontextprotocol/logLevel": "nonsense" },
  ]) expect(await list(invalid)).toMatchObject({ status: 400, error: { code: -32602 } });
  for (const invalid of [
    { extensions: { "io.modelcontextprotocol/events": [] } },
    { extensions: { ["__proto__"]: [] } },
    { experimental: { other: [] } },
    { sampling: { context: [] } },
    { sampling: { tools: [] } },
    { elicitation: { url: [] } },
    { tasks: { list: [] } },
    { tasks: { cancel: [] } },
    { tasks: { requests: { sampling: { createMessage: [] } } } },
    { tasks: { requests: { elicitation: { create: [] } } } },
  ]) expect.soft(await list({ "io.modelcontextprotocol/clientCapabilities": invalid }), JSON.stringify(invalid))
    .toMatchObject({ status: 400, error: { code: -32602 } });
  expect(await list({
    "io.modelcontextprotocol/clientInfo": clientInfo,
    "io.modelcontextprotocol/logLevel": "info",
    "io.modelcontextprotocol/clientCapabilities": {
      extensions: { "io.modelcontextprotocol/events": {} }, experimental: { other: { flags: [] } },
      sampling: { context: {}, tools: {} }, elicitation: { url: {} },
      tasks: { list: {}, cancel: {}, requests: { sampling: { createMessage: {} }, elicitation: { create: {} } } },
    },
  })).toMatchObject({ status: 200, result: { resultType: "complete" } });
});

test("event requests require a valid origin, media types and RPC envelope", async () => {
  const body = { jsonrpc: "2.0", id: 1, method: "events/list", params: { _meta } };
  const send = (overrides: Record<string, string>, message: unknown = body) => f.req("/mcp", {
    method: "POST",
    headers: {
      authorization, "content-type": "application/json", accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": version, "Mcp-Method": "events/list", ...overrides,
    },
    body: JSON.stringify(message),
  });
  expect((await send({ origin: "https://other.example" })).status).toBe(403);
  expect((await send({ accept: "application/json" })).status).toBe(406);
  expect((await send({ "content-type": "text/plain" })).status).toBe(415);
  for (const message of [[body], { ...body, id: null }, { ...body, jsonrpc: "1.0" }])
    expect(await (await send({}, message)).json()).toMatchObject({ error: { code: -32600 } });
});
