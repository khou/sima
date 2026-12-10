import { expect, test } from "vitest";
import { fixture, call, question } from "./helpers.js";
const f = fixture();
const rule = [
  "Keep your workstream cards current.",
  "Update a card only on a notable change.",
  "Ask the human only through the ask tool.",
  "At the start of each turn, call check_answers.",
];

test("all eight tools change or read the expected board state", async () => {
  const h = await f.human(20),
    { client: c, id } = await f.bot(h);
  const card = async (id: string) =>
    (await f.board(h)).cards.find((x: { id: string }) => x.id === id);
  const workstream = (await call(c, "start_workstream", { subject: "Work" })).result.id;
  expect(await card(workstream)).toMatchObject({
    subject: "Work",
    kind: "workstream",
    status: "progress",
    bot_id: id,
    creator_kind: "bot",
  });
  expect(
    (await call(c, "update", { workstream_id: workstream, line: "Working" })).result.id,
  ).toBe(workstream);
  expect(await card(workstream)).toMatchObject({
    live_line: "Working",
    status: "progress",
  });
  for (const status of ["review", "done", "todo", "progress"]) {
    expect(
      (await call(c, "set_status", { workstream_id: workstream, status })).result.id,
    ).toBe(workstream);
    expect(await card(workstream)).toMatchObject({ status });
  }
  const q = (await call(c, "ask", question(workstream))).result.id;
  expect(await card(workstream)).toMatchObject({
    status: "input",
    question_id: q,
    question: "Proceed?",
    options: ["yes", "no"],
    context: "Context",
  });
  expect(
    (await f.api(h, "/questions/" + q + "/answer", { answer: "yes" })).status,
  ).toBe(200);
  expect(await card(workstream)).toMatchObject({
    status: "progress",
    question_id: null,
  });
  expect((await call(c, "check_answers")).unread_answers).toEqual([
    expect.objectContaining({ id: q, answer: "yes", card_id: workstream }),
  ]);
  expect((await call(c, "check_answers")).unread_answers).toMatchObject([{ question_id: q, answer: "yes" }]);
  expect((await call(c, "check_answers")).unread_answers).toEqual([]);
  expect(
    (await f.pool.query("SELECT delivered_at FROM questions WHERE id=$1", [q]))
      .rows[0].delivered_at,
  ).toBeInstanceOf(Date);
  expect(await card(workstream)).toMatchObject({ status: "progress" });
  const todo = (await call(c, "add_todo", { subject: "Task" })).result.id;
  expect(await card(todo)).toMatchObject({
    status: "todo",
    kind: "todo",
    bot_id: null,
    creator_kind: "bot",
  });
  const followup = (await call(c, "add_todo", { subject: "Follow-up task" })).result.id;
  const before = await f.board(h);
  expect((await call(c, "list_todos")).result).toEqual([
    expect.objectContaining({ id: todo, subject: "Task", creator_kind: "bot" }),
    expect.objectContaining({ id: followup, subject: "Follow-up task", creator_kind: "bot" }),
  ]);
  expect(await f.board(h)).toEqual(before);
  expect((await call(c, "claim_todo", { todo_id: todo })).result.id).toBe(todo);
  expect(await card(todo)).toMatchObject({
    status: "progress",
    kind: "workstream",
    bot_id: id,
    creator_kind: "bot",
  });
  expect((await call(c, "list_todos")).result).toEqual([
    expect.objectContaining({ id: followup, subject: "Follow-up task" }),
  ]);
});

test("every tool delivers pending answers twice with rules", async () => {
  const h = await f.human(21),
    { client: c } = await f.bot(h);
  const workstream = (await call(c, "start_workstream", { subject: "Work" })).result.id;
  const other = (await call(c, "start_workstream", { subject: "Other" })).result.id;
  const todo = (await call(c, "add_todo", { subject: "Claim me" })).result.id;
  for (const [name, args] of [
    ["start_workstream", { subject: "New" }],
    ["update", { workstream_id: workstream, line: "Current" }],
    ["set_status", { workstream_id: workstream, status: "review" }],
    ["ask", question(other)],
    ["check_answers", {}],
    ["add_todo", { subject: "New todo" }],
    ["list_todos", {}],
    ["claim_todo", { todo_id: todo }],
  ] as const) {
    const q = (await call(c, "ask", question(workstream))).result.id;
    expect(
      (await f.api(h, "/questions/" + q + "/answer", { answer: name })).status,
    ).toBe(200);
    const data = await call(c, name, args);
    expect(data.error).toBeUndefined();
    expect(data.unread_answers).toEqual([
      expect.objectContaining({ id: q, answer: name }),
    ]);
    for (const line of rule) expect(data.rules).toContain(line);
    expect((await call(c, "check_answers")).unread_answers).toEqual(data.unread_answers);
    expect((await call(c, "check_answers")).unread_answers).toEqual([]);
  }
});

