import { expect, test } from "vitest";
import { fixture, call, question } from "./helpers.js";
const f = fixture();
const rule = [
  "Keep your thread cards current.", "Update a card only on a notable change.",
  "Ask the human only through the ask tool.", "At the start of each turn, call check_answers.",
];

test("all eight tools change or read the expected board state", async () => {
  const h = await f.human(20), { client: c, id } = await f.bot(h);
  const card = async (id: string) => (await f.board(h)).cards.find((x: {id: string}) => x.id === id);
  const thread = (await call(c, "start_thread", { subject: "Work" })).result.id;
  expect(await card(thread)).toMatchObject({ subject: "Work", kind: "thread", status: "progress", bot_id: id, creator_kind: "bot" });
  expect((await call(c, "update", { thread_id: thread, line: "Working" })).result.id).toBe(thread);
  expect(await card(thread)).toMatchObject({ live_line: "Working", status: "progress" });
  for (const status of ["review", "done", "todo", "progress"]) {
    expect((await call(c, "set_status", { thread_id: thread, status })).result.id).toBe(thread);
    expect(await card(thread)).toMatchObject({ status });
  }
  const q = (await call(c, "ask", question(thread))).result.id;
  expect(await card(thread)).toMatchObject({ status: "input", question_id: q, question: "Proceed?", options: ["yes", "no"], context: "Context" });
  expect((await f.api(h, "/questions/" + q + "/answer", { answer: "yes" })).status).toBe(200);
  expect(await card(thread)).toMatchObject({ status: "progress", question_id: null });
  expect((await call(c, "check_answers")).unread_answers).toEqual([expect.objectContaining({ id: q, answer: "yes", card_id: thread })]);
  expect((await f.pool.query("SELECT delivered_at FROM questions WHERE id=$1", [q])).rows[0].delivered_at).toBeInstanceOf(Date);
  expect(await card(thread)).toMatchObject({ status: "progress" });
  const todo = (await call(c, "add_todo", { subject: "Task" })).result.id;
  expect(await card(todo)).toMatchObject({ status: "todo", kind: "todo", bot_id: null, creator_kind: "bot" });
  expect((await f.api(h, "/todos", { subject: "Human task" })).status).toBe(200);
  const before = await f.board(h);
  expect((await call(c, "list_todos")).result).toEqual([
    expect.objectContaining({ id: todo, subject: "Task", creator_kind: "bot" }),
    expect.objectContaining({ subject: "Human task", creator_kind: "human" }),
  ]);
  expect(await f.board(h)).toEqual(before);
  expect((await call(c, "claim_todo", { todo_id: todo })).result.id).toBe(todo);
  expect(await card(todo)).toMatchObject({ status: "progress", kind: "thread", bot_id: id, creator_kind: "bot" });
  expect((await call(c, "list_todos")).result).toEqual([expect.objectContaining({ subject: "Human task" })]);
});

test("every tool delivers pending answers and rules exactly once", async () => {
  const h = await f.human(21), { client: c } = await f.bot(h);
  const thread = (await call(c, "start_thread", { subject: "Work" })).result.id;
  const other = (await call(c, "start_thread", { subject: "Other" })).result.id;
  const todo = (await call(c, "add_todo", { subject: "Claim me" })).result.id;
  for (const [name, args] of [
    ["start_thread", { subject: "New" }], ["update", { thread_id: thread, line: "Current" }],
    ["set_status", { thread_id: thread, status: "review" }], ["ask", question(other)],
    ["check_answers", {}], ["add_todo", { subject: "New todo" }], ["list_todos", {}],
    ["claim_todo", { todo_id: todo }],
  ] as const) {
    const q = (await call(c, "ask", question(thread))).result.id;
    expect((await f.api(h, "/questions/" + q + "/answer", { answer: name })).status).toBe(200);
    const data = await call(c, name, args);
    expect(data.error).toBeUndefined();
    expect(data.unread_answers).toEqual([expect.objectContaining({ id: q, answer: name })]);
    for (const line of rule) expect(data.rules).toContain(line);
    expect((await call(c, "check_answers")).unread_answers).toEqual([]);
  }
});

