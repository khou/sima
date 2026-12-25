import { createHmac, randomBytes } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { createServer, request as httpRequest } from "node:http";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { EventsClientExtension } from "@modelcontextprotocol/client/ext/events";
import type pg from "pg";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cleanup, tx } from "../src/db.js";
import { startServer } from "../src/server.js";
import { call, fixture, database } from "./helpers.js";
import { deliverWebhooks } from "../src/event-webhooks.js";
import * as callbacks from "../src/event-callback.js";

const f = fixture();
const deliver = () => deliverWebhooks(f.pool, f.base);
const name = "card.context_requested";
const owner = "Agent";
const url = "https://receiver.example/events";
const secret = () => "whsec_" + randomBytes(32).toString("base64");
const key = randomBytes(32).toString("base64");
const mocks = vi.hoisted(() => ({ lookup: vi.fn(), request: vi.fn() }));
vi.mock("node:dns/promises", () => ({ lookup: mocks.lookup }));
vi.mock("node:https", () => ({ default: { request: mocks.request } }));

type Post = { headers: Record<string, string>; raw: string };
const posts: Post[] = [];
let status: number;
let echo: boolean;
beforeEach(() => {
  vi.stubEnv("SIMA_PUSH_KEY", key);
  posts.length = 0;
  status = 200;
  echo = true;
  mocks.lookup.mockResolvedValue([{ address: "8.8.8.8", family: 4 }]);
  mocks.request.mockImplementation((_url, { headers }, callback) => Object.assign(new EventEmitter(), {
    end(raw: string) {
      posts.push({ headers, raw });
      const response = Object.assign(new EventEmitter(), { statusCode: status, destroy() {} });
      callback(response);
      response.emit("data", Buffer.from(JSON.stringify({ challenge: echo ? JSON.parse(raw).challenge : "wrong" })));
      response.emit("end");
    },
  }));
});
afterEach(() => vi.unstubAllEnvs());

function signed({ headers, raw }: Post, id: string, ...secrets: string[]) {
  expect(headers["X-MCP-Subscription-Id"]).toBe(id);
  expect(headers["webhook-id"]).toMatch(/^[A-Za-z0-9_-]+$/);
  const timestamp = headers["webhook-timestamp"];
  expect(Math.abs(Date.now() / 1000 - Number(timestamp))).toBeLessThan(10);
  const signatures = headers["webhook-signature"].split(" ");
  expect(signatures).toHaveLength(secrets.length);
  for (const key of secrets) {
    const mac = createHmac("sha256", Buffer.from(key.slice(6), "base64"));
    expect(signatures).toContain("v1," + mac.update(headers["webhook-id"] + "." + timestamp + "." + raw).digest("base64"));
  }
  return JSON.parse(raw);
}

async function request(token: string, method: string, params: object, sep = false, signal?: AbortSignal) {
  const version = "2026-07-28";
  const _meta = sep ? {
    "io.modelcontextprotocol/protocolVersion": version,
    "io.modelcontextprotocol/clientCapabilities": { extensions: { "io.modelcontextprotocol/events": {} } },
  } : undefined;
  const fields = { name, _meta, ...params };
  const response = await f.req("/mcp", {
    method: "POST", signal,
    headers: {
      authorization: "Bearer " + token, accept: "application/json, text/event-stream", "content-type": "application/json",
      ...(sep ? { "MCP-Protocol-Version": version, "Mcp-Method": method, "Mcp-Name": fields.name } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: fields }),
  });
  if (method === "events/stream") {
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
    let frames = "";
    try {
      while (frames.split("\n\n").length < 3) {
        const chunk = await reader.read();
        if (chunk.done) throw new Error("Stream ended before replay");
        frames += chunk.value;
      }
      return JSON.parse(frames.split("\n\n")[1].slice(6));
    } finally { await reader.cancel(); }
  }
  return response.json();
}

async function setup(n: number) {
  const human = await f.human(n);
  const bot = await f.bot(human);
  const workstream_id = (await call(bot.client, "start_workstream", { subject: "Task", name: owner })).result.id;
  const args = { owner, workstream_id };
  const delivery = { mode: "webhook", url, secret: secret() };
  const subscribe = (params = {}) => request(bot.tokens.access_token, "events/subscribe", { arguments: args, delivery, ...params });
  const trigger = async () => {
    expect((await f.api(human, "/cards/" + workstream_id + "/context-request")).status).toBe(200);
  };
  return { human, bot, args, delivery, subscribe, trigger };
}

test("draft verification, canonical refresh, signed delivery, rotation and idempotent removal", async () => {
  const { human, bot, args, delivery, subscribe, trigger } = await setup(401);
  const { result } = await subscribe({ cursor: null });
  expect(result).toMatchObject({ id: expect.any(String), truncated: false, cursor: expect.any(String) });
  expect(Math.abs(Date.parse(result.refreshBefore) - Date.now() - 3_600_000)).toBeLessThan(5000);
  expect(signed(posts[0], result.id, delivery.secret)).toEqual({ type: "verification", challenge: expect.any(String) });
  const stored = (await f.pool.query("SELECT secret,url FROM mcp_subscriptions WHERE id=$1", [result.id])).rows[0];
  expect(stored.url.includes(delivery.url)).toBe(false);
  expect(stored.secret.includes(delivery.secret)).toBe(false);
  expect(stored.secret.includes(Buffer.from(delivery.secret.slice(6), "base64"))).toBe(false);
  const replacement = secret();
  const refreshed = await subscribe({
    arguments: { workstream_id: args.workstream_id, owner }, delivery: { ...delivery, secret: replacement },
    ttlMs: 1, cursor: result.cursor,
  });
  expect(refreshed.result.id).toBe(result.id);
  expect(Math.abs(Date.parse(refreshed.result.refreshBefore) - Date.now() - 60_000)).toBeLessThan(5000);
  const stop = { arguments: args, delivery: { mode: "webhook", url } };
  const other = await f.bot(human, "Other");
  await request(other.tokens.access_token, "events/unsubscribe", stop);
  await trigger();
  await deliver();
  expect(posts).toHaveLength(2);
  const event = signed(posts[1], result.id, replacement, delivery.secret);
  expect(event).toMatchObject({
    name, eventId: posts[1].headers["webhook-id"], cursor: expect.any(String),
    data: { owner, title: "Task", card_id: args.workstream_id, status: "progress" },
  });
  expect((await call(bot.client, "check_answers", { name: owner })).context_requests)
    .toEqual([{ workstream_id: args.workstream_id, subject: "Task" }]);
  await call(bot.client, "add_context", { workstream_id: args.workstream_id, text: "Details" });
  await trigger();
  for (let i = 0; i < 2; i++)
    expect((await request(bot.tokens.access_token, "events/unsubscribe", stop)).result).toEqual({});
  await deliver();
  expect(posts).toHaveLength(2);
});