test("invalid status and oversized tool arguments are rejected without changing the board", async () => {
  const h = await f.human(22),
    { client: c } = await f.bot(h);
  const workstream = (await call(c, "start_workstream", { subject: "Work" })).result.id;
  const before = await f.board(h);
  for (const [name, args] of [
    ["set_status", { workstream_id: workstream, status: "input" }],
    ["set_status", { workstream_id: workstream, status: "invalid" }],
    ["start_workstream", { subject: "" }],
    ["start_workstream", { subject: "a".repeat(201) }],
    ["add_todo", { subject: "a".repeat(201) }],
    ["update", { workstream_id: workstream, line: "a".repeat(281) }],
    ["ask", { ...question(workstream), question: "a".repeat(1001) }],
    ["ask", { ...question(workstream), question: "" }],
    ["ask", { ...question(workstream), options: Array(11).fill("a") }],
    ["ask", { ...question(workstream), options: ["a".repeat(201)] }],
    ["ask", { ...question(workstream), context: "a".repeat(2001) }],
  ] as const) {
    const result = await c.callTool({ name, arguments: args });
    expect(result.isError, name).toBe(true);
  }
  expect(await f.board(h)).toEqual(before);
  const subject = "a".repeat(200);
  const accepted = (await call(c, "start_workstream", { subject })).result.id;
  const line = "b".repeat(280);
  expect(
    (await call(c, "update", { workstream_id: accepted, line })).result.id,
  ).toBe(accepted);
  const maxQuestion = {
    workstream_id: accepted,
    question: "q".repeat(1000),
    options: Array(10).fill("o".repeat(200)),
    context: "c".repeat(2000),
  };
  const q = (await call(c, "ask", maxQuestion)).result.id;
  expect(
    (await f.board(h)).cards.find((x: { id: string }) => x.id === accepted),
  ).toMatchObject({
    subject,
    live_line: line,
    status: "input",
    question_id: q,
    question: maxQuestion.question,
    options: maxQuestion.options,
    context: maxQuestion.context,
  });
});

test("board prioritizes oldest open question over creation order", async () => {
  const h = await f.human(23),
    { client: c } = await f.bot(h);
  const first = (await call(c, "start_workstream", { subject: "Created first" }))
    .result.id;
  const second = (await call(c, "start_workstream", { subject: "Created second" }))
    .result.id;
  const third = (await call(c, "start_workstream", { subject: "No question" }))
    .result.id;
  await call(c, "ask", question(second));
  await call(c, "ask", question(first));
  expect((await f.board(h)).cards.map((x: { id: string }) => x.id)).toEqual([
    second,
    first,
    third,
  ]);
});

test("discovery exposes eight tools, instructions, setup prompt and schema", async () => {
  const h = await f.human(24),
    { client: c } = await f.bot(h);
  const { tools } = await c.listTools();
  expect(tools.map((x) => x.name).sort()).toEqual([
    "add_todo",
    "ask",
    "check_answers",
    "claim_todo",
    "list_todos",
    "set_status",
    "start_workstream",
    "update",
  ]);
  expect(tools.find((tool) => tool.name === "set_status")?.description).toContain(
    "Fails with question pending while a question is open, or card limit reached when reopening a done card would exceed the open-card limit.",
  );
  expect(tools.find((tool) => tool.name === "claim_todo")?.description).toContain(
    "Returns not found if the card is neither an unclaimed to-do nor your own parked workstream.",
  );
  expect(c.getInstructions()).toContain("Start one workstream for each separate task or goal.");
  expect(c.getInstructions()).toContain("A to-do is unclaimed work");
  expect(c.getInstructions()).toContain("input (Needs your input)");
  for (const tool of tools) {
    expect(tool.description).not.toMatch(/thread/i);
    if (["update", "set_status", "ask"].includes(tool.name)) {
      expect(tool.inputSchema.properties).toHaveProperty("workstream_id");
      expect(tool.inputSchema.properties).not.toHaveProperty("thread_id");
    }
  }
  for (const line of rule) {
    expect(c.getInstructions()).toContain(line);
    for (const tool of tools) expect(tool.description).toContain(line);
  }
  expect((await c.listPrompts()).prompts).toEqual([
    expect.objectContaining({ name: "sima_setup" }),
  ]);
  const prompt = await c.getPrompt({ name: "sima_setup" });
  const content = prompt.messages[0].content;
  expect(content.type).toBe("text");
  if (content.type === "text") {
    expect(content.text).toContain(f.base + "/mcp");
    expect(content.text).toContain("Start one workstream for each separate task or goal.");
    for (const line of rule) expect(content.text).toContain(line);
  }
  expect((await c.listResources()).resources).toEqual([
    expect.objectContaining({ uri: "sima://schema" }),
  ]);
  const schema = await c.readResource({ uri: "sima://schema" });
  expect(schema.contents[0]).toMatchObject({
    uri: "sima://schema",
    text: expect.stringContaining("kind (workstream/todo)"),
  });
});

