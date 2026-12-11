import { expect, test } from "vitest";
import { fixture } from "./helpers.js";

const f = fixture(undefined, { streamsPerWorkspace: 2, streamsTotal: 3 });

test("board streams enforce workspace and total limits and release slots on close", async () => {
  const a = await f.human(901);
  const b = await f.human(902);
  const streams: AbortController[] = [];
  async function connect(cookie: string, status = 200) {
    const abort = new AbortController();
    streams.push(abort);
    const response = await f.req("/api/board/events", {
      headers: { cookie }, signal: abort.signal,
    });
    expect(response.status).toBe(status);
    if (status === 429) {
      expect(response.headers.get("retry-after")).toBe("5");
      await response.text();
    } else {
      expect(response.headers.get("content-type")).toContain("text/event-stream");
    }
    return abort;
  }
  async function closeStreams() {
    for (const stream of streams) stream.abort();
    await expect.poll(() => f.events.subscriberCount).toBe(0);
    streams.length = 0;
  }
  try {
    const first = await connect(a.cookie);
    await connect(a.cookie);
    await connect(a.cookie, 429);
    await connect(b.cookie);
    await connect(b.cookie, 429);
    expect(f.events.subscriberCount).toBe(3);

    first.abort();
    await expect.poll(() => f.events.subscriberCount).toBe(2);
    await connect(a.cookie);
    await connect(b.cookie, 429);
    await closeStreams();

    await connect(a.cookie);
    await connect(a.cookie);
    await connect(b.cookie);
    await connect(b.cookie, 429);
  } finally {
    await closeStreams();
  }
});