test.each([false, true])("task and note events deliver only card metadata by webhook, poll and stream (SEP %s)", async sep => {
  const { human, bot, delivery } = await setup(sep ? 462 : 463);
  const rpc = (method: string, params: object) => request(bot.tokens.access_token, method, params, sep);
  const title = "Update the guide";
  let card: string | undefined;
  const page = async () => (await f.req("/", { headers: { cookie: human.cookie } })).text();
  expect(await page()).toContain("Agent reads new tasks on its next check.");
  for (const name of ["card.task_assigned", "card.message_added"]) {
    const selection = { name, arguments: { owner } };
    const { result } = await rpc("events/subscribe", { ...selection, delivery });
    expect(result).toMatchObject({ id: expect.any(String), cursor: expect.any(String) });
    posts.length = 0;
    if (name === "card.task_assigned") {
      expect(await page()).not.toContain("Agent reads new tasks on its next check.");
      const response = await f.api(human, "/tasks", { bot_id: bot.id, bot_name: owner, title, goal: "Private goal" });
      expect(response.status).toBe(200);
      card = (await response.json()).workstream_id;
    } else {
      expect((await f.api(human, "/cards/" + card + "/messages", { body: "Private note" })).status).toBe(200);
    }
    await deliver();
    expect(posts).toHaveLength(1);
    const event = signed(posts[0], result.id, delivery.secret);
    expect(posts[0].raw).not.toContain("Private");
    expect(event.name).toBe(name);
    expect(event.data).toEqual({
      workspace_id: expect.any(String), card_id: card, owner, title, status: "progress", kind: "workstream", at: expect.any(String),
    });
    const { cursor } = result;
    const { events } = (await rpc("events/poll", { ...selection, cursor })).result;
    expect(events).toMatchObject([{ name, data: event.data }]);
    expect(JSON.stringify(events)).not.toContain("Private");
    const frame = await request(bot.tokens.access_token, "events/stream", { ...selection, cursor }, sep, AbortSignal.timeout(3000));
    expect(frame).toMatchObject({ method: "notifications/events/event", params: events[0] });
    expect(JSON.stringify(frame)).not.toContain("Private");
    expect(event.eventId).toBe(sep ? events[0].eventId : posts[0].headers["webhook-id"]);
    expect((await rpc("events/poll", { name, cursor, arguments: { owner: "Other" } })).result.events).toEqual([]);
  }
});

test("invalid or unverified destinations cannot receive events", async () => {
  const { bot, args, delivery, subscribe, trigger } = await setup(402);
  vi.stubEnv("SIMA_PUSH_KEY", undefined);
  expect((await subscribe()).error.code).toBe(-32026);
  vi.stubEnv("SIMA_PUSH_KEY", key);
  expect((await subscribe({ delivery: { ...delivery, secret: "invalid" } })).error.code).toBe(-32602);
  expect((await subscribe({ delivery: { ...delivery, url: "https://[::1]/" } })).error.code).toBe(-32602);
  expect(posts).toHaveLength(0);
  echo = false;
  const error = { message: "CallbackEndpointError", data: { reason: "challenge_failed" } };
  expect((await subscribe()).error).toEqual({ code: -32015, ...error });
  const sep = await request(bot.tokens.access_token, "events/subscribe", { arguments: args, delivery }, true);
  expect(sep.error).toEqual({ code: -32027, ...error });
  await trigger();
  await deliver();
  expect(posts.map(post => JSON.parse(post.raw).type)).toEqual(["verification", "verification"]);
});

test("the same callback and owner name in two workspaces require separate verification and delivery", async () => {
  const a = await setup(405), b = await setup(406);
  const params = { arguments: { owner } };
  const first = (await a.subscribe(params)).result;
  const second = (await b.subscribe(params)).result;
  expect(first.id).not.toBe(second.id);
  expect(signed(posts[0], first.id, a.delivery.secret).type).toBe("verification");
  expect(signed(posts[1], second.id, b.delivery.secret).type).toBe("verification");
  await b.trigger();
  await deliver();
  expect(posts).toHaveLength(3);
  expect(signed(posts[2], second.id, b.delivery.secret).data.card_id).toBe(b.args.workstream_id);
});

test("expiry stops delivery, resubscription replays, and only retryable failures retain a pending event", async () => {
  const { bot, subscribe, trigger, delivery } = await setup(403);
  const { result } = await subscribe({ ttlMs: null });
  expect(Math.abs(Date.parse(result.refreshBefore) - Date.now() - 86_400_000)).toBeLessThan(5000);
  const capped = await subscribe({ ttlMs: 172_800_000 });
  expect(Math.abs(Date.parse(capped.result.refreshBefore) - Date.now() - 86_400_000)).toBeLessThan(5000);
  await f.pool.query("UPDATE mcp_subscriptions SET expires_at=now() WHERE id=$1", [result.id]);
  await trigger();
  await deliver();
  expect(posts).toHaveLength(1);
  // Cleanup can remove the expired row while its replacement waits.
  const { renewal } = await tx(f.pool, async db => {
    await db.query("SELECT id FROM bots WHERE id=$1 FOR UPDATE", [bot.id]);
    const renewal = subscribe({ cursor: result.cursor });
    await waitForBlocked(db);
    await cleanup(f.pool);
    return { renewal };
  });
  expect((await renewal).result?.id).toBe(result.id);
  status = 503;
  await Promise.all([deliver(), deliver()]);
  expect(posts).toHaveLength(2);
  await deliver();
  expect(posts).toHaveLength(2);
  status = 200;
  const pending = await subscribe({ cursor: result.cursor });
  expect(pending.result.cursor).toBe(result.cursor);
  const retry = async () => {
    await f.pool.query("UPDATE mcp_subscriptions SET next_attempt_at=now() WHERE id=$1", [result.id]);
    await deliver();
  };
  status = 413;
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 6000);
  try {
    await retry();
    signed(posts[2], result.id, delivery.secret);
    expect(posts[2].headers["webhook-timestamp"]).not.toBe(posts[1].headers["webhook-timestamp"]);
  } finally { clock.mockRestore(); }
  expect(posts[2].headers["webhook-id"]).toBe(posts[1].headers["webhook-id"]);
  expect(JSON.parse(posts[2].raw).eventId).toBe(JSON.parse(posts[1].raw).eventId);
  await retry();
  expect(posts).toHaveLength(3);
});