test("replaces open questions, prevents parking/status changes, and resumes parked workstreams", async () => {
  const h = await f.human(25),
    b = await f.bot(h),
    c = b.client;
  const id = (await call(c, "start_workstream", { subject: "  Work  " })).result.id;
  await call(c, "update", { workstream_id: id, line: "  Current  " });
  const before = (await f.board(h)).cards[0];
  const q = (await call(c, "ask", question(id))).result.id;
  const asked = (await f.board(h)).cards[0].asked_at;
  expect(
    (
      await call(c, "ask", {
        ...question(id),
        question: " New? ",
        options: [" ok "],
        context: " new ",
      })
    ).result,
  ).toMatchObject({
    id: q,
    replaced: true,
    question: "New?",
    options: ["ok"],
    context: "new",
  });
  expect((await f.board(h)).cards[0]).toMatchObject({
    asked_at: asked,
    live_line_at: before.live_line_at,
    subject: "Work",
    live_line: "Current",
  });
  expect(
    (await call(c, "set_status", { workstream_id: id, status: "done" })).error,
  ).toBe("question pending");
  expect((await f.api(h, "/cards/" + id + "/park")).status).toBe(404);
  expect(
    await (await f.req("/", { headers: { cookie: h.cookie } })).text(),
  ).not.toContain("<button>Park</button>");
  await f.api(h, "/questions/" + q + "/answer", { answer: " ok " });
  expect(
    (
      await call(c, "update", {
        workstream_id: "00000000-0000-4000-8000-000000000000",
        line: "x",
      })
    ).unread_answers,
  ).toEqual([]);
  expect(
    (
      await c.callTool({
        name: "update",
        arguments: { workstream_id: id, line: "a\nb" },
      })
    ).isError,
  ).toBe(true);
  expect((await call(c, "check_answers")).unread_answers).toMatchObject([
    { id: q, answer: "ok" },
  ]);
  await f.api(h, "/cards/" + id + "/park");
  expect((await call(c, "list_todos")).result).toMatchObject([{ id }]);
  expect((await call(c, "claim_todo", { todo_id: id })).result.id).toBe(id);
  await call(c, "ask", question(id));
  await f.api(h, "/bots/" + b.id, {}, "POST");
  expect((await f.board(h)).cards[0]).toMatchObject({
    status: "todo",
    question_id: null,
  });
});

test("card cap and all pending answers", async () => {
  const h = await f.human(26),
    b = await f.bot(h),
    c = b.client;
  const id = (await call(c, "start_workstream", { subject: "Work" })).result.id;
  const w = (await f.board(h)).cards[0].workspace_id;
  await f.pool.query(
    "INSERT INTO cards(workspace_id,kind,subject,status,creator_kind,creator_name) SELECT $1,'todo','Task','todo','human','human' FROM generate_series(1,1999)",
    [w],
  );
  expect((await call(c, "list_todos")).result).toHaveLength(200);
  expect((await call(c, "start_workstream", { subject: "Overflow" })).error).toBe(
    "card limit reached",
  );
  expect((await call(c, "add_todo", { subject: "Overflow" })).error).toBe(
    "card limit reached",
  );
  await f.pool.query(
    "INSERT INTO cards(workspace_id,kind,subject,status,creator_kind,creator_name) SELECT $1,'todo','Done','done','human','human' FROM generate_series(1,101)",
    [w],
  );
  expect(
    (await f.board(h)).cards.filter(
      (x: { status: string }) => x.status === "done",
    ),
  ).toHaveLength(100);
  await f.pool.query(
    "INSERT INTO questions(workspace_id,bot_id,card_id,question,options,context,answer,answered_at) SELECT $1,$2,$3,'Q','[]','C','A',now()+i*interval '1 second' FROM generate_series(1,51) i",
    [w, b.id, id],
  );
  const answers = (await call(c, "check_answers")).unread_answers;
  expect(answers).toHaveLength(51);
  expect(answers.map((a: { answered_at: string }) => a.answered_at)).toEqual(
    answers.map((a: { answered_at: string }) => a.answered_at).sort(),
  );
  expect((await call(c, "check_answers")).unread_answers).toHaveLength(51);
  expect((await call(c, "check_answers")).unread_answers).toHaveLength(0);
});

