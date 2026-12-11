import { expect, test } from "vitest";
import { fixture, call, question } from "./helpers.js";

const f = fixture();
const inputColumn = (html: string) =>
  html.match(/<section class="board-column column-input">[\s\S]*?<\/section>/)?.[0];

test("input shows the need and delivers the owner's answer twice", async () => {
  const h = await f.human(40), { client: c } = await f.bot(h);
  const workstream_id = (await call(c, "start_workstream", { subject: "Work" })).result.id;
  const need = "Approve the draft.";
  const q = (await call(c, "set_status", { workstream_id, status: "input", need })).result.id;
  expect((await f.board(h)).cards[0]).toMatchObject({
    id: workstream_id, status: "input", question_id: q, question: need, options: ["Done"], context: "",
  });
  const html = await (await f.req("/", { headers: { cookie: h.cookie } })).text();
  const column = inputColumn(html);
  expect(column).toContain("Needs your input");
  expect(column).toContain(need);
  expect(column).toContain('<button name="answer" value="Done">Done</button>');
  expect(column).toContain('aria-label="Your answer"');
  expect((await f.api(h, "/questions/" + q + "/answer", { answer: "Done" })).status).toBe(200);
  expect((await f.board(h)).cards[0]).toMatchObject({ status: "progress", question_id: null });
  const answers = (await call(c, "check_answers")).unread_answers;
  expect(answers).toEqual([expect.objectContaining({ id: q, card_id: workstream_id, question: need, answer: "Done" })]);
  expect((await call(c, "check_answers")).unread_answers).toEqual(answers);
  expect((await call(c, "check_answers")).unread_answers).toEqual([]);
});

test("need is required only for input", async () => {
  const h = await f.human(41), { client: c } = await f.bot(h);
  const workstream_id = (await call(c, "start_workstream", { subject: "Work" })).result.id;
  const before = await f.board(h);
  expect((await call(c, "set_status", { workstream_id, status: "input" })).error).toBe("need required");
  for (const status of ["progress", "review", "done"]) {
    expect((await call(c, "set_status", { workstream_id, status, need: "Approve." })).error).toBe("need only with input");
  }
  for (const need of ["", "a".repeat(1001)]) {
    expect((await c.callTool({ name: "set_status", arguments: { workstream_id, status: "input", need } })).isError).toBe(true);
  }
  expect(await f.board(h)).toEqual(before);
});

test("input replaces the open question", async () => {
  const h = await f.human(42), { client: c } = await f.bot(h);
  const workstream_id = (await call(c, "start_workstream", { subject: "Work" })).result.id;
  const q = (await call(c, "set_status", { workstream_id, status: "input", need: "First." })).result.id;
  expect((await call(c, "set_status", { workstream_id, status: "input", need: "Second." })).result).toMatchObject({
    id: q, replaced: true, question: "Second.", options: ["Done"], context: "",
  });
  expect((await f.pool.query("SELECT id FROM questions WHERE card_id=$1 AND answered_at IS NULL", [workstream_id])).rows).toEqual([{ id: q }]);
  expect((await f.board(h)).cards[0]).toMatchObject({ status: "input", question_id: q, question: "Second." });
});

