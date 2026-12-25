import { randomBytes } from "node:crypto";
import { expect, test, vi } from "vitest";
import { call, callSweepTool, database, fixture, question } from "./helpers.js";
import { startServer } from "../src/server.js";
import { cleanup, hash } from "../src/db.js";
import { recordStale } from "../src/event-log.js";

const f = fixture(undefined, { mcpInflightPerBot: 1 });
const version = "2026-07-28";
const _meta = {
  "io.modelcontextprotocol/protocolVersion": version,
  "io.modelcontextprotocol/clientCapabilities": { extensions: { "io.modelcontextprotocol/events": {} } },
};
const context = "card.context_requested";
const answered = "card.answered";
const status = "card.status_requested";
const stale = "card.stale";
function send(token: string, method: string, params: { name?: string; [key: string]: unknown } = {}, signal?: AbortSignal) {
  return f.req("/mcp", {
    method: "POST", signal,
    headers: {
      authorization: "Bearer " + token, "content-type": "application/json", accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": version, "Mcp-Method": method, ...(params.name && { "Mcp-Name": params.name }),
    },
    body: JSON.stringify({ jsonrpc: "2.0", method, id: 7, params: { ...params, _meta } }),
  });
}
async function setup(n: number) {
  const human = await f.human(n);
  const { tokens, client, id } = await f.bot(human);
  const rpc = async (method: string, params = {}) => (await send(tokens.access_token, method, params)).json();
  const poll = async (name: string, params = {}) => {
    const { result } = await rpc("events/poll", { name, ...params });
    expect(result).toMatchObject({ resultType: "complete", cursor: expect.any(String), nextPollMs: expect.any(Number) });
    return result;
  };
  const start = async (subject: string, name?: string) => (await call(client, "start_workstream", { subject, name })).result.id;
  const request = async (card: string) => {
    expect((await f.api(human, "/cards/" + card + "/context-request")).status).toBe(200);
  };
  return { human, client, id, token: tokens.access_token, rpc, poll, start, request };
}

test("the catalog offers webhooks only when a signing key is configured", async () => {
  const { rpc } = await setup(12);
  try {
    vi.stubEnv("SIMA_PUSH_KEY", undefined);
    for (const event of (await rpc("events/list")).result.events)
      expect(event.delivery).toEqual(["push", "poll"]);
    vi.stubEnv("SIMA_PUSH_KEY", randomBytes(32).toString("base64"));
    for (const event of (await rpc("events/list")).result.events)
      expect(event.delivery).toEqual(["webhook", "push", "poll"]);
  } finally { vi.unstubAllEnvs(); }
});

test("the authenticated catalog describes the filters and payloads and rejects invalid subscriptions", async () => {
  const { rpc, token } = await setup(1);
  expect((await send("invalid", "events/list")).status).toBe(401);
  const { result } = await rpc("events/list");
  expect(result).toMatchObject({ resultType: "complete" });
  expect(result.events.map((e: {name: string}) => e.name).sort()).toEqual(
    [answered, context, stale, status, "card.message_added", "card.task_assigned"].sort(),
  );
  for (const event of result.events) expect(event).toMatchObject({
    inputSchema: { properties: { owner: { type: "string" }, workstream_id: { type: "string" } }, additionalProperties: false },
    payloadSchema: { required: expect.arrayContaining(["card_id", "owner", "title", "status", "at"]) },
  });
  const pattern = new RegExp(result.events[0].inputSchema.properties.owner.pattern, "u");
  for (const owner of ["A", "Agent One"]) {
    expect(pattern.test(owner)).toBe(true);
    expect((await rpc("events/poll", { name: context, arguments: { owner } })).result.events).toEqual([]);
  }
  for (const owner of [" Agent", "Agent ", "\tAgent\n", "A\0B"]) {
    expect(pattern.test(owner)).toBe(false);
    expect((await rpc("events/poll", { name: context, arguments: { owner } })).error.code).toBe(-32602);
  }
  expect((await rpc("events/poll", { name: "missing" })).error).toMatchObject({ code: -32023, data: { kind: "event" } });
  for (const params of [{ arguments: { owner: "" } }, { arguments: { extra: 1 } }, { arguments: { workstream_id: "bad" } },
    { cursor: "bad" }, { maxEvents: 0 }, { maxAgeMs: -1 }])
    expect((await rpc("events/poll", { name: context, ...params })).error).toMatchObject({ code: -32602 });
  const invalid = await send(token, "events/stream", { name: context, heartbeatMs: "1" });
  expect(invalid.headers.get("content-type")).toContain("application/json");
  expect((await invalid.json()).error.code).toBe(-32602);
});