test("tool rechecks access after waiting for transaction lock and hides errors", async () => {
  const h = await f.human(27),
    b = await f.bot(h),
    c = b.client;
  const id = (await call(c, "start_workstream", { subject: "Work" })).result.id;
  const w = (await f.board(h)).cards[0].workspace_id;
  const q = (await call(c, "ask", question(id))).result.id;
  await f.api(h, "/questions/" + q + "/answer", { answer: "yes" });
  // Force an actual database exception after the tool has authenticated.
  await f.pool.query(
    "ALTER TABLE cards ADD CONSTRAINT no_test_update CHECK (live_line IS DISTINCT FROM 'test error')",
  );
  try {
    const failed = await call(c, "update", {
      workstream_id: id,
      line: "test error",
    });
    expect(failed).toMatchObject({
      error: "internal error",
      unread_answers: [],
    });
    expect(
      (
        await f.pool.query("SELECT delivered_at FROM questions WHERE id=$1", [
          q,
        ])
      ).rows[0].delivered_at,
    ).toBeNull();
  } finally {
    await f.pool.query("ALTER TABLE cards DROP CONSTRAINT no_test_update");
  }
  const lock = await f.pool.connect();
  try {
    await lock.query("BEGIN");
    await lock.query("SELECT id FROM workspaces WHERE id=$1 FOR UPDATE", [w]);
    const pending = call(c, "check_answers");
    // Wait until the MCP transaction is blocked, after bearer verification.
    let blocked = false;
    for (let i = 0; i < 100; i++) {
      const r = await f.pool.query(
        "SELECT pid FROM pg_stat_activity WHERE wait_event_type='Lock' AND query=$1",
        ["SELECT id FROM workspaces WHERE id=$1 FOR UPDATE"],
      );
      if (r.rowCount) {
        blocked = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(blocked).toBe(true);
    await lock.query("DELETE FROM oauth_tokens WHERE bot_id=$1", [b.id]);
    await lock.query("COMMIT");
    expect(await pending).toMatchObject({
      error: "auth error",
      unread_answers: [],
    });
    expect(
      (
        await f.pool.query("SELECT delivered_at FROM questions WHERE id=$1", [
          q,
        ])
      ).rows[0].delivered_at,
    ).toBeNull();
  } finally {
    await lock.query("ROLLBACK");
    lock.release();
  }
});

test("a lost response can be retried after business errors; concurrent calls share no delivery", async () => {
  const h = await f.human(28);
  const { client: c } = await f.bot(h);
  const workstream = (await call(c, "start_workstream", { subject: "Retry" })).result.id;
  const q = (await call(c, "ask", question(workstream))).result.id;
  await f.api(h, "/questions/" + q + "/answer", { answer: "yes" });
  // Discard the first response, as if the connection dropped after commit.
  await call(c, "check_answers");
  expect((await call(c, "update", {
    workstream_id: "00000000-0000-4000-8000-000000000000", line: "No card",
  })).unread_answers).toEqual([]);
  const simultaneous = await Promise.all([call(c, "check_answers"), call(c, "check_answers")]);
  expect(simultaneous.flatMap(x => x.unread_answers)).toMatchObject([{ question_id: q, answer: "yes" }]);
  expect((await call(c, "check_answers")).unread_answers).toEqual([]);
});


test("batched tools share one HTTP delivery call", async () => {
  const h = await f.human(29);
  const { client: c, tokens } = await f.bot(h);
  const workstream = (await call(c, "start_workstream", { subject: "Batch" })).result.id;
  const q = (await call(c, "ask", question(workstream))).result.id;
  await f.api(h, "/questions/" + q + "/answer", { answer: "yes" });
  const r = await f.req("/mcp", {
    method: "POST",
    headers: { authorization: "Bearer " + tokens.access_token, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify([1, 2].map(id => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "check_answers", arguments: {} } }))),
  });
  expect(r.status).toBe(200);
  const results = await r.json();
  expect(results).toHaveLength(2);
  for (const result of results) expect(JSON.parse(result.result.content[0].text).unread_answers).toMatchObject([{ question_id: q, answer: "yes" }]);
  expect((await call(c, "check_answers")).unread_answers).toMatchObject([{ question_id: q }]);
  expect((await call(c, "check_answers")).unread_answers).toEqual([]);
});