async function revoke(bot: Awaited<ReturnType<typeof f.bot>>) {
  const revoked = await f.req("/revoke", {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: bot.client_id, token: bot.tokens.refresh_token }),
  });
  expect(revoked.status).toBe(200);
}

test.each(["busy", "revoked"])("first termination beats a full batch of %s subscriptions before expiry", async batch => {
  const { bot, args, delivery, trigger } = await setup(batch === "busy" ? 429 : 440);
  const { result } = await request(bot.tokens.access_token, "events/subscribe", { arguments: args, delivery, ttlMs: 60_000 }, true);
  await trigger();
  status = 503;
  await deliver();
  status = 200;
  const busy = await setup(batch === "busy" ? 430 : 441);
  // Keep the backlog fixtures out of the other tests' per-host verification limit.
  for (let i = 0; i < 8; i++)
    expect((await busy.subscribe({ delivery: { ...busy.delivery, url: "https://busy.example/" + i } })).result.id).toBeTruthy();
  if (batch === "busy") await busy.trigger();
  else await revoke(busy.bot);
  await revoke(bot);
  const before = posts.length;
  await deliver();
  const notice = posts.slice(before).find(p => p.headers["X-MCP-Subscription-Id"] === result.id);
  await deliver();
  expect(notice).toBeDefined();
  expect(signed(notice!, result.id, delivery.secret).type).toBe("terminated");
});

test.each([200, 503])("SEP revocation retries only the termination notice until success or five attempts (retry %i)", async retryStatus => {
  const { bot, args, delivery, trigger } = await setup(retryStatus === 200 ? 404 : 417);
  const send = (method: string, delivery: object) =>
    request(bot.tokens.access_token, method, { arguments: args, delivery }, true);
  expect((await send("events/unsubscribe", { url })).error.code).toBe(-32023);
  const { result } = await send("events/subscribe", delivery);
  expect(result.resultType).toBe("complete");
  await trigger();
  status = 410;
  await deliver();
  const event = signed(posts[1], result.id, delivery.secret);
  expect(event.eventId).not.toBe(posts[1].headers["webhook-id"]);
  await f.pool.query("UPDATE mcp_subscriptions SET next_attempt_at=now() WHERE id=$1", [result.id]);
  await deliver();
  expect(posts).toHaveLength(2);
  await call(bot.client, "add_context", { workstream_id: args.workstream_id, text: "Details" });
  await trigger();
  status = 503;
  await deliver();
  expect(signed(posts[2], result.id, delivery.secret).name).toBe(name);
  // The first notice bypasses application backoff. Its own retries still wait.
  await revoke(bot);
  await deliver();
  expect(posts).toHaveLength(4);
  const notice = signed(posts[3], result.id, delivery.secret);
  expect(notice).toMatchObject({ type: "terminated", error: { code: -32024 } });
  await deliver();
  expect(posts).toHaveLength(4);
  await f.restartApp();
  status = retryStatus;
  for (let i = 0; i < 5; i++) {
    await f.pool.query("UPDATE mcp_subscriptions SET next_attempt_at=now() WHERE id=$1", [result.id]);
    await deliver();
  }
  expect(posts.slice(3)).toHaveLength(retryStatus === 200 ? 2 : 5);
  for (const post of posts.slice(4)) {
    expect(post.headers["webhook-id"]).toBe(posts[3].headers["webhook-id"]);
    expect(signed(post, result.id, delivery.secret)).toEqual(notice);
  }
  expect((await f.pool.query("SELECT 1 FROM mcp_subscriptions WHERE id=$1", [result.id])).rowCount).toBe(0);
});

async function pauseAtLookup() {
  let release!: () => void;
  mocks.lookup.mockClear().mockImplementationOnce(() => new Promise(resolve => {
    release = () => resolve([{ address: "8.8.8.8", family: 4 }]);
  }));
  const sending = deliver();
  await vi.waitFor(() => expect(mocks.lookup).toHaveBeenCalled());
  return () => {
    release();
    return sending;
  };
}

test.each([["before", 424], ["during", 446], ["after", 425]] as const)("reauthorization starts fresh %s the worker handles revocation", async (when, n) => {
  const { human, bot, args, delivery, trigger } = await setup(n);
  const subscribe = (token: string, secret: string) =>
    request(token, "events/subscribe", { arguments: args, delivery: { ...delivery, secret }, cursor: null }, when !== "during");
  const first = (await subscribe(bot.tokens.access_token, delivery.secret)).result;
  await trigger();
  await call(bot.client, "add_context", { workstream_id: args.workstream_id, text: "Details" });
  const resume = when === "before" ? await pauseAtLookup() : undefined;
  await revoke(bot);
  if (when === "after") {
    status = 503;
    await deliver();
    expect(signed(posts[1], first.id, delivery.secret).type).toBe("terminated");
    status = 200;
  }

  const exchange = await f.exchange(bot.client_id, await f.code(bot.client_id, human));
  expect(exchange.status).toBe(200);
  const { access_token } = await exchange.json();
  const head = (await request(access_token, "events/poll", { arguments: args, cursor: null }, true)).result;
  const replacement = secret();
  const verify = callbacks.verifyCallback;
  const verification = when === "during" && vi.spyOn(callbacks, "verifyCallback").mockImplementationOnce(async (...params) => {
    await verify(...params);
    await deliver();
    expect((await f.pool.query("SELECT 1 FROM mcp_subscriptions WHERE id=$1", [first.id])).rowCount).toBe(0);
  });
  const renewed = await subscribe(access_token, replacement).finally(() => { if (verification) verification.mockRestore(); });
  const start = posts.length;
  await resume?.();
  await deliver();
  expect(renewed.result).toMatchObject({ id: first.id, cursor: head.cursor, truncated: false });
  expect(posts).toHaveLength(start);

  await trigger();
  await deliver();
  expect(posts).toHaveLength(start + 1);
  expect(signed(posts[start], first.id, replacement).name).toBe(name);
});