test.each([[47, "progress", "Proceed?"], [48, "review", "a".repeat(1000)], [49, "done", "Proceed?"]] as const)(
  "a question answered in chat closes when workspace %i moves the card to %s",
  async (owner, status, text) => {
    const h = await f.human(owner), { client: c } = await f.bot(h);
    const workstream_id = (await call(c, "start_workstream", { subject: "Work" })).result.id;
    const asked = { ...question(workstream_id), question: text };
    const q = (await call(c, "ask", asked)).result.id;
    const boardHtml = async () => (await f.req("/", { headers: { cookie: h.cookie } })).text();
    expect((await f.board(h)).cards[0]).toMatchObject({ status: "input", question_id: q, question: asked.question });
    const column = inputColumn(await boardHtml());
    expect(column).toContain("Needs your input");
    expect(column).toContain(asked.question);
    if (status === "progress") {
      await f.pool.query("UPDATE questions SET question=$2 WHERE id=$1", [q, "  " + text + "  "]);
    }

    expect(await call(c, "set_status", { workstream_id, status })).toMatchObject({
      result: { id: workstream_id }, unread_answers: [],
    });
    const closed = await f.board(h);
    expect(closed.cards[0]).toMatchObject({ id: workstream_id, status, question_id: null });
    const prefix = "Question closed as answered in chat: ";
    const { live_line, live_line_at } = closed.cards[0];
    expect(live_line_at).toEqual(expect.any(String));
    if (status === "review") {
      expect(live_line).toHaveLength(280);
      expect(live_line).toBe(prefix + "a".repeat(279 - prefix.length) + "…");
    } else {
      expect(live_line).toBe(prefix + text);
    }
    const closedColumn = inputColumn(await boardHtml());
    expect(closedColumn).toContain("Needs your input");
    expect(closedColumn).not.toContain(asked.question);
    expect((await f.pool.query("SELECT answer,answered_at,delivered_at FROM questions WHERE id=$1", [q])).rows)
      .toEqual([{ answer: "answered in chat", answered_at: expect.any(Date), delivered_at: expect.any(Date) }]);
    expect((await call(c, "check_answers")).unread_answers).toEqual([]);
    expect((await f.api(h, "/questions/" + q + "/answer", { answer: asked.options[0] })).status).toBe(404);
    expect(await f.board(h)).toEqual(closed);
    expect((await call(c, "set_status", { workstream_id, status })).result).toEqual({ id: workstream_id });
    expect((await f.board(h)).cards[0]).toMatchObject({ live_line, live_line_at });
  },
);

test("input cannot reopen a done card at the card limit", async () => {
  const h = await f.human(43), { client: c } = await f.bot(h);
  const workstream_id = (await call(c, "start_workstream", { subject: "Work" })).result.id;
  await call(c, "set_status", { workstream_id, status: "done" });
  const w = (await f.board(h)).cards[0].workspace_id;
  await f.pool.query(
    "INSERT INTO cards(workspace_id,kind,subject,status,creator_kind,creator_name) SELECT $1,'thread','Work','progress','bot','bot' FROM generate_series(1,2000)",
    [w],
  );
  expect((await call(c, "set_status", { workstream_id, status: "input", need: "Approve." })).error).toBe("card limit reached");
  expect((await f.board(h)).cards.find((x: { id: string }) => x.id === workstream_id)).toMatchObject({ status: "done", question_id: null });
});

test("only the owning bot can change status or close the open question", async () => {
  const h = await f.human(44), { client: c } = await f.bot(h);
  const { client: other } = await f.bot(h, "Other bot");
  const { client: foreign } = await f.bot(await f.human(45));
  const workstream_id = (await call(c, "start_workstream", { subject: "Work" })).result.id;
  await call(c, "ask", question(workstream_id));
  const before = await f.board(h);
  for (const client of [other, foreign]) {
    expect((await call(client, "set_status", { workstream_id, status: "input", need: "Approve." })).error).toBe("not found");
    expect((await call(client, "set_status", { workstream_id, status: "progress" })).error).toBe("not found");
  }
  expect(await f.board(h)).toEqual(before);
});

test("discovery explains the four status meanings and owner rule", async () => {
  const h = await f.human(46), { client: c } = await f.bot(h);
  const { tools } = await c.listTools();
  const schema = (await c.readResource({ uri: "sima://schema" })).contents[0];
  const meanings = [
    "progress (In progress): You are still working.",
    "review (In review / Blocked): You wait on someone other than the board owner, such as a Reviewer bot, a teammate, or an outside party.",
    "input (Needs your input): You wait on the board owner.",
    "done (Done): Your work is complete.",
  ];
  const rule = "When you wait on the board owner, use set_status input with a need text or use ask. Use review when you wait on someone other than the board owner.";
  for (const text of [c.getInstructions(), ...tools.filter(t => t.name !== "set_avatar").map(t => t.description), (await call(c, "check_answers")).rules]) {
    for (const line of [...meanings, rule]) expect(text).toContain(line);
  }
  for (const line of meanings) expect("text" in schema ? schema.text : undefined).toContain(line);
  const properties = tools.find(t => t.name === "set_status")?.inputSchema.properties;
  expect(properties).toHaveProperty("need");
  expect(properties?.status).toMatchObject({
    enum: ["progress", "review", "input", "done"],
    description: expect.stringContaining(meanings[1]),
  });
});
