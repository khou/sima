import { expect, test } from "vitest";
import { fixture, call, type Human } from "./helpers.js";

const f = fixture();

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
  const card = html.match(/<article><h3>Named work<\/h3>.*?<\/article>/s)?.[0];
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
  const card = (await boardHtml(h)).match(/<article><h3>Unnamed work<\/h3>.*?<\/article>/s)?.[0];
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
  for (const name of ["a".repeat(101), "", "   ", "a\0b"]) {
    const response = await client.callTool({
      name: "start_workstream",
      arguments: { subject: "Invalid name", name },
    });
    expect(response.isError).toBe(true);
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
  expect(client.getInstructions()).toContain(rule);
});
