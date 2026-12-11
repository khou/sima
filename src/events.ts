import pg from "pg";
import { logFailure } from "./log.js";
import type { Config } from "./config.js";
import { pgOptions } from "./db-ssl.js";

type Subscriber = { workspaceId: string; signal: () => void; end: () => void };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class BoardEvents {
  private subscribers = new Set<Subscriber>();
  private client?: pg.Client;
  private retry?: NodeJS.Timeout;
  private delay = 500;
  private closed = false;

  constructor(private databaseUrl: string, private sslMode?: Config["DATABASE_SSL"]) {}

  get subscriberCount() { return this.subscribers.size; }

  subscribe(workspaceId: string, signal: () => void, end = () => {}) {
    if (this.closed) {
      end();
      return () => {};
    }
    const subscriber = { workspaceId, signal, end };
    this.subscribers.add(subscriber);
    if (!this.client && !this.retry) void this.connect();
    return () => {
      this.subscribers.delete(subscriber);
      if (!this.subscribers.size && this.retry) {
        clearTimeout(this.retry);
        this.retry = undefined;
      }
    };
  }

  private async connect() {
    if (this.closed || !this.subscribers.size || this.client) return;
    const client = new pg.Client({
      ...pgOptions(this.databaseUrl, this.sslMode),
      application_name: "sima_board_listener",
      connectionTimeoutMillis: 5000,
      keepAlive: true,
    });
    this.client = client;
    const failed = (err: unknown) => {
      if (this.client !== client) return;
      this.client = undefined;
      logFailure(err, 500, undefined, undefined, "board_listener");
      void client.end().catch(() => {});
      if (this.closed || !this.subscribers.size) return;
      this.retry = setTimeout(() => {
        this.retry = undefined;
        void this.connect();
      }, this.delay).unref();
      this.delay = Math.min(this.delay * 2, 10000);
    };
    client.on("error", failed);
    client.on("end", () => failed(new Error("Board listener ended")));
    client.on("notification", ({ channel, payload }) => {
      if (this.client !== client || channel !== "sima_board" || !payload || !uuid.test(payload)) return;
      for (const subscriber of this.subscribers)
        if (subscriber.workspaceId === payload) subscriber.signal();
    });
    try {
      await client.connect();
      if (this.client !== client) return;
      await client.query("LISTEN sima_board");
      if (this.client !== client) return;
      this.delay = 500;
      // Cover changes between the initial board render and LISTEN, as well
      // as changes missed while reconnecting.
      for (const subscriber of this.subscribers) subscriber.signal();
    } catch (err) {
      failed(err);
    }
  }

  async close() {
    this.closed = true;
    clearTimeout(this.retry);
    this.retry = undefined;
    for (const subscriber of this.subscribers) subscriber.end();
    this.subscribers.clear();
    const client = this.client;
    this.client = undefined;
    await client?.end();
  }
}
