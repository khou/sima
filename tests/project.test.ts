import { expect, test } from "vitest";
import { fixture, call, type Human } from "./helpers.js";

const f = fixture();
const invalidProjects = [
  ["a".repeat(41), "Too big"],
  ["", "Too small"],
  ["   ", "Too small"],
  ["a\0b", "Invalid input at project"],
];

async function boardHtml(h: Human) {
  const response = await f.req("/", { headers: { cookie: h.cookie } });
  expect(response.status).toBe(200);
  return response.text();
}

test("start stores a trimmed project and exposes it on the board", async () => {
  const h = await f.human(101);
  const { client } = await f.bot(h);
  const project = '<b>&"x';
  const { result } = await call(client, "start_workstream", {
    subject: "Labeled work", project: "  " + project + "  ",
  });
  expect((await f.pool.query("SELECT project FROM cards WHERE id=$1", [result.id])).rows[0])
    .toEqual({ project });
  const { result: unlabeled } = await call(client, "start_workstream", { subject: "Unlabeled work" });
  expect((await f.pool.query("SELECT project FROM cards WHERE id=$1", [unlabeled.id])).rows[0])
    .toEqual({ project: null });
  expect((await f.board(h)).cards).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: result.id, project }),
    expect.objectContaining({ id: unlabeled.id, project: null }),
  ]));
  const html = await boardHtml(h);
  expect(html).toContain('<article><p class="card-project">&lt;b&gt;&amp;&quot;x</p><div class="card-heading"><h3>Labeled work</h3>');
  const card = html.match(/<article><div class="card-heading"><h3>Unlabeled work<\/h3>.*?<\/article>/s)?.[0];
  expect(card).toBeTruthy();
  expect(card).not.toContain("card-project");
  await f.pool.query("UPDATE cards SET project='' WHERE id=$1", [unlabeled.id]);
  expect(await boardHtml(h)).toContain('<article><div class="card-heading"><h3>Unlabeled work</h3>');
});

test("update replaces the project when given and preserves it when omitted", async () => {
  const h = await f.human(102);
  const { client } = await f.bot(h);
  const { result } = await call(client, "start_workstream", { subject: "Work", project: "sima" });
  const workstream_id = result.id;
  const project = "a".repeat(40);
  const stored = async () => (await f.pool.query("SELECT project,live_line FROM cards WHERE id=$1", [workstream_id])).rows[0];
  await call(client, "update", { workstream_id, line: "New line", project: "  " + project + "  " });
  expect(await stored()).toEqual({ project, live_line: "New line" });
  await call(client, "update", { workstream_id, line: "Later line" });
  expect(await stored()).toEqual({ project, live_line: "Later line" });
});

test("invalid projects are rejected on start and update without changing cards", async () => {
  const h = await f.human(103);
  const { client } = await f.bot(h);
  const { result } = await call(client, "start_workstream", { subject: "Work", project: "sima" });
  const before = await f.board(h);
  for (const [project, message] of invalidProjects) {
    for (const [name, args] of [
      ["start_workstream", { subject: "Invalid project", project }],
      ["update", { workstream_id: result.id, line: "Invalid line", project }],
    ] as const) {
      const response = await client.callTool({ name, arguments: args });
      expect(response.isError).toBe(true);
      const text = (response.content as { text: string }[])[0].text;
      expect(text).toContain(message);
      expect(text).not.toContain("internal error");
    }
  }
  expect(await f.board(h)).toEqual(before);
});

test("discovery exposes project guidance only on the optional project fields and their tools", async () => {
  const h = await f.human(104);
  const { client } = await f.bot(h);
  const text = "Optional short project name, so cards show their project.";
  const { tools } = await client.listTools();
  for (const tool of tools) {
    if (tool.name === "start_workstream" || tool.name === "update") {
      expect(tool.description).toContain(text);
      expect(tool.inputSchema.properties).toHaveProperty("project");
      expect(tool.inputSchema.required ?? []).not.toContain("project");
      expect(tool.inputSchema.properties?.project).toMatchObject({ description: text });
    } else {
      expect(tool.description).not.toContain(text);
      expect(tool.description).not.toContain("project");
    }
  }
  const prompt = await client.getPrompt({ name: "sima_setup" });
  const content = prompt.messages[0].content;
  expect(content.type).toBe("text");
  const setupText = (await boardHtml(h)).match(/<code id="setup-text">.*?<\/code>/s)?.[0];
  for (const value of [
    client.getInstructions(),
    content.type === "text" ? content.text : undefined,
    setupText,
    (await call(client, "check_answers")).rules,
  ]) {
    expect(typeof value).toBe("string");
    expect(value).not.toContain("Optional short project name");
    expect(value).not.toContain("group by project");
  }
});