test("poll replays only the bot's matching cards, in pages, without consuming context requests", async () => {
  const { human, client, start, poll, request } = await setup(2);
  const other = await f.bot(human, "Other");
  const foreign = await setup(3);
  const { cursor } = await poll(context);
  const first = await start("First", "Agent"), second = await start("Second", "Agent");
  const unnamed = await start("Unnamed");
  const sameOwner = (await call(other.client, "start_workstream", { subject: "Other", name: "Agent" })).result.id;
  await foreign.request(await foreign.start("Foreign", "Agent"));
  for (const id of [first, first, sameOwner, unnamed, second]) await request(id);
  const args = { owner: "Agent" };
  expect(await poll(context, { arguments: args, cursor: null })).toMatchObject({ events: [], truncated: false, hasMore: false });
  const page = await poll(context, { arguments: args, cursor, maxEvents: 1 });
  expect(page).toMatchObject({ events: [{ name: context, eventId: expect.any(String), timestamp: expect.any(String),
    data: { title: "First", card_id: first, owner: "Agent" } }], hasMore: true, truncated: false });
  expect(page.events[0]).not.toHaveProperty("cursor");
  expect(await poll(context, { arguments: args, cursor: page.cursor })).toMatchObject({
    events: [{ data: { card_id: second } }], hasMore: false,
  });
  expect((await poll(context, { arguments: { ...args, workstream_id: first }, cursor })).events).toEqual(page.events);
  expect((await poll(context, { cursor })).events).toMatchObject([{ data: { card_id: unnamed, owner: "Bot" } }]);
  expect((await call(client, "check_answers", { name: "Agent" })).context_requests).toHaveLength(2);
});

test("a context request on a parked card cannot emit a status outside the catalog", async () => {
  const { start, request, poll } = await setup(11);
  const card = await start("Parked");
  await f.pool.query("UPDATE cards SET status='todo' WHERE id=$1", [card]);
  const { cursor } = await poll(context);
  await request(card);
  expect(await poll(context, { cursor })).toMatchObject({ cursor, events: [] });

  // A parked card may already have an event in the retained history.
  await f.pool.query("SELECT record_mcp_event(c,$2) FROM cards c WHERE id=$1", [card, context]);
  expect((await poll(context, { cursor })).events).toEqual([]);
});

test("human answers and decisions emit snapshots, not reply text, and leave tool delivery intact", async () => {
  const { human, client, poll, start } = await setup(4);
  const { cursor } = await poll(answered);
  const name = "Agent";
  const card = await start("Review", name);
  const q = (await call(client, "ask", question(card))).result.id;
  const item = (await call(client, "post_item", { name, routine: "Scan", ask: "Proceed?", artifact: "Private artifact" })).result.item_id;
  const itemQ = (await f.board(human)).cards.find((c: { id: string }) => c.id === item).question_id;
  await f.pool.query("UPDATE cards SET updated_at=now()-interval '1 hour' WHERE id=ANY($1::uuid[])", [[card, item]]);
  for (const id of [q, itemQ]) expect((await f.api(human, "/questions/" + id + "/answer", { answer: "Private answer" })).status).toBe(200);
  expect((await poll(stale, { cursor, arguments: { owner: name } })).events).toEqual([]);
  const { events } = await poll(answered, { cursor, arguments: { owner: name } });
  expect(events).toMatchObject([
    { data: { card_id: card, status: "progress", kind: "workstream" } },
    { data: { card_id: item, status: "done", kind: "item" } },
  ]);
  expect(JSON.stringify(events)).not.toContain("Private");
  expect((await call(client, "check_answers", { name })).unread_answers).toMatchObject([{ answer: "Private answer" }]);
  expect((await call(client, "get_decisions", { name })).result).toMatchObject([{ note: "Private answer" }]);
});

test("repeated clicks without a relay keep the no_webhook response and emit one status request per five minutes", async () => {
  const { human, start, poll } = await setup(5);
  const card = await start("Task");
  const { cursor } = await poll(status);
  const click = async () => {
    const response = await f.api(human, "/cards/" + card + "/status-request");
    expect(await response.json()).toEqual({ ok: true, result: "no_webhook" });
  };
  await Promise.all([click(), click()]);
  await click();
  const first = await poll(status, { cursor });
  expect(first.events).toMatchObject([{ data: { card_id: card, status: "progress" } }]);
  await f.pool.query("UPDATE mcp_events SET occurred_at=now()-interval '5 minutes' WHERE card_id=$1", [card]);
  await click();
  expect((await poll(status, { cursor: first.cursor })).events).toHaveLength(1);
});

