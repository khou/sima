import type { Request, Response } from "express";
import type pg from "pg";
import { z } from "zod";
import { hash } from "./db.js";
import type { BoardEvents } from "./events.js";
import { catalog, cursor, EventError, filters, position, readEvents, type Scope, type Selection } from "./event-log.js";
import { subscribe, unsubscribe } from "./event-webhooks.js";
import { logFailure } from "./log.js";
import { completeResult, isModern } from "./mcp-protocol.js";
import { pushKey } from "./push.js";

const base = z.strictObject({ _meta: z.object({}).optional() });
const named = base.extend({ name: z.string(), arguments: filters.default({}) });
const replay = named.extend({
  cursor: z.string().max(64).nullish(), maxAgeMs: z.int().nonnegative().optional(),
});
const destination = z.strictObject({ url: z.string(), mode: z.string().optional() });
const schemas = {
  "events/list": base.extend({ cursor: z.null().optional() }),
  "events/poll": replay.extend({ maxEvents: z.int().positive().optional() }),
  "events/stream": replay.extend({ heartbeatMs: z.int().positive().optional() }),
  "events/subscribe": replay.extend({
    delivery: destination.extend({ mode: z.string(), secret: z.string() }), ttlMs: z.int().nonnegative().nullish(),
  }),
  "events/unsubscribe": named.extend({ delivery: destination }),
};

function parse<T extends z.ZodType>(schema: T, params: unknown) {
  const parsed = schema.safeParse(params);
  if (!parsed.success) throw new EventError(-32602, "InvalidParams");
  return parsed.data;
}

export async function handleEventRequest(pool: pg.Pool, board: BoardEvents, req: Request, res: Response, serverId: string) {
  const { id, params = {} } = req.body;
  const method: string = req.body.method;
  const modern = isModern(req);
  const capabilities = params._meta?.["io.modelcontextprotocol/clientCapabilities"];
  const sep = modern && !!capabilities?.extensions?.["io.modelcontextprotocol/events"];
  const reply = (result: Record<string, unknown>) => {
    res.json({ jsonrpc: "2.0", id, result: modern ? completeResult(result) : result });
  };
  try {
    if (method === "events/list") {
      parse(schemas[method], params);
      const delivery = pushKey() ? ["webhook", "push", "poll"] : ["push", "poll"];
      return reply({ events: catalog.map(event => ({ ...event, delivery })) });
    }
    if (typeof params.name === "string" && !catalog.some(event => event.name === params.name))
      throw new EventError(-32023, "NotFound", { kind: "event" });
    const { workspace_id, bot_id } = req.auth!.extra as Scope;
    const scope = { workspace_id, bot_id, resource: req.auth!.resource!.href };
    const access = hash(req.auth!.token);
    if (method === "events/poll") {
      const p = parse(schemas[method], params);
      const page = await readEvents(pool, { ...scope, ...p }, position(p.cursor), Math.min(100, p.maxEvents ?? 50), p.maxAgeMs, access);
      return reply({
        events: page.events.map(e => e.occurrence), cursor: cursor(page.next),
        hasMore: page.hasMore, truncated: page.truncated, nextPollMs: 30_000,
      });
    }
    if (method === "events/stream") {
      const p = parse(schemas[method], params);
      return await stream(pool, board, res, id, { ...scope, ...p }, access, p);
    }
    const mode = params.delivery?.mode;
    if (typeof mode === "string" && mode !== "webhook")
      throw new EventError(-32026, "Unsupported", { feature: "deliveryMode" });
    const controller = new AbortController();
    res.once("close", () => controller.abort());
    if (method === "events/subscribe") {
      const p = parse(schemas[method], params);
      return reply(await subscribe(pool, { ...scope, ...p }, access, sep, serverId, controller.signal));
    }
    const p = parse(schemas["events/unsubscribe"], params);
    await unsubscribe(pool, { ...scope, ...p }, access, sep, controller.signal);
    reply({});
  } catch (err) {
    if (res.destroyed) return;
    if (!(err instanceof EventError)) logFailure(err, 500, req, res);
    const { code, message, data } = err instanceof EventError ? err : new EventError(-32603, "Internal error");
    // Verification can be shared, but the draft and SEP assign different callback error codes.
    res.json({ jsonrpc: "2.0", id, error: { code: !sep && code === -32027 ? -32015 : code, message, data } });
  }
}