async function waitForBlocked(db: pg.PoolClient) {
  const { rows: [{ pid }] } = await db.query("SELECT pg_backend_pid() AS pid");
  await vi.waitFor(async () => expect((await f.pool.query(
    "SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND $1=ANY(pg_blocking_pids(pid))", [pid],
  )).rowCount).toBe(1), { timeout: 3000 });
}

test("the official client's first subscribe after reauthorization survives termination of the old subscription", async () => {
  const { human, bot, args, delivery, trigger } = await setup(442);
  const first = (await request(bot.tokens.access_token, "events/subscribe", { arguments: args, delivery }, true)).result;
  await revoke(bot);
  const { access_token } = await (await f.exchange(bot.client_id, await f.code(bot.client_id, human))).json();
  const events = new EventsClientExtension({ webhook: { url } });
  const client = new Client({ name: "test", version: "1" }, { versionNegotiation: { mode: "auto" }, extensions: [events] });
  let attempts = 0;
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL("/mcp", f.base), {
      requestInit: { headers: { authorization: "Bearer " + access_token } },
      fetch: (input, init) => {
        if (new Headers(init?.headers).get("Mcp-Method") === "events/subscribe") attempts++;
        return fetch(input, init);
      },
    }));
    const { pending } = await tx(f.pool, async db => {
      await db.query("SELECT id FROM bots WHERE id=$1 FOR UPDATE", [bot.id]);
      const pending = events.subscribe({ name, arguments: args, delivery: "webhook" });
      await waitForBlocked(db);
      await deliver();
      expect(signed(posts.at(-1)!, first.id, delivery.secret).type).toBe("terminated");
      expect((await f.pool.query("SELECT 1 FROM mcp_subscriptions WHERE id=$1", [first.id])).rowCount).toBe(0);
      return { pending };
    });
    const subscription = await pending;
    expect(attempts).toBe(1);
    await trigger();
    await deliver();
    expect(posts.at(-1)!.headers["X-MCP-Subscription-Id"]).toBe(first.id);
    expect(JSON.parse(posts.at(-1)!.raw).data.card_id).toBe(args.workstream_id);
    await subscription.cancel();
  } finally { await client.close(); }
});

test.each(["replay", "cancel"])("a waiting draft subscription after expiry cleanup can %s", async action => {
  const cancel = action === "cancel";
  const { bot, args, delivery, subscribe, trigger } = await setup(cancel ? 444 : 443);
  const { result } = await subscribe();
  await trigger();
  const expire = () => f.pool.query("UPDATE mcp_subscriptions SET expires_at=clock_timestamp() WHERE id=$1", [result.id]);
  if (cancel) await expire();
  const { pending } = await tx(f.pool, async db => {
    await db.query("SELECT id FROM bots WHERE id=$1 FOR UPDATE", [bot.id]);
    const pending = subscribe({ cursor: result.cursor });
    await waitForBlocked(db);
    if (!cancel) await expire();
    await cleanup(f.pool);
    expect((await f.pool.query("SELECT 1 FROM mcp_subscriptions WHERE id=$1", [result.id])).rowCount).toBe(0);
    if (cancel) {
      const stopped = await request(bot.tokens.access_token, "events/unsubscribe", { arguments: args, delivery: { url } });
      expect(stopped.result).toEqual({});
    }
    return { pending };
  });
  const reply = await pending;
  await deliver();
  if (cancel) {
    expect(reply.error).toMatchObject({ code: -32023 });
    expect(posts).toHaveLength(1);
  } else {
    expect(reply.result).toMatchObject({ id: result.id, cursor: result.cursor });
    expect(signed(posts[1], result.id, delivery.secret).data.card_id).toBe(args.workstream_id);
  }
});

test("a refresh waiting for revocation cannot recreate the subscription with the revoked token", async () => {
  const { bot, subscribe } = await setup(428);
  expect((await subscribe()).result.id).toBeTruthy();
  const { pending } = await tx(f.pool, async db => {
    // Hold the same bot lock as /revoke until the refresh is waiting for it.
    await db.query("SELECT id FROM bots WHERE id=$1 FOR UPDATE", [bot.id]);
    await db.query("DELETE FROM oauth_tokens WHERE bot_id=$1", [bot.id]);
    const pending = subscribe();
    await waitForBlocked(db);
    return { pending };
  });
  expect((await pending).error).toMatchObject({ code: -32024 });
});

test.each(["live", "cleaned up"])("official client cancellation stops a queued refresh (%s)", async state => {
  const { bot, args, trigger } = await setup(state === "live" ? 431 : 449);
  const events = new EventsClientExtension({ webhook: { url } });
  const client = new Client({ name: "test", version: "1" }, { versionNegotiation: { mode: "auto" }, extensions: [events] });
  const count = async () => (await f.pool.query("SELECT 1 FROM mcp_subscriptions WHERE bot_id=$1", [bot.id])).rowCount;
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL("/mcp", f.base), {
      requestInit: { headers: { authorization: "Bearer " + bot.tokens.access_token } },
      fetch: async (input, init) => {
        // A proxy can keep the request open after the client aborts it.
        const response = await fetch(input, state === "live" ? init : { ...init, signal: null });
        if (new Headers(init?.headers).get("Mcp-Method") !== "events/subscribe") return response;
        // Shorten only the client's refresh schedule. The server still grants an hour.
        const body = await response.json();
        if (body.result) body.result.refreshBefore = new Date(Date.now() + 1000).toISOString();
        return Response.json(body);
      },
    }));
    const subscription = await events.subscribe({ name, arguments: args, delivery: "webhook" });
    const lock = "SELECT id FROM bots WHERE id=$1 FOR UPDATE";
    await tx(f.pool, async db => {
      await db.query(lock, [bot.id]);
      await waitForBlocked(db);
      if (state === "cleaned up") {
        await f.pool.query("UPDATE mcp_subscriptions SET expires_at=now() WHERE bot_id=$1", [bot.id]);
        await cleanup(f.pool);
      }
      await subscription.cancel();
      expect(await count()).toBe(0);
    });
    await f.pool.query(lock, [bot.id]); // Wait for the queued refresh to finish.
    const before = posts.length;
    await trigger();
    await deliver();
    expect(await count()).toBe(0);
    expect(posts).toHaveLength(before);
  } finally { await client.close(); }
});