test("a stale transition is recorded once per update without a relay or push key", async () => {
  const { human, start, poll } = await setup(9);
  const card = await start("Task");
  const { cursor } = await poll(stale);
  const age = () => f.pool.query("UPDATE cards SET updated_at=now()-interval '31 minutes' WHERE id=$1", [card]);
  await age();
  await Promise.all([recordStale(f.pool), recordStale(f.pool)]);
  await recordStale(f.pool);
  const first = await poll(stale, { cursor });
  expect((await f.board(human)).cards[0]).not.toHaveProperty("last_stale_event_for");
  expect(first.events).toMatchObject([{ data: { card_id: card } }]);
  await age();
  await recordStale(f.pool);
  expect((await poll(stale, { cursor: first.cursor })).events).toHaveLength(1);
});

test.each([["update", 13], ["ask", 14], ["set_status", 15]] as const)("%s preserves the stale revision before the first scan", async (tool, n) => {
  const { client, start, poll } = await setup(n);
  const workstream_id = await start("Task");
  const { cursor } = await poll(stale);
  await f.pool.query("UPDATE cards SET updated_at=now()-interval '30 minutes' WHERE id=$1", [workstream_id]);
  expect((await callSweepTool(client, "list_stale_cards")).stale_cards).toMatchObject([{ workstream_id }]);

  // Claiming an unnamed card must not change the owner of the old revision.
  const args = tool === "update" ? { workstream_id, name: "Agent", line: "Working" }
    : tool === "ask" ? question(workstream_id) : { workstream_id, status: "review" };
  expect((await call(client, tool, args)).result.id).toBeTruthy();
  await recordStale(f.pool);
  expect((await poll(stale, { cursor })).events).toMatchObject([
    { data: { card_id: workstream_id, status: "progress", owner: "Bot" } },
  ]);
});

test("removing a bot records its stale work before closing the cards", async () => {
  const { human, id, start } = await setup(16);
  const card = await start("Old");
  await start("Fresh");
  await f.pool.query("UPDATE cards SET updated_at=now()-interval '31 minutes' WHERE id=$1", [card]);
  expect((await f.api(human, "/bots/" + id)).status).toBe(200);
  expect((await f.pool.query("SELECT card_id,status FROM mcp_events WHERE bot_id=$1 AND name=$2", [id, stale])).rows)
    .toEqual([{ card_id: card, status: "progress" }]);
});

test("a full stale batch triggers a follow-up before the next minute", async () => {
  const { id, start } = await setup(10);
  const card = await start("Task");
  await f.pool.query(
    `INSERT INTO cards(workspace_id,kind,subject,status,bot_id,creator_kind,creator_name,updated_at)
     SELECT workspace_id,'thread','Stale','progress',bot_id,'bot','Bot',now()-interval '31 minutes'
     FROM cards CROSS JOIN generate_series(1,101) WHERE id=$1`, [card],
  );
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
  const server = await startServer({
    DATABASE_URL: database, PUBLIC_URL: f.base, PORT: 0, GITHUB_CLIENT_ID: "test", GITHUB_CLIENT_SECRET: "test",
    SIMA_COOKIE_KEY: Buffer.from("Fixed public SIMA test fixture: 0123456789 ABCDE").toString("base64"),
  });
  try {
    vi.advanceTimersByTime(60_000);
    await vi.waitFor(async () => {
      const events = await f.pool.query("SELECT DISTINCT card_id FROM mcp_events WHERE bot_id=$1 AND name=$2", [id, stale]);
      expect(events.rowCount).toBe(101);
    });
  } finally {
    vi.useRealTimers();
    await server.shutdown();
  }
});

test("maxAgeMs and cleanup signal gaps even when no history remains", async () => {
  const { start, request, poll, id } = await setup(6);
  const { cursor } = await poll(context);
  await request(await start("Old"));
  await f.pool.query("UPDATE mcp_events SET occurred_at=now()-interval '8 days' WHERE bot_id=$1", [id]);
  expect(await poll(context, { cursor, maxAgeMs: 1000 })).toMatchObject({ events: [], truncated: true });
  await cleanup(f.pool);
  const reset = await poll(context, { cursor });
  expect(reset).toMatchObject({ events: [], truncated: true });
  expect(await poll(context, { cursor: reset.cursor })).toMatchObject({ events: [], truncated: false });
  await request(await start("New"));
  expect((await poll(context, { cursor: reset.cursor })).events).toMatchObject([{ data: { title: "New" } }]);
});

