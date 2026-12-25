import { expect, test } from "vitest";
import { fixture, call, question } from "./helpers.js";
const f = fixture();
const helperRule = "Only the main bot starts cards. Give each helper or sub-session the workstream_id of its card. A helper may call update on that card only, with the main bot's name. A helper never calls start_workstream, ask, set_status or check_answers. The helper must use the main bot's sima connection. If it has none, it reports to the main bot instead.";
const noRoutinesRule = "Do not put routines on the board. A routine is a recurring watch, scan, monitor or digest. Only tasks and goals get cards.";
const steRule = "Write card text in ASD-STE100 Simplified Technical English: short sentences, active voice, simple words.";
const rule = [
  "Keep your workstream cards current.",
  "Update a card on a notable change.",
  "For a status_request push from the board owner, call update even if nothing changed.",
  "Always pass your own bot name in name.",
  "Ask the human a question with options only through the ask tool.",
  "At the start of each turn, call check_answers with your name.",
  "When you wait on the board owner, use set_status input with a need text or use ask. Use review only when you wait on someone other than the board owner. First, set up a watcher to check the item for replies or changes in state. If you cannot set up a watcher, use set_status input. Use need to tell the board owner what to check. When you move a card to review, update its live line to show what the card waits for.",
  "If the board owner already answered in chat, use set_status with progress, review, or done to close the open question. Do not move a card on while the owner has not answered its question.",
  helperRule,
  noRoutinesRule,
  "Set up the sweep routine only if the board owner names you the sweeper. Only one bot is the sweeper. Do not create a card for this routine.",
  "Run the backup sweep every 30 minutes, even when push is active. Include bots that cannot receive pushes from sima. On each run, the sweeper calls list_stale_cards and list_unhandled_answers. Then it reminds each owner bot about its stale cards and unhandled answers.",
  steRule,
];