test("an aborted first subscription never writes even without an unsubscribe", async () => {
  const { bot, args, delivery, trigger } = await setup(432);
  const lock = "SELECT id FROM bots WHERE id=$1 FOR UPDATE";
  await tx(f.pool, async db => {
    await db.query(lock, [bot.id]);
    const controller = new AbortController();
    const pending = request(bot.tokens.access_token, "events/subscribe", { arguments: args, delivery }, true, controller.signal);
    await waitForBlocked(db);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    await trigger();
  });
  await f.pool.query(lock, [bot.id]);
  expect((await f.pool.query("SELECT 1 FROM mcp_subscriptions WHERE bot_id=$1", [bot.id])).rowCount).toBe(0);
});

test("a successful draft unsubscribe cannot leave a concurrent first insert active", async () => {
  const { bot, args, subscribe, trigger } = await setup(447);
  const { pending, stopped } = await tx(f.pool, async db => {
    // Pause the first subscribe after it found no row, before it can insert one.
    await db.query("LOCK TABLE mcp_event_heads IN ACCESS EXCLUSIVE MODE");
    const pending = subscribe();
    await waitForBlocked(db);
    let finished = false;
    const stopped = request(bot.tokens.access_token, "events/unsubscribe", { arguments: args, delivery: { url } })
      .finally(() => { finished = true; });
    // Release the insert once unsubscribe has either finished or queued behind it.
    await vi.waitFor(async () => {
      const waiting = await f.pool.query(
        "SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND cardinality(pg_blocking_pids(pid))>0",
      );
      expect(finished || waiting.rowCount === 2).toBe(true);
    });
    return { pending, stopped };
  });
  expect((await pending).result?.id).toBeTruthy();
  expect((await stopped).result).toEqual({});
  expect((await f.pool.query("SELECT 1 FROM mcp_subscriptions WHERE bot_id=$1", [bot.id])).rowCount).toBe(0);
  await trigger();
  await deliver();
  expect(posts).toHaveLength(1);
});

test("unsubscribe wins over an open refresh and a later intentional subscription can start", async () => {
  const { bot, args, subscribe, delivery, trigger } = await setup(433);
  const { result } = await subscribe();
  const { pending } = await tx(f.pool, async db => {
    await db.query("SELECT id FROM bots WHERE id=$1 FOR UPDATE", [bot.id]);
    const pending = subscribe();
    await waitForBlocked(db);
    const stopped = await request(bot.tokens.access_token, "events/unsubscribe", { arguments: args, delivery: { url } }, true);
    expect(stopped.result.resultType).toBe("complete");
    return { pending };
  });
  expect((await pending).error).toMatchObject({ code: -32023 });
  const replacement = secret();
  expect((await subscribe({ delivery: { ...delivery, secret: replacement } })).result.id).toBe(result.id);
  await trigger();
  await deliver();
  expect(signed(posts.at(-1)!, result.id, replacement).name).toBe(name);
});

async function overlapVerification<T>(delayed: () => Promise<T>, finishFirst: () => Promise<void>) {
  const verify = callbacks.verifyCallback;
  const verification = vi.spyOn(callbacks, "verifyCallback").mockImplementationOnce(async (...params) => {
    await verify(...params);
    await finishFirst();
  });
  try { return await delayed(); }
  finally { verification.mockRestore(); }
}

test.each([["unsubscribe", 439], ["expiry", 445], ["cleanup", 450], ["live rotation", 451]] as const)(
  "delayed verification cannot rotate a replacement key after %s", async (removal, n) => {
    const { bot, args, subscribe, delivery, trigger } = await setup(n);
    const { result } = await subscribe();
    if (removal === "expiry" || removal === "cleanup")
      await f.pool.query("UPDATE mcp_subscriptions SET expires_at=now() WHERE id=$1", [result.id]);
    if (removal === "cleanup") await cleanup(f.pool);
    const replacement = secret();
    const delayed = await overlapVerification(subscribe, async () => {
      if (removal === "unsubscribe")
        await request(bot.tokens.access_token, "events/unsubscribe", { arguments: args, delivery: { url } }, true);
      expect((await subscribe({ delivery: { ...delivery, secret: replacement } })).result.id).toBe(result.id);
    });
    expect(delayed.error).toMatchObject({ code: -32023 });
    if (removal === "live rotation") await f.pool.query("UPDATE mcp_subscriptions SET rotate_until=now() WHERE id=$1", [result.id]);
    await trigger();
    await deliver();
    expect(signed(posts.at(-1)!, result.id, replacement).name).toBe(name);
  },
);

test("a matching secret alone does not make an overlapping refresh equivalent", async () => {
  const { human, bot, args, subscribe, delivery } = await setup(460);
  const first = (await subscribe()).result;
  const { access_token } = await (await f.exchange(bot.client_id, await f.code(bot.client_id, human))).json();
  const params = { arguments: args, delivery, cursor: first.cursor };
  for (const [change, token, sep] of [
    [{ ttlMs: 60_000 }, bot.tokens.access_token, false],
    [{ maxAgeMs: 0 }, bot.tokens.access_token, false],
    [{ cursor: null }, bot.tokens.access_token, false],
    [{}, bot.tokens.access_token, true],
    [{}, access_token, false],
  ] as const) {
    const delayed = await overlapVerification(() => subscribe(params), async () => {
      const accepted = await request(token, "events/subscribe", { ...params, ...change }, sep);
      expect(accepted.result.id).toBe(first.id);
    });
    expect(delayed.error).toMatchObject({ code: -32023 });
  }
});

