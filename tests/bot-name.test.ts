import { expect, test } from "vitest";
import { fixture, call, type Human } from "./helpers.js";

const f = fixture();
const invalidNames = [
  ["a".repeat(101), "Too big"],
  ["", "Too small"],
  ["   ", "Too small"],
  ["a\0b", "Invalid input at name"],
];

async function boardHtml(h: Human) {
  const response = await f.req("/", { headers: { cookie: h.cookie } });
  expect(response.status).toBe(200);
  return response.text();
}

test("a named workstream shows the bot name instead of the client name", async () => {
  const h = await f.human(101);
  const { client } = await f.bot(h, "Cursor");
  const { result } = await call(client, "start_workstream", {
    subject: "Named work",
    name: "Director of Engineering",
  });
  const html = await boardHtml(h);
  const card = html.match(/<article><div class="card-heading"><h3>Named work<\/h3>.*?<\/article>/s)?.[0];
  expect(card).toContain('<span class="bot-name">Director of Engineering</span>');
  expect(card).toContain('aria-hidden="true">D</span>');
  expect(card).not.toContain("Cursor");
  expect(card).not.toContain("Creator:");
  expect(html).toContain('<span class="bot-name">Cursor</span>');
  expect((await f.pool.query("SELECT bot_name FROM cards WHERE id=$1", [result.id])).rows[0])
    .toEqual({ bot_name: "Director of Engineering" });
});

test("the board escapes the bot name and avatar letter", async () => {
  const h = await f.human(102);
  const { client } = await f.bot(h, "Cursor");
  await call(client, "start_workstream", { subject: "Escaped name", name: '<b>&"x' });
  const html = await boardHtml(h);
  expect(html).toContain('<span class="bot-name">&lt;b&gt;&amp;&quot;x</span>');
  expect(html).toContain('aria-hidden="true">&lt;</span>');
  expect(html).not.toContain('<b>&"x');
});

test("a workstream without a name shows the client name", async () => {
  const h = await f.human(103);
  const { client } = await f.bot(h, "Cursor");
  const { result } = await call(client, "start_workstream", { subject: "Unnamed work" });
  const card = (await boardHtml(h)).match(/<article><div class="card-heading"><h3>Unnamed work<\/h3>.*?<\/article>/s)?.[0];
  expect(card).toContain('<span class="bot-name">Cursor</span>');
  expect(card).not.toContain("Creator:");
  expect((await f.pool.query("SELECT bot_name FROM cards WHERE id=$1", [result.id])).rows[0])
    .toEqual({ bot_name: null });
});

test("bot names are trimmed and invalid names do not create cards", async () => {
  const h = await f.human(104);
  const { client } = await f.bot(h, "Cursor");
  const name = "a".repeat(100);
  const { result } = await call(client, "start_workstream", { subject: "Valid name", name: "  " + name + "  " });
  expect((await f.pool.query("SELECT bot_name FROM cards WHERE id=$1", [result.id])).rows[0])
    .toEqual({ bot_name: name });
  const before = await f.board(h);
  for (const [name, message] of invalidNames) {
    const response = await client.callTool({
      name: "start_workstream",
      arguments: { subject: "Invalid name", name },
    });
    expect(response.isError).toBe(true);
    const text = (response.content as { text: string }[])[0].text;
    expect(text).toContain(message);
    expect(text).not.toContain("internal error");
  }
  expect(await f.board(h)).toEqual(before);
});

test("discovery exposes the optional bot name and rule", async () => {
  const h = await f.human(105);
  const { client } = await f.bot(h, "Cursor");
  const rule = "Always pass your own bot name in name.";
  const { tools } = await client.listTools();
  const start = tools.find((tool) => tool.name === "start_workstream");
  expect(start?.inputSchema.properties).toHaveProperty("name");
  expect(start?.inputSchema.required ?? []).not.toContain("name");
  expect(start?.description).toContain(rule);
  const update = tools.find((tool) => tool.name === "update");
  expect(update?.inputSchema.properties).toHaveProperty("name");
  expect(update?.inputSchema.required ?? []).not.toContain("name");
  expect(update?.inputSchema.required).toContain("line");
  expect(update?.description).toContain(rule);
  expect(client.getInstructions()).toContain(rule);
});

test("update sets the name and live line on an existing owned workstream", async () => {
  const h = await f.human(106);
  const { client } = await f.bot(h, "Cursor");
  const { client: other } = await f.bot(h, "Other");
  const { result } = await call(client, "start_workstream", { subject: "Existing work" });
  const workstream_id = result.id;
  const cardHtml = async () => (await boardHtml(h)).match(/<article><div class="card-heading"><h3>Existing work<\/h3>.*?<\/article>/s)?.[0];
  const stored = async () => (await f.pool.query("SELECT * FROM cards WHERE id=$1", [workstream_id])).rows[0];
  expect(await cardHtml()).toContain('<span class="bot-name">Cursor</span>');
  const before = await stored();
  const denied = await call(other, "update", { workstream_id, line: "Wrong line", name: "Other" });
  expect(denied.error).toBe("not found");
  expect(await stored()).toEqual(before);

  await call(client, "update", { workstream_id, line: "New line", name: '  <b>&"x  ' });
  const card = await cardHtml();
  expect(card).toContain('<span class="bot-name">&lt;b&gt;&amp;&quot;x</span>');
  expect(card).toContain('aria-hidden="true">&lt;</span>');
  expect(card).toContain('<p class="live-line">New line</p>');
  expect(card).not.toContain('<b>&"x');
  expect(card).not.toContain("Creator:");
  const updated = await stored();
  expect(updated).toMatchObject({ bot_name: '<b>&"x', creator_name: '<b>&"x', status: before.status });
  for (const [name, message] of invalidNames) {
    const response = await client.callTool({
      name: "update",
      arguments: { workstream_id, line: "Invalid line", name },
    });
    expect(response.isError).toBe(true);
    const text = (response.content as { text: string }[])[0].text;
    expect(text).toContain(message);
    expect(text).not.toContain("internal error");
  }
  expect(await stored()).toEqual(updated);
  await call(client, "update", { workstream_id, line: "Later line" });
  expect(await stored()).toMatchObject({ bot_name: '<b>&"x', creator_name: '<b>&"x', live_line: "Later line" });

  await f.pool.query("UPDATE cards SET creator_kind='human',creator_name='Human' WHERE id=$1", [workstream_id]);
  await call(client, "update", { workstream_id, line: "Another line", name: "Renamed" });
  expect(await stored()).toMatchObject({ bot_name: '<b>&"x', creator_name: "Human", live_line: "Another line" });
});