test("workstream tools change or read the expected board state", async () => {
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
  for (const status of ["review", "done", "progress"]) {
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

});

test("every tool delivers pending answers twice with rules", async () => {
  const h = await f.human(21),
    { client: c } = await f.bot(h);
  const workstream = (await call(c, "start_workstream", { subject: "Work" })).result.id;
  const other = (await call(c, "start_workstream", { subject: "Other" })).result.id;
  for (const [name, args] of [
    ["start_workstream", { subject: "New" }],
    ["update", { workstream_id: workstream, line: "Current" }],
    ["set_status", { workstream_id: workstream, status: "review" }],
    ["ask", question(other)],
    ["check_answers", {}],
    ["set_board_theme", { name: "Bot" }],
  ] as const) {
    const target = name === "set_board_theme" ? (await call(c, "start_workstream", { subject: "Named work", name: "Bot" })).result.id : workstream;
    const answerArgs = name === "set_board_theme" ? { name: "Bot" } : {};
    const q = (await call(c, "ask", question(target))).result.id;
    expect(
      (await f.api(h, "/questions/" + q + "/answer", { answer: name })).status,
    ).toBe(200);
    const data = await call(c, name, args);
    expect(data.error).toBeUndefined();
    expect(data.unread_answers).toEqual([
      expect.objectContaining({ id: q, answer: name }),
    ]);
    for (const line of rule) expect(data.rules).toContain(line);
    expect((await call(c, "check_answers", answerArgs)).unread_answers).toEqual(data.unread_answers);
    expect((await call(c, "check_answers", answerArgs)).unread_answers).toEqual([]);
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
    ["set_status", { workstream_id: workstream, status: "todo" }],
    ["start_workstream", { subject: "" }],
    ["start_workstream", { subject: "a".repeat(201) }],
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

test("structured fields accept their limits and reject invalid calls before writing", async () => {
  const h = await f.human(59);
  const { client } = await f.bot(h);
  const goal = "g".repeat(200);
  const workstream_id = (await call(client, "start_workstream", { subject: "Guide", goal })).result.id;
  const fields = { goal, summary: "s".repeat(600), next: "n".repeat(200), deliverable: "d".repeat(8000) };
  const args = { workstream_id, line: "Written", ...fields };
  expect((await call(client, "update", args)).result.id).toBe(workstream_id);
  const before = await f.board(h);
  for (const [field, value] of Object.entries(fields)) {
    const invalid = [value + "x", value + " ", "bad\0text"];
    if (field !== "deliverable") invalid.push("", "  ");
    for (const text of invalid) {
      const response = await client.callTool({ name: "update", arguments: { ...args, [field]: text } });
      expect(response.isError, field).toBe(true);
      const error = (response.content as { text: string }[])[0].text;
      expect(error).toContain(field);
      if (text.length > value.length) expect(error).toContain(String(value.length));
    }
  }
  for (const invalid of ["", goal + "x"]) {
    expect((await client.callTool({ name: "start_workstream", arguments: { subject: "Guide", goal: invalid } })).isError).toBe(true);
  }
  expect((await client.callTool({ name: "update", arguments: { workstream_id, ...fields } })).isError).toBe(true);
  expect(await f.board(h)).toEqual(before);
});

test("structured cards and their history escape plain text and render safe Markdown", async () => {
  const h = await f.human(60);
  const { client } = await f.bot(h);
  const { result } = await call(client, "start_workstream", { subject: "Guide", name: "<author>" });
  await call(client, "update", {
    workstream_id: result.id, line: "*Previous* <script> [bad](data:text/html,test)",
    goal: "**Plain** <goal>", summary: "**Done** <svg> [bad](javascript:alert(1))",
    next: "[Plain](https://example.org) <next>", stages: ["<stage>"],
    deliverable: "<img src=x onerror=alert(1)> [bad](data:text/html,test) [file](https://example.org/file) [mail](mailto:a@example.org)",
  });
  await call(client, "update", { workstream_id: result.id, line: "Updated" });
  await call(client, "set_status", { workstream_id: result.id, status: "input", need: "Publish?" });
  const page = await (await f.req("/", { headers: { cookie: h.cookie } })).text();
  const card = page.match(/<article\b.*?<\/article>/s)![0];
  const [content, history] = card.split(">History<");
  for (const part of [content, history]) {
    expect(part).toContain("**Plain** &lt;goal&gt;");
    expect(part).toContain("<strong>Done</strong> &lt;svg&gt;");
    expect(part).toContain("[Plain](https://example.org) &lt;next&gt;");
  }
  expect(content).toMatch(/Publish\?.*>Next<.*>Result</s);
  expect(content).toContain("&lt;img src=x onerror=alert(1)&gt;");
  expect(content).toContain('href="https://example.org/file"');
  expect(history).toContain("&lt;author&gt;");
  expect(history).toContain("&lt;stage&gt;");
  expect(history).toMatch(/Updated.*<em>Previous<\/em> &lt;script&gt;/s);
  expect(card).not.toMatch(/<svg>|<(script|img|goal|next|author|stage)\b|href="(javascript|data|mailto):/i);
});

test("stores multiline updates and renders Markdown in card subtext", async () => {
  const h = await f.human(58);
  const { client: c } = await f.bot(h);
  const { result: { id } } = await call(c, "start_workstream", { subject: "Rich card" });
  const line = "[Build](https://example.com/build)\n- Built\n- Tested";
  const asked = {
    ...question(id),
    question: "[Review](https://example.com/review)\n1. Read\n2. Reply",
    context: 'Read **the notes**.\n\n- Check the logs\n- [x](http://a" onmouseover="x)',
  };
  expect((await call(c, "update", {
    workstream_id: id,
    line: line.replace("\n", "\r\n").replace("\n- Tested", "\r- Tested"),
  })).result.id).toBe(id);
  expect((await f.pool.query("SELECT live_line FROM cards WHERE id=$1", [id])).rows[0].live_line).toBe(line);
  for (const invalid of ["a\u2028b", "a\u2029b", "a\0b"]) {
    expect((await c.callTool({ name: "update", arguments: { workstream_id: id, line: invalid } })).isError).toBe(true);
  }
  await call(c, "ask", asked);
  const html = await (await f.req("/", { headers: { cookie: h.cookie } })).text();
  expect(html).toContain('<div class="live-line"><a href="https://example.com/build" target="_blank" rel="noopener noreferrer">Build</a><ul><li>Built</li><li>Tested</li></ul></div>');
  expect(html).toContain('<div class="question"><a href="https://example.com/review" target="_blank" rel="noopener noreferrer">Review</a><ol><li>Read</li><li>Reply</li></ol></div>');
  expect(html).toContain('<div class="question-context"><p>Read <strong>the notes</strong>.</p><ul><li>Check the logs</li><li>[x](http://a&quot; onmouseover=&quot;x)</li></ul></div>');
  expect((await f.board(h)).cards.find((card: { id: string }) => card.id === id)).toMatchObject({
    live_line: line, question: asked.question, context: asked.context,
  });
});

test("board lists newest activity first", async () => {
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
  // Pin activity times: the first card's question is newest, then the second's.
  await f.pool.query(
    "UPDATE cards SET updated_at='2026-01-01T00:00:00Z' WHERE id IN ($1,$2,$3)",
    [first, second, third],
  );
  await f.pool.query(
    "UPDATE questions SET asked_at=CASE WHEN card_id=$1 THEN '2026-01-03T00:00:00Z'::timestamptz ELSE '2026-01-02T00:00:00Z'::timestamptz END WHERE card_id IN ($1,$2)",
    [first, second],
  );
  expect((await f.board(h)).cards.map((x: { id: string }) => x.id)).toEqual([
    first,
    second,
    third,
  ]);
});

test("update changes the stage clock only when the current stage changes", async () => {
  const h = await f.human(32);
  const { client } = await f.bot(h);
  const workstream_id = (await call(client, "start_workstream", { subject: "Release" })).result.id;
  const update = (args = {}) => call(client, "update", { workstream_id, line: "Checking", ...args });
  const card = async () => (await f.board(h)).cards[0];
  const html = async () => (await f.req("/", { headers: { cookie: h.cookie } })).text();
  const empty = { stages: null, stage_index: null, stage_updated_at: null };
  await update();
  expect(await card()).toMatchObject({ ...empty, live_line: "Checking" });
  expect(await html()).not.toContain("in stage ");

  const stages = ["Audit", "<Edit>&", "Tests"];
  await update({ stages, stage: 1 });
  expect(await card()).toMatchObject({ stages, stage_index: 1, stage_updated_at: expect.any(String) });
  await f.pool.query("UPDATE cards SET stage_updated_at=now()-interval '4 minutes' WHERE id=$1", [workstream_id]);
  const since = (await card()).stage_updated_at;
  await update({ line: "Still editing" });
  expect(await card()).toMatchObject({ stages, stage_index: 1, stage_updated_at: since, live_line: "Still editing" });
  await update({ stages, stage: "<Edit>&" });
  expect((await card()).stage_updated_at).toBe(since);
  const page = await html();
  expect(page).toContain('aria-current="step">&lt;Edit&gt;&amp;');
  expect(page).toContain("in stage 4m");
  expect(page).toContain('class="age">just now');
  await update({ stages: ["\u{20000}", ...stages], stage: "<Edit>&" });
  expect(await card()).toMatchObject({ stage_index: 2, stage_updated_at: since });
  await update({ stages });
  expect(await card()).toMatchObject({ stage_index: 1, stage_updated_at: since });
  await update({ stage: "Tests" });
  const next = await card();
  expect(next).toMatchObject({ stages, stage_index: 2, stage_updated_at: next.live_line_at });
  expect(next.stage_updated_at).not.toBe(since);
  await update({ stage: 0 });
  expect((await card()).stage_index).toBe(0);
  for (const clear of [null, []]) {
    await update({ stages: clear });
    expect(await card()).toMatchObject(empty);
    await update({ stages });
    expect(await card()).toMatchObject({ stages, stage_index: 0, stage_updated_at: expect.any(String) });
  }
});

test("invalid stage updates leave the whole card unchanged", async () => {
  const h = await f.human(33);
  const { client } = await f.bot(h);
  const workstream_id = (await call(client, "start_workstream", { subject: "Build" })).result.id;
  const args = { workstream_id, line: "Invalid", project: "Other", name: "Other" };
  expect((await call(client, "update", { ...args, stage: 0 })).error).toMatch(/stage/i);
  await call(client, "update", { workstream_id, line: "Running", stages: ["Build", "Test"] });
  const before = await f.board(h);
  for (const input of [{ stage: 2 }, { stage: "test" }, { stages: ["Review"], stage: 1 },
    { stage: -1 }, { stage: 1.5 }, { stages: Array(9).fill("Test") }, { stages: [""] },
    { stages: ["A".repeat(25)] }, { stages: ["A\nB"] }, { stages: ["A\u007f"] },
    { stages: ["\u200b"] }, { stages: ["\u2800"] }, { stages: [" \u200d\ufe0f"] },
    { stages: ["A\ud800"] }, { stages: ["\udc00B"] }]) {
    const response = await client.callTool({ name: "update", arguments: { ...args, ...input } });
    expect(response.isError).toBe(true);
    expect((response.content as { text: string }[])[0].text).toMatch(/stage/i);
  }
  expect(await f.board(h)).toEqual(before);
});

test("discovery exposes the tools, instructions, setup prompt and schema", async () => {
  const h = await f.human(24),
    { client: c } = await f.bot(h);
  const response = await f.req("/", { headers: { cookie: h.cookie } });
  expect(response.status).toBe(200);
  const setup = (await response.text()).match(/<code id="setup-text">([\s\S]*?)<\/code>/)?.[1];
  expect(setup).toContain(helperRule.replaceAll("'", "&#39;"));
  expect((await call(c, "check_answers")).rules).toContain(helperRule);
  const { tools } = await c.listTools();
  expect(tools.map((x) => x.name).sort()).toEqual([
    "ack_decision",
    "add_context",
    "ask",
    "check_answers",
    "get_decisions",
    "get_push_webhook",
    "list_stale_cards",
    "list_unhandled_answers",
    "post_item",
    "set_avatar",
    "set_board_theme",
    "set_push_owners",
    "set_push_webhook",
    "set_status",
    "start_workstream",
    "update",
  ]);
  expect(tools.find(tool => tool.name === "list_unhandled_answers")?.annotations?.readOnlyHint).not.toBe(true);
  const update = tools.find(tool => tool.name === "update")!;
  expect(update.inputSchema.required).toEqual(["workstream_id", "line"]);
  expect(update.inputSchema.properties).toMatchObject({
    stages: expect.any(Object), stage: expect.any(Object), goal: expect.any(Object),
    summary: expect.any(Object), next: expect.any(Object), deliverable: expect.any(Object),
  });
  expect(tools.find(tool => tool.name === "start_workstream")?.inputSchema.properties).toHaveProperty("goal");
  expect(tools.find((tool) => tool.name === "set_avatar")?.description).toBe(
    "Send your app icon as a PNG. Call this when check_answers returns avatar_missing, or when the user asks you to update your sima icon.",
  );
  expect(tools.find((tool) => tool.name === "set_status")?.description).toContain(
    'Use progress, review, or done when the owner already answered in chat. This closes an open question on the card as "answered in chat". Do not move a card on while the owner has not answered its question.',
  );
  const theme = tools.find(tool => tool.name === "set_board_theme");
  expect(theme?.inputSchema.required).toEqual(["name"]);
  expect(Object.keys(theme?.inputSchema.properties ?? {}).sort()).toEqual(["accent", "font", "font_size", "mode", "name"]);
  expect(theme?.description).toContain("Change the board look only when the human asks.");
  expect(c.getInstructions()).not.toContain("Change the board look");
  for (const tool of tools.filter(tool => tool.name !== "set_board_theme"))
    expect(tool.description).not.toContain("Change the board look");
  expect(c.getInstructions()).toContain("Start one workstream for each separate task or goal.");
  const setupSection = "Setup\nWhen the board owner says “Set up sima”, save these rules where they load on each turn.";
  expect(c.getInstructions()).toContain(setupSection);
  expect(c.getInstructions()).not.toMatch(/todo|to-do|parked/i);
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
    for (const tool of tools) {
      if (tool.name === "set_avatar") continue;
      if (line === "Always pass your own bot name in name." &&
          tool.name !== "start_workstream" && tool.name !== "update" && tool.name !== "add_context") {
        expect(tool.description).not.toContain(line);
      } else {
        expect(tool.description).toContain(line);
      }
    }
  }
  expect((await c.listPrompts()).prompts).toEqual([
    expect.objectContaining({ name: "sima_setup" }),
  ]);
  const prompt = await c.getPrompt({ name: "sima_setup" });
  const content = prompt.messages[0].content;
  expect(content.type).toBe("text");
  if (content.type === "text") {
    expect(content.text).toContain(f.base + "/mcp");
    expect(content.text).toContain("instructions:\n\nSave these rules where they load on every turn, before you call any sima tool. For example, use your client's saved connector instructions, your system prompt, or a memory that always loads. Tool descriptions load only when you call a tool, so they are not enough.\n\nsima shows the human");
    expect(content.text).toContain("Start one workstream for each separate task or goal.");
    expect(content.text).toContain(setupSection);
    expect(content.text).toMatch(/sima shows the human.*Setup\nWhen the board owner.*progress \(In progress\).*Keep your workstream cards current/s);
    expect(content.text).toContain("Check get_push_webhook first. If active, use set_push_owners to change the list.");
    for (const line of rule) expect(content.text).toContain(line);
  }
  expect((await c.listResources()).resources).toEqual([
    expect.objectContaining({ uri: "sima://schema" }),
  ]);
  const schema = await c.readResource({ uri: "sima://schema" });
  expect(schema.contents[0]).toMatchObject({ text: expect.stringContaining("stages, stage_index, stage_updated_at") });
  expect(schema.contents[0]).toMatchObject({
    uri: "sima://schema",
    text: expect.stringContaining("kind (workstream)"),
  });
});

test("STE rule reaches the rules, the setup text and the update tool description", async () => {
  const h = await f.human(30),
    { client: c } = await f.bot(h);
  expect((await call(c, "check_answers")).rules).toContain(steRule);
  const response = await f.req("/", { headers: { cookie: h.cookie } });
  expect(response.status).toBe(200);
  const setup = (await response.text()).match(/<code id="setup-text">([\s\S]*?)<\/code>/)?.[1];
  expect(setup).toContain(steRule);
  const { tools } = await c.listTools();
  expect(tools.find((tool) => tool.name === "update")?.description).toContain(steRule);
  const markdown = "You can use Markdown links, bullet and numbered lists, line breaks, bold, italic, and inline code.";
  for (const [name, fields] of [["update", ["line"]], ["set_status", ["need"]], ["ask", ["question", "context"]]] as const) {
    const tool = tools.find((entry) => entry.name === name);
    expect(tool?.description).toContain(markdown);
    for (const field of fields) {
      expect(tool?.inputSchema.properties?.[field]).toMatchObject({
        description: field === "context" ? markdown : "Use ASD-STE100. " + markdown,
      });
    }
  }
  const described = tools.flatMap((tool) =>
    Object.entries(tool.inputSchema.properties ?? {})
      .filter(([, schema]) => (schema as { description?: string }).description?.startsWith("Use ASD-STE100."))
      .map(([parameter]) => `${tool.name}.${parameter}`),
  );
  expect(described.sort()).toEqual([
    "ask.question",
    "set_status.need",
    "start_workstream.subject",
    "update.line",
  ]);
});

test("replaces open questions, prevents status changes, and closes removed bot cards", async () => {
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
        arguments: { workstream_id: id, line: "a\u2028b" },
      })
    ).isError,
  ).toBe(true);
  expect((await call(c, "check_answers")).unread_answers).toMatchObject([
    { id: q, answer: "ok" },
  ]);
  expect(
    (await call(c, "set_status", { workstream_id: id, status: "done" })).result,
  ).toEqual({ id });
  const pending = (await call(c, "ask", question(id))).result.id;
  const progress = (await call(c, "start_workstream", { subject: "Progress" })).result.id;
  const review = (await call(c, "start_workstream", { subject: "Review" })).result.id;
  await call(c, "set_status", { workstream_id: review, status: "review" });
  const done = (await call(c, "start_workstream", { subject: "Done" })).result.id;
  await call(c, "set_status", { workstream_id: done, status: "done" });
  await f.api(h, "/bots/" + b.id, {}, "POST");
  const cards = (await f.board(h)).cards;
  for (const closed of [id, progress, review]) {
    expect(cards.find((x: {id: string}) => x.id === closed)).toMatchObject({
      status: "done", live_line: "bot removed", question_id: null,
    });
  }
  expect(cards.find((x: {id: string}) => x.id === done)).toMatchObject({ live_line: null });
  expect((await f.pool.query("SELECT answered_at,delivered_at FROM questions WHERE id=$1", [pending])).rows[0]).toMatchObject({
    answered_at: expect.any(Date), delivered_at: expect.any(Date),
  });
});

test("recent Done cards and all pending answers", async () => {
  const h = await f.human(26),
    b = await f.bot(h),
    c = b.client;
  const id = (await call(c, "start_workstream", { subject: "Work" })).result.id;
  const w = (await f.board(h)).cards[0].workspace_id;
  await f.pool.query(
    "INSERT INTO cards(workspace_id,kind,subject,status,creator_kind,creator_name) SELECT $1,'thread','Done','done','human','human' FROM generate_series(1,101)",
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

test("no-routines rule reaches the tool response rules and the bot setup page", async () => {
  const h = await f.human(31),
    { client: c } = await f.bot(h);
  expect((await call(c, "check_answers")).rules).toContain(noRoutinesRule);
  const response = await f.req("/", { headers: { cookie: h.cookie } });
  expect(response.status).toBe(200);
  const setup = (await response.text()).match(/<code id="setup-text">([\s\S]*?)<\/code>/)?.[1];
  expect(setup).toContain(noRoutinesRule);
});