test.each([["expired", 452], ["cleaned", 453], ["live", 454]] as const)(
  "an identical overlapping renewal keeps the accepted replay and expiry (%s)", async (state, n) => {
    const { bot, args, subscribe, delivery, trigger } = await setup(n);
    const { result } = await subscribe();
    await trigger();
    await call(bot.client, "add_context", { workstream_id: args.workstream_id, text: "Details" });
    const head = (await request(bot.tokens.access_token, "events/poll", { arguments: args })).result;
    if (state !== "live") await f.pool.query("UPDATE mcp_subscriptions SET expires_at=now() WHERE id=$1", [result.id]);
    if (state === "cleaned") await cleanup(f.pool);
    const renew = () => subscribe({ cursor: result.cursor, maxAgeMs: 0 });
    let accepted;
    const retry = await overlapVerification(renew, async () => {
      await f.restartApp();
      accepted = (await renew()).result;
      await trigger();
    });
    expect(accepted).toMatchObject({ id: result.id, cursor: head.cursor, truncated: true });
    expect(retry.result).toEqual(accepted);
    await Promise.all([deliver(), deliver()]);
    expect(posts).toHaveLength(2);
    expect(signed(posts[1], result.id, delivery.secret).name).toBe(name);
  },
);

test.each([false, true])("unsubscribe stops retries for an ended subscription (SEP %s)", async sep => {
  const { human, bot, args, delivery } = await setup(sep ? 455 : 456);
  const { result } = await request(bot.tokens.access_token, "events/subscribe", { arguments: args, delivery }, true);
  await revoke(bot);
  status = 503;
  await deliver();
  expect(signed(posts[1], result.id, delivery.secret).type).toBe("terminated");
  const { access_token } = await (await f.exchange(bot.client_id, await f.code(bot.client_id, human))).json();
  const stopped = await request(access_token, "events/unsubscribe", { arguments: args, delivery: { url } }, sep);
  if (sep) expect(stopped.error).toMatchObject({ code: -32023, data: { kind: "subscription" } });
  else expect(stopped.result).toEqual({});
  status = 200;
  await f.pool.query("UPDATE mcp_subscriptions SET next_attempt_at=now() WHERE id=$1", [result.id]);
  await deliver();
  expect(posts).toHaveLength(2);
});

test.each(["subscription", "cancellation"])("unsubscribe rechecks the caller after a %s lock wait", async lock => {
  const { human, bot, args, subscribe, trigger, delivery } = await setup(lock === "subscription" ? 434 : 457);
  const { result } = await subscribe();
  const tokens = await (await f.exchange(bot.client_id, await f.code(bot.client_id, human))).json();
  const { pending } = await tx(f.pool, async db => {
    if (lock === "subscription") await db.query("SELECT id FROM mcp_subscriptions WHERE id=$1 FOR UPDATE", [result.id]);
    else await db.query("LOCK TABLE mcp_webhook_cancellations IN SHARE MODE");
    const pending = request(tokens.access_token, "events/unsubscribe", { arguments: args, delivery: { url } }, true);
    await waitForBlocked(db);
    await revoke({ ...bot, tokens });
    return { pending };
  });
  expect((await pending).error).toMatchObject({ code: -32024 });
  await trigger();
  await deliver();
  expect(signed(posts.at(-1)!, result.id, delivery.secret).name).toBe(name);
});

test.each(["insert", "refresh"])("access token expiry during the final %s rolls back the subscription change", async action => {
  const { bot, subscribe, trigger, delivery } = await setup(action === "insert" ? 458 : 459);
  const existing = action === "refresh" && (await subscribe()).result;
  const { pending } = await tx(f.pool, async db => {
    await db.query("LOCK TABLE mcp_subscriptions IN SHARE MODE");
    const pending = subscribe({ delivery: { ...delivery, secret: secret() } });
    await waitForBlocked(db);
    await f.pool.query("UPDATE oauth_tokens SET expires_at=now() WHERE bot_id=$1 AND kind='access'", [bot.id]);
    return { pending };
  });
  expect((await pending).error).toMatchObject({ code: -32024 });
  await trigger();
  await deliver();
  if (existing) expect(signed(posts[1], existing.id, delivery.secret).name).toBe(name);
  else expect(posts).toHaveLength(1);
});

test.each([["bot", 435], ["subscription", 436], ["event log", 448], ["already expired", 437]] as const)(
  "replacement after grant expiry starts fresh (%s)", async (lock, n) => {
    const { human, bot, args, delivery, subscribe, trigger } = await setup(n);
    const first = (await subscribe()).result;
    await trigger();
    status = 503;
    await deliver();
    status = 200;
    await call(bot.client, "add_context", { workstream_id: args.workstream_id, text: "Details" });
    const { access_token } = await (await f.exchange(bot.client_id, await f.code(bot.client_id, human))).json();
    const head = (await request(access_token, "events/poll", { arguments: args })).result;
    const replacement = secret();
    const { pending } = await tx(f.pool, async db => {
      if (lock === "bot") await db.query("SELECT id FROM bots WHERE id=$1 FOR UPDATE", [bot.id]);
      if (lock === "subscription") await db.query("SELECT id FROM mcp_subscriptions WHERE id=$1 FOR UPDATE", [first.id]);
      if (lock === "event log") await db.query("LOCK TABLE mcp_event_heads IN ACCESS EXCLUSIVE MODE");
      const grant = "grant_id=(SELECT grant_id FROM mcp_subscriptions WHERE id=$1)";
      // Exercise both expiry checks independently. A grant can have multiple tokens.
      const expiry = lock === "bot" ? "expires_at" : "grant_expires_at";
      await f.pool.query(
        `UPDATE oauth_tokens SET ${expiry}=now()+$2*interval '1 millisecond' WHERE ${grant}`,
        [first.id, lock === "already expired" ? -1 : 500],
      );
      const pending = request(access_token, "events/subscribe", {
        arguments: args, delivery: { ...delivery, secret: replacement }, cursor: null,
      });
      if (lock !== "already expired") {
        await waitForBlocked(db);
        const valid = async () => (await f.pool.query(
          `SELECT 1 FROM oauth_tokens WHERE ${grant} AND ${expiry}>clock_timestamp()`, [first.id],
        )).rowCount;
        expect(await valid()).toBeGreaterThan(0);
        await vi.waitFor(async () => expect(await valid()).toBe(0));
      }
      return { pending };
    });
    expect((await pending).result).toMatchObject({ id: first.id, cursor: head.cursor, truncated: false });
    const before = posts.length;
    await deliver();
    expect(posts).toHaveLength(before);
    await trigger();
    await deliver();
    expect(posts).toHaveLength(before + 1);
    expect(signed(posts[before], first.id, replacement).name).toBe(name);
  },
);