test("invalid status and oversized tool arguments are rejected without changing the board", async () => {
  const h = await f.human(22), { client: c } = await f.bot(h);
  const thread = (await call(c, "start_thread", { subject: "Work" })).result.id;
  const before = await f.board(h);
  for (const [name, args] of [
    ["set_status", { thread_id: thread, status: "input" }],
    ["set_status", { thread_id: thread, status: "invalid" }],
    ["start_thread", { subject: "" }],
    ["start_thread", { subject: "a".repeat(201) }],
    ["add_todo", { subject: "a".repeat(201) }],
    ["update", { thread_id: thread, line: "a".repeat(281) }],
    ["ask", { ...question(thread), question: "a".repeat(1001) }],
    ["ask", { ...question(thread), question: "" }],
    ["ask", { ...question(thread), options: Array(11).fill("a") }],
    ["ask", { ...question(thread), options: ["a".repeat(201)] }],
    ["ask", { ...question(thread), context: "a".repeat(2001) }],
  ] as const) {
    const result = await c.callTool({ name, arguments: args });
    expect(result.isError, name).toBe(true);
  }
  expect(await f.board(h)).toEqual(before);
  const subject = "a".repeat(200);
  const accepted = (await call(c, "start_thread", { subject })).result.id;
  const line = "b".repeat(280);
  expect((await call(c, "update", { thread_id: accepted, line })).result.id).toBe(accepted);
  const maxQuestion = { thread_id: accepted, question: "q".repeat(1000), options: Array(10).fill("o".repeat(200)), context: "c".repeat(2000) };
  const q = (await call(c, "ask", maxQuestion)).result.id;
  expect((await f.board(h)).cards.find((x: {id: string}) => x.id === accepted)).toMatchObject({
    subject, live_line: line, status: "input", question_id: q,
    question: maxQuestion.question, options: maxQuestion.options, context: maxQuestion.context,
  });
});

test("board prioritizes oldest open question over creation order", async () => {
  const h = await f.human(23), { client: c } = await f.bot(h);
  const first = (await call(c, "start_thread", { subject: "Created first" })).result.id;
  const second = (await call(c, "start_thread", { subject: "Created second" })).result.id;
  const third = (await call(c, "start_thread", { subject: "No question" })).result.id;
  await call(c, "ask", question(second));
  await call(c, "ask", question(first));
  expect((await f.board(h)).cards.map((x: {id: string}) => x.id)).toEqual([second, first, third]);
});

test("discovery exposes eight tools, instructions, setup prompt and schema", async () => {
  const h = await f.human(24), { client: c } = await f.bot(h);
  const { tools } = await c.listTools();
  expect(tools.map(x => x.name).sort()).toEqual(["add_todo", "ask", "check_answers", "claim_todo", "list_todos", "set_status", "start_thread", "update"]);
  for (const line of rule) {
    expect(c.getInstructions()).toContain(line);
    for (const tool of tools) expect(tool.description).toContain(line);
  }
  expect((await c.listPrompts()).prompts).toEqual([expect.objectContaining({ name: "sima_setup" })]);
  const prompt = await c.getPrompt({ name: "sima_setup" });
  const content = prompt.messages[0].content;
  expect(content.type).toBe("text");
  if (content.type === "text") {
    expect(content.text).toContain(f.base + "/mcp");
    for (const line of rule) expect(content.text).toContain(line);
  }
  expect((await c.listResources()).resources).toEqual([expect.objectContaining({ uri: "sima://schema" })]);
  const schema = await c.readResource({ uri: "sima://schema" });
  expect(schema.contents[0]).toMatchObject({ uri: "sima://schema", text: expect.stringContaining("delivered_at") });
});