async function stream(pool: pg.Pool, board: BoardEvents, res: Response, id: string | number, selection: Selection,
  access: string, params: z.infer<typeof schemas["events/stream"]>) {
  const heartbeatMs = Math.max(1000, Math.min(30_000, params.heartbeatMs ?? 30_000));
  const _meta = { "io.modelcontextprotocol/subscriptionId": id };
  const first = await readEvents(pool, selection, position(params.cursor), 50, params.maxAgeMs, access);
  if (res.destroyed) return;
  res.set({ "Content-Type": "text/event-stream", "X-Accel-Buffering": "no" });
  let after = first.start;
  let lastWrite = Date.now();
  let timer: NodeJS.Timeout;
  let busy = false, pending = false, closed = false;
  const notify = (type: string, data: object) => {
    lastWrite = Date.now();
    return res.write("data: " + JSON.stringify({
      jsonrpc: "2.0", method: "notifications/events/" + type, params: { ...data, _meta },
    }) + "\n\n");
  };
  const end = () => {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    res.end("data: " + JSON.stringify({ jsonrpc: "2.0", id, result: { resultType: "complete", _meta } }) + "\n\n");
  };
  // Coalesce notifications while reading. Resume a slow stream at the last
  // written event instead of buffering its entire backlog in memory.
  const wake = () => {
    pending = true;
    if (!busy && !closed && !res.writableNeedDrain) void pump();
  };
  async function nextPage() {
    try {
      return await readEvents(pool, selection, after, 50, undefined, access);
    } catch (err) {
      if (!(err instanceof EventError) || err.code !== -32024) throw err;
      // Cleanup can remove the opening token after refresh. A live grant
      // permits reconnection, but never delivery on the expired token.
      const grant = await pool.query(
        `SELECT 1 FROM oauth_tokens t JOIN bots b ON b.id=t.bot_id AND b.workspace_id=t.workspace_id
         WHERE t.grant_id=$1 AND t.workspace_id=$2 AND t.bot_id=$3 AND NOT b.removed
           AND NOT t.used AND t.expires_at>now() AND t.grant_expires_at>now() LIMIT 1`,
        [first.grantId, selection.workspace_id, selection.bot_id],
      );
      if (!grant.rowCount) throw err;
    }
  }
  async function pump(initial?: typeof first) {
    busy = true;
    pending = false;
    clearTimeout(timer);
    try {
      const page = initial ?? await nextPage();
      if (closed) return;
      if (!page) return end();
      if (initial || page.truncated) {
        after = page.start;
        if (!notify("active", { cursor: cursor(after), truncated: page.truncated, heartbeatMs })) return;
      }
      for (const event of page.events) {
        after = event.position;
        if (!notify("event", { ...event.occurrence, cursor: cursor(after) })) return;
      }
      after = page.next;
      if (Date.now() - lastWrite >= heartbeatMs) notify("heartbeat", { cursor: cursor(after) });
      pending ||= !!initial || page.hasMore;
    } catch (err) {
      if (closed) return;
      if (err instanceof EventError) {
        notify("terminated", { error: { code: err.code, message: err.message, data: err.data } });
        return end();
      }
      logFailure(err, 500, undefined, undefined, "events/stream");
      notify("error", { error: { code: -32603, message: "Internal error" } });
    } finally {
      busy = false;
      if (!closed) {
        if (res.writableNeedDrain) timer = setTimeout(() => res.destroy(), heartbeatMs * 3);
        else timer = setTimeout(wake, pending ? 0 : Math.max(1, lastWrite + heartbeatMs - Date.now()));
      }
    }
  }
  const release = board.subscribe(selection.workspace_id, wake, end);
  res.on("drain", wake);
  res.on("close", () => {
    closed = true;
    clearTimeout(timer);
    release();
  });
  if (!closed) await pump(first);
}