test("a stream can open while a tool occupies the only ordinary request slot", async () => {
  const { token, start, id } = await setup(17);
  const db = await f.pool.connect();
  await db.query("BEGIN");
  const { rows: [{ pid }] } = await db.query("SELECT pg_backend_pid() AS pid FROM bots WHERE id=$1 FOR UPDATE", [id]);
  const pending = start("Pending");
  try {
    await vi.waitFor(async () => expect((await f.pool.query(
      "SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND $1=ANY(pg_blocking_pids(pid))", [pid],
    )).rowCount).toBe(1));
    const response = await send(token, "events/stream", { name: stale });
    await response.body!.cancel();
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
  } finally {
    await db.query("ROLLBACK");
    db.release();
    await pending;
  }
});

test("SSE confirms, replays, sends live events and heartbeats, and releases on abort and revocation", async () => {
  const { human, token, request, start, poll, id } = await setup(7);
  const { cursor } = await poll(context);
  await request(await start("Replay"));
  const abort = new AbortController();
  async function open() {
    const response = await send(token, "events/stream", { name: context, cursor, heartbeatMs: 1000 }, abort.signal);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = "";
    return async () => {
      while (!buffer.includes("\n\n")) {
        const chunk = await reader.read();
        if (chunk.done) throw Error("Stream closed");
        buffer += chunk.value;
      }
      const end = buffer.indexOf("\n\n");
      const frame = JSON.parse(buffer.slice(6, end));
      buffer = buffer.slice(end + 2);
      expect((frame.params ?? frame.result)._meta["io.modelcontextprotocol/subscriptionId"]).toBe(7);
      return frame;
    };
  }
  const next = await open();
  try {
    expect(await next()).toMatchObject({ method: "notifications/events/active", params: { cursor, heartbeatMs: 1000, truncated: false } });
    expect(await next()).toMatchObject({ method: "notifications/events/event", params: { data: { title: "Replay" } } });
    const blocked = await send(token, "events/stream", { name: context });
    expect((await blocked.json()).error.code).toBe(-32025);
    await request(await start("Live"));
    const live = await next();
    expect(live).toMatchObject({ method: "notifications/events/event", params: { data: { title: "Live" } } });
    expect(await next()).toMatchObject({ method: "notifications/events/heartbeat", params: { cursor: live.params.cursor } });
  } finally { abort.abort(); }
  await vi.waitFor(() => expect(f.events.subscriberCount).toBe(0));
  const response = await send(token, "events/stream", { name: context, cursor, maxAgeMs: 0 });
  const pending = response.text();
  await f.api(human, "/bots/" + id);
  const finish = await pending;
  expect(finish).toContain('"truncated":true');
  expect(finish).toContain("notifications/events/terminated");
  expect(finish).toContain("-32024");
  expect(finish).toContain('"resultType":"complete"');
});

test("a refreshed grant can resume a stream after the opening access token expires", async () => {
  const human = await f.human(8);
  const { client, client_id, tokens } = await f.bot(human);
  const card = (await call(client, "start_workstream", { subject: "Resume" })).result.id;
  const params = { name: context, heartbeatMs: 1000 };
  const response = await send(tokens.access_token, "events/stream", params);
  const refreshed = await f.refresh(client_id, tokens.refresh_token);
  expect(refreshed.status).toBe(200);
  const fresh = await refreshed.json();
  await f.pool.query("UPDATE oauth_tokens SET expires_at=now()-interval '1 minute' WHERE hash=$1", [hash(tokens.access_token)]);
  await cleanup(f.pool);
  expect((await f.api(human, "/cards/" + card + "/context-request")).status).toBe(200);
  const finish = await response.text();
  expect(finish).not.toContain("notifications/events/terminated");
  expect(finish).not.toContain("notifications/events/event");
  expect(finish).toContain('"resultType":"complete"');
  const { cursor } = JSON.parse(finish.split("\n\n")[0].slice(6)).params;
  const resumed = await send(fresh.access_token, "events/stream", { ...params, cursor });
  expect((await f.req("/revoke", {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id, token: fresh.refresh_token }),
  })).status).toBe(200);
  const revoked = await resumed.text();
  expect(revoked).toContain(card);
  expect(revoked).toContain("notifications/events/terminated");
  expect(revoked).toContain("-32024");
});