test("restart applies maxAgeMs at the time of replay after the bot lock clears", async () => {
  const { bot, args, subscribe, trigger } = await setup(438);
  const { result } = await subscribe();
  await f.restartApp();
  const { pending } = await tx(f.pool, async db => {
    await db.query("SELECT id FROM bots WHERE id=$1 FOR UPDATE", [bot.id]);
    const pending = subscribe({ cursor: result.cursor, maxAgeMs: 0 });
    await waitForBlocked(db);
    await trigger();
    return { pending };
  });
  const head = (await request(bot.tokens.access_token, "events/poll", { arguments: args })).result;
  expect((await pending).result).toMatchObject({ cursor: head.cursor, truncated: true });
  const before = posts.length;
  await deliver();
  expect(posts).toHaveLength(before);
});

test.each(["unsubscribe", "rotate"])("%s during DNS lookup takes effect before the POST", async action => {
  const { bot, args, subscribe, trigger, delivery } = await setup(action === "unsubscribe" ? 407 : 411);
  const { result } = await subscribe();
  await trigger();
  const resume = await pauseAtLookup();
  const replacement = secret();
  if (action === "unsubscribe")
    await request(bot.tokens.access_token, "events/unsubscribe", { arguments: args, delivery: { url } });
  else
    expect((await subscribe({ delivery: { ...delivery, secret: replacement } })).result.id).toBe(result.id);
  await resume();
  if (action === "unsubscribe") expect(posts).toHaveLength(1);
  else expect(signed(posts[1], result.id, replacement, delivery.secret).name).toBe(name);
});

test("a worker on a different origin cannot deliver or consume queued work", async () => {
  const { subscribe, trigger, delivery } = await setup(412);
  const { result } = await subscribe();
  await trigger();
  await deliverWebhooks(f.pool, "http://localhost");
  expect(posts).toHaveLength(1);
  await deliver();
  expect(signed(posts[1], result.id, delivery.secret).name).toBe(name);
});

test("a restarted worker resumes queued work and delivers the next workspace after HTTP 101", async () => {
  const { args, subscribe, trigger } = await setup(408);
  const { result } = await subscribe();
  const next = await setup(423);
  const second = (await next.subscribe()).result;
  await trigger();
  // Exercise Node's real upgrade and close events on the first delivery.
  const receiver = createServer((_req, res) => {
    res.writeHead(101, { Connection: "Upgrade", Upgrade: "websocket" }).end();
  });
  await new Promise<void>(resolve => receiver.listen(0, "127.0.0.1", resolve));
  const port = (receiver.address() as { port: number }).port;
  mocks.request.mockImplementationOnce((_url, options, callback) =>
    httpRequest("http://127.0.0.1:" + port, options, callback));
  const server = await startServer({
    DATABASE_URL: database, PUBLIC_URL: f.base, PORT: 0,
    GITHUB_CLIENT_ID: "test", GITHUB_CLIENT_SECRET: "test", SIMA_COOKIE_KEY: randomBytes(48).toString("base64"),
    SIMA_PUSH_KEY: key,
  });
  try {
    await once(receiver, "request", { signal: AbortSignal.timeout(3000) });
    await next.trigger();
    await vi.waitFor(() => expect(posts).toHaveLength(3), { timeout: 3000 });
    expect(signed(posts[2], second.id, next.delivery.secret).data.card_id).toBe(next.args.workstream_id);
  } finally {
    receiver.close();
    await server.shutdown();
  }
  await f.pool.query("UPDATE mcp_subscriptions SET next_attempt_at=now() WHERE id=$1", [result.id]);
  await deliver();
  expect(posts[3].headers["X-MCP-Subscription-Id"]).toBe(result.id);
  expect(JSON.parse(posts[3].raw).data.card_id).toBe(args.workstream_id);
});

test.each(["refresh", "overlapping retry"])("a draft %s reports a missed event after the worker advances", async mode => {
  const { bot, subscribe, trigger } = await setup(mode === "refresh" ? 409 : 461);
  const { result } = await subscribe();
  await trigger();
  const renew = () => subscribe({ cursor: result.cursor });
  async function discard() {
    await f.pool.query("UPDATE mcp_events SET occurred_at=now()-interval '8 days' WHERE bot_id=$1", [bot.id]);
    await cleanup(f.pool);
    await deliver();
  }
  if (mode === "refresh") await discard();
  const { result: refresh } = mode === "refresh" ? await renew() : await overlapVerification(renew, async () => {
    expect((await renew()).result.truncated).toBe(false);
    await discard();
  });
  expect(posts).toHaveLength(1);
  expect(refresh.truncated).toBe(true);
  expect((await subscribe({ cursor: refresh.cursor })).result.truncated).toBe(false);
});

test.each(["restart", "live refresh"])("after five failures, %s replays from the saved cursor with stable IDs", async mode => {
  const { bot, args, delivery, subscribe, trigger } = await setup(mode === "restart" ? 410 : 416);
  const { result } = await subscribe();
  await trigger();
  status = 503;
  for (let i = 0; i < 6; i++) {
    await f.pool.query("UPDATE mcp_subscriptions SET next_attempt_at=now() WHERE id=$1", [result.id]);
    await deliver();
  }
  expect(posts).toHaveLength(6);
  expect(new Set(posts.slice(1).map(p => p.headers["webhook-id"])).size).toBe(1);
  status = 200;
  await call(bot.client, "add_context", { workstream_id: args.workstream_id, text: "Details" });
  await trigger();
  await deliver();
  expect(posts).toHaveLength(7);
  expect(posts[6].headers["webhook-id"]).not.toBe(posts[1].headers["webhook-id"]);

  if (mode === "restart") await f.restartApp();
  const refresh = await subscribe({ cursor: result.cursor });
  expect(refresh.result).toMatchObject({ id: result.id, cursor: result.cursor, truncated: false });
  const firstReplay = posts.length;
  await deliver();
  expect(signed(posts[firstReplay], result.id, delivery.secret)).toEqual(JSON.parse(posts[1].raw));
  expect(posts[firstReplay].headers["webhook-id"]).toBe(posts[1].headers["webhook-id"]);
  await deliver();
  expect(posts[firstReplay + 1].headers["webhook-id"]).toBe(posts[6].headers["webhook-id"]);
});

test.each([null, undefined])("cursor %s keeps pending work on a live refresh and starts now on restart", async cursor => {
  const { bot, args, subscribe, trigger } = await setup(cursor === null ? 426 : 427);
  const { result } = await subscribe();
  await trigger();
  const head = (await request(bot.tokens.access_token, "events/poll", { arguments: args })).result;
  expect(head.cursor).not.toBe(result.cursor);
  expect((await subscribe({ cursor })).result.cursor).toBe(result.cursor);

  await f.restartApp();
  expect((await subscribe({ cursor })).result).toMatchObject({ id: result.id, cursor: head.cursor, truncated: false });
  await deliver();
  expect(posts).toHaveLength(1);
});

test("a live refresh skips accepted events and a restart honors the replay age limit", async () => {
  const { subscribe, trigger } = await setup(414);
  const { result } = await subscribe();
  await trigger();
  await deliver();
  const accepted = JSON.parse(posts[1].raw).cursor;
  expect((await subscribe({ cursor: result.cursor })).result.cursor).toBe(accepted);
  await deliver();
  expect(posts).toHaveLength(2);

  await f.restartApp();
  const refresh = await subscribe({ cursor: result.cursor, maxAgeMs: 0 });
  expect(refresh.result).toMatchObject({ cursor: accepted, truncated: true });
  const before = posts.length;
  await deliver();
  expect(posts).toHaveLength(before);
});

test.each([false, true])("restart applies maxAgeMs when the receiver saved a cursor before the worker did (SEP %s)", async sep => {
  const { bot, args, delivery, trigger } = await setup(sep ? 418 : 419);
  const subscribe = (params = {}) => request(bot.tokens.access_token, "events/subscribe", { arguments: args, delivery, ...params }, sep);
  const { result } = await subscribe();
  await trigger();
  await deliver();
  const saved = JSON.parse(posts[1].raw).cursor;
  // Simulate a crash before the worker recorded the acknowledgement.
  await f.pool.query("UPDATE mcp_subscriptions SET position=0,lease=gen_random_uuid() WHERE id=$1", [result.id]);
  await call(bot.client, "add_context", { workstream_id: args.workstream_id, text: "Details" });
  await trigger();
  const latest = await request(bot.tokens.access_token, "events/poll", { arguments: args }, sep);
  await f.restartApp();
  const refresh = await subscribe({ cursor: saved, maxAgeMs: 0 });
  expect(refresh.result).toMatchObject({ id: result.id, cursor: latest.result.cursor, truncated: true });
  await deliver();
  expect(posts).toHaveLength(2);
});

test("a newer cursor cannot skip a pending webhook within the replay window", async () => {
  const { subscribe, trigger } = await setup(420);
  const { result } = await subscribe();
  await trigger();
  status = 503;
  await deliver();
  await f.restartApp();
  const refresh = await subscribe({ cursor: JSON.parse(posts[1].raw).cursor, maxAgeMs: 60_000 });
  expect(refresh.result).toMatchObject({ cursor: result.cursor, truncated: false });
  status = 200;
  await f.pool.query("UPDATE mcp_subscriptions SET next_attempt_at=now() WHERE id=$1", [result.id]);
  await deliver();
  expect(posts[2].headers["webhook-id"]).toBe(posts[1].headers["webhook-id"]);
});

test("refresh selects the webhook profile again for the same subscription", async () => {
  const { bot, args, delivery, subscribe, trigger } = await setup(415);
  const { result } = await subscribe();
  const sep = await request(bot.tokens.access_token, "events/subscribe", { arguments: args, delivery }, true);
  expect(sep.result.id).toBe(result.id);
  await trigger();
  await deliver();
  const event = signed(posts[1], result.id, delivery.secret);
  expect(event.eventId).not.toBe(posts[1].headers["webhook-id"]);

  expect((await subscribe({ cursor: event.cursor })).result.id).toBe(result.id);
  await call(bot.client, "add_context", { workstream_id: args.workstream_id, text: "Details" });
  await trigger();
  await deliver();
  expect(signed(posts[2], result.id, delivery.secret).eventId).toBe(posts[2].headers["webhook-id"]);
});

test("a replacement event gets its own retries when cleanup drops a pending event", async () => {
  const { bot, args, subscribe, trigger } = await setup(413);
  const { result } = await subscribe();
  await trigger();
  status = 503;
  const retry = async () => {
    await f.pool.query("UPDATE mcp_subscriptions SET next_attempt_at=now() WHERE id=$1", [result.id]);
    await deliver();
  };
  for (let i = 0; i < 4; i++) await retry();
  await f.pool.query("UPDATE mcp_events SET occurred_at=now()-interval '8 days' WHERE bot_id=$1", [bot.id]);
  await cleanup(f.pool);
  await call(bot.client, "add_context", { workstream_id: args.workstream_id, text: "Details" });
  await trigger();
  await retry();
  status = 200;
  await retry();
  expect(posts).toHaveLength(7);
  expect(posts[5].headers["webhook-id"]).not.toBe(posts[4].headers["webhook-id"]);
  expect(posts[6].headers["webhook-id"]).toBe(posts[5].headers["webhook-id"]);
});
