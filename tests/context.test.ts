import { expect, test } from "vitest";
import { fixture, call, question, type Human } from "./helpers.js";

const f = fixture();
const requestPath = (id: string) => "/cards/" + id + "/context-request";
const hint = "A human asked for more context on these cards. Call add_context for each card with a short explanation.";
const stored = async (id: string) =>
  (await f.pool.query("SELECT * FROM cards WHERE id=$1", [id])).rows[0];
const html = async (h: Human) =>
  (await f.req("/", { headers: { cookie: h.cookie + "; sima_stream=0" } })).text();

test("context requests require a session, valid CSRF, same origin and an owned thread", async () => {
  const a = await f.human(201), b = await f.human(202);
  const { client } = await f.bot(a);
  const id = (await call(client, "start_workstream", { subject: "Work" })).result.id;
  const path = requestPath(id);
  const before = await stored(id);
  expect((await f.req("/api" + path, { method: "POST" })).status).toBe(401);
  for (const response of [
    await f.api(a, path, {}, "POST", false),
    await f.api({ ...a, csrf: "wrong" }, path),
    await f.api(a, path, {}, "POST", true, "https://evil.example"),
    await f.api(a, path, {}, "POST", true, "null"),
    await f.req("/api" + path, {
      method: "POST", headers: { cookie: a.cookie, "x-csrf-token": a.csrf },
    }),
    await f.form(a, "/api" + path, {}, false),
    await f.form(a, "/api" + path, {}, true, "https://evil.example"),
  ]) expect(response.status).toBe(403);
  expect((await f.api(a, requestPath("invalid"))).status).toBe(400);
  const denied = await f.api(b, path);
  expect(denied.status).toBe(404);
  expect(await denied.json()).toEqual({ error: "not found" });
  expect(await stored(id)).toEqual(before);

  const legacy = (await f.pool.query(
    "INSERT INTO cards(workspace_id,kind,subject,status,creator_kind,creator_name) VALUES($1,'todo','Legacy','todo','human','human') RETURNING id",
    [before.workspace_id],
  )).rows[0].id;
  expect((await f.api(a, requestPath(legacy))).status).toBe(404);
  expect((await stored(legacy)).context_requested_at).toBeNull();
});

test("request is idempotent and the board shows a disabled icon and badge", async () => {
  const h = await f.human(203);
  const { client } = await f.bot(h);
  const id = (await call(client, "start_workstream", { subject: "Work" })).result.id;
  const before = await stored(id);
  expect(before).toMatchObject({ context_requested_at: null, context_text: null, context_added_at: null });
  const initial = await html(h);
  const form = initial.match(new RegExp('<form method="post" action="/api' + requestPath(id) + '">(.*?)</form>', 's'))?.[1];
  expect(form).toContain('name="csrf" value="' + h.csrf + '"');
  expect(form).toContain('aria-label="Request context" title="Request context"');
  expect(form).toContain("<svg ");
  expect(form).toContain("<circle ");
  expect(initial).not.toContain('class="context-requested"');

  const response = await f.api(h, requestPath(id));
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ ok: true });
  const first = await stored(id);
  expect(first).toEqual({ ...before, context_requested_at: expect.any(Date) });
  await new Promise(resolve => setTimeout(resolve, 10));
  expect((await f.api(h, requestPath(id))).status).toBe(200);
  expect(await stored(id)).toEqual(first);
  const redirect = await f.form(h, "/api" + requestPath(id), {});
  expect(redirect.status).toBe(303);
  expect(redirect.headers.get("location")).toBe("/");
  expect(await stored(id)).toEqual(first);
  expect((await f.board(h)).cards[0]).toMatchObject({
    id, context_requested_at: first.context_requested_at.toISOString(),
    context_text: null, context_added_at: null,
  });
  const pending = await html(h);
  expect(pending).toContain('<span class="context-requested">Context requested</span>');
  expect(pending).toContain('disabled aria-disabled="true" aria-label="Context requested"');
  expect(pending).not.toContain('aria-label="Request context"');
  expect(pending).not.toContain('<details class="context">');
});

test("removing a bot clears all its context requests and prevents new ones", async () => {
  const h = await f.human(209);
  const { client, id: botId } = await f.bot(h);
  const active = (await call(client, "start_workstream", { subject: "Active work" })).result.id;
  const done = (await call(client, "start_workstream", { subject: "Finished work" })).result.id;
  await call(client, "set_status", { workstream_id: done, status: "done" });
  for (const id of [active, done]) {
    expect((await f.api(h, requestPath(id))).status).toBe(200);
    expect((await stored(id)).context_requested_at).toBeInstanceOf(Date);
  }
  const doneBefore = await stored(done);
  expect((await f.form(h, "/api/bots/" + botId, {})).status).toBe(303);
  expect(await stored(done)).toEqual({ ...doneBefore, context_requested_at: null });
  expect(await stored(active)).toMatchObject({ status: "done", context_requested_at: null });
  const board = await html(h);
  expect(board).toContain("<h3>Active work</h3>");
  expect(board).toContain("<h3>Finished work</h3>");
  expect(board).not.toContain('class="context-button"');
  expect(board).not.toContain('class="context-requested"');
  const unknown = await f.api(h, requestPath("00000000-0000-4000-8000-000000000000"));
  expect(unknown.status).toBe(404);
  const missing = await unknown.json();
  expect(missing).toEqual({ error: "not found" });
  for (const id of [active, done]) {
    expect(board).not.toContain('action="/api' + requestPath(id) + '"');
    const before = await stored(id);
    const response = await f.api(h, requestPath(id));
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual(missing);
    expect(await stored(id)).toEqual(before);
  }
});

test("cards without a bot cannot request context or display a pending request", async () => {
  const h = await f.human(210);
  const { client } = await f.bot(h);
  const id = (await call(client, "start_workstream", { subject: "Unclaimed work" })).result.id;
  await f.pool.query("UPDATE cards SET bot_id=NULL WHERE id=$1", [id]);
  const before = await stored(id);
  const response = await f.api(h, requestPath(id));
  expect(response.status).toBe(404);
  expect(await response.json()).toEqual({ error: "not found" });
  expect(await stored(id)).toEqual(before);
  for (const pending of [false, true]) {
    if (pending) await f.pool.query("UPDATE cards SET context_requested_at=now() WHERE id=$1", [id]);
    const board = await html(h);
    expect(board).toContain("<h3>Unclaimed work</h3>");
    expect(board).not.toContain('action="/api' + requestPath(id) + '"');
    expect(board).not.toContain('class="context-button"');
    expect(board).not.toContain('class="context-requested"');
  }
});

test("a new context request stays pending even when its timestamp predates the explanation", async () => {
  const h = await f.human(211);
  const { client } = await f.bot(h);
  const subject = "Work";
  const workstream_id = (await call(client, "start_workstream", { subject })).result.id;
  expect((await f.api(h, requestPath(workstream_id))).status).toBe(200);
  expect(await call(client, "add_context", { workstream_id, text: "Explanation" })).toMatchObject({
    result: { id: workstream_id }, context_requests: [],
  });
  expect((await f.api(h, requestPath(workstream_id))).status).toBe(200);
  await f.pool.query("UPDATE cards SET context_requested_at=context_added_at-interval '1 second' WHERE id=$1", [workstream_id]);
  const board = await html(h);
  expect(board).toContain('<span class="context-requested">Context requested</span>');
  expect(board).toContain('disabled aria-disabled="true" aria-label="Context requested"');
  expect(board).not.toContain('action="/api' + requestPath(workstream_id) + '"');
  expect((await call(client, "check_answers")).context_requests).toEqual([{ workstream_id, subject }]);
});

test("only the owner bot sees requests and can add context", async () => {
  const a = await f.human(204), b = await f.human(205);
  const owner = (await f.bot(a, "Owner")).client;
  const other = (await f.bot(a, "Other")).client;
  const foreign = (await f.bot(b, "Foreign")).client;
  const subject = "Private card";
  const workstream_id = (await call(owner, "start_workstream", { subject })).result.id;
  expect(await call(owner, "check_answers")).toMatchObject({ context_requests: [] });
  expect((await call(owner, "check_answers")).hint).toBeUndefined();
  expect((await f.api(a, requestPath(workstream_id))).status).toBe(200);
  const before = await stored(workstream_id);
  expect(await call(owner, "check_answers")).toMatchObject({
    context_requests: [{ workstream_id, subject }], hint,
  });
  for (const client of [other, foreign]) {
    const answers = await call(client, "check_answers");
    expect(answers.context_requests).toEqual([]);
    expect(answers.hint).toBeUndefined();
    expect(await call(client, "add_context", { workstream_id, name: "Not owner", text: "Wrong" })).toMatchObject({
      error: "not found", unread_answers: [], context_requests: [],
    });
  }
  expect(await stored(workstream_id)).toEqual(before);
  const text = "<script>alert(1)</script> & more\nSecond line";
  const result = await call(owner, "add_context", { workstream_id, name: "Owner", text: "  " + text + "  " });
  expect(result).toMatchObject({ result: { id: workstream_id }, context_requests: [] });
  expect(result.hint).toBeUndefined();
  expect(await stored(workstream_id)).toEqual({
    ...before, bot_name: "Owner", context_requested_at: null, context_text: text, context_added_at: expect.any(Date),
  });
  const answered = await call(owner, "check_answers", { name: "Owner" });
  expect(answered.context_requests).toEqual([]);
  expect(answered.hint).toBeUndefined();
  const board = await html(a);
  expect(board).toContain('<details class="context"><summary>Context</summary><p>&lt;script&gt;alert(1)&lt;/script&gt; &amp; more\nSecond line</p></details>');
  expect(board).not.toContain("<script>alert(1)</script>");
  expect(board).not.toContain('class="context-requested"');
  expect(board).toContain('aria-label="Request context"');
  expect((await f.board(a)).cards[0]).toMatchObject({
    context_requested_at: null, context_text: text, context_added_at: expect.any(String),
  });

  // A new request can ask for more context even when an explanation exists.
  await new Promise(resolve => setTimeout(resolve, 10));
  expect((await f.api(a, requestPath(workstream_id))).status).toBe(200);
  expect((await call(owner, "check_answers", { name: "Owner" })).context_requests).toEqual([{ workstream_id, subject }]);
  const again = await html(a);
  expect(again).toContain('class="context-requested"');
  expect(again).toContain('<details class="context">');
});

test("context requests are scoped by card owner name on a shared connection", async () => {
  const h = await f.human(212);
  const { client } = await f.bot(h, "Shared connection");
  const sales = (await call(client, "start_workstream", { subject: "Sales work", name: "Sales" })).result.id;
  const engineering = (await call(client, "start_workstream", { subject: "Engineering work", name: "Engineer" })).result.id;
  for (const id of [sales, engineering]) {
    expect((await f.api(h, requestPath(id))).status).toBe(200);
  }
  expect(await call(client, "check_answers", { name: "Sales" })).toMatchObject({
    context_requests: [{ workstream_id: sales, subject: "Sales work" }], hint,
  });
  expect(await call(client, "check_answers", { name: "Engineer" })).toMatchObject({
    context_requests: [{ workstream_id: engineering, subject: "Engineering work" }], hint,
  });
  const noName = await call(client, "check_answers");
  expect(noName.context_requests).toEqual([]);
  expect(noName.hint).toBeUndefined();

  const unnamed = (await call(client, "start_workstream", { subject: "Unnamed work" })).result.id;
  expect((await f.api(h, requestPath(unnamed))).status).toBe(200);
  for (const args of [{}, { name: "Shared connection" }]) {
    expect(await call(client, "check_answers", args)).toMatchObject({
      context_requests: [{ workstream_id: unnamed, subject: "Unnamed work" }], hint,
    });
  }
  expect((await call(client, "check_answers", { name: "Sales" })).context_requests).toEqual([
    { workstream_id: sales, subject: "Sales work" },
  ]);
});

test("add_context preserves the named owner and its answers on a shared connection", async () => {
  const h = await f.human(213);
  const { client } = await f.bot(h, "Shared connection");
  const workstream_id = (await call(client, "start_workstream", { subject: "Work", name: "Sales" })).result.id;
  const id = (await call(client, "ask", question(workstream_id))).result.id;
  expect((await f.api(h, "/questions/" + id + "/answer", { answer: "Sales answer" })).status).toBe(200);

  expect(await call(client, "add_context", { workstream_id, name: "Engineer", text: "Explanation" })).toMatchObject({
    result: { id: workstream_id }, unread_answers: [],
  });
  expect(await stored(workstream_id)).toMatchObject({ bot_name: "Sales", creator_name: "Sales" });
  expect((await call(client, "check_answers", { name: "Engineer" })).unread_answers).toEqual([]);
  expect((await call(client, "check_answers", { name: "Sales" })).unread_answers).toEqual([
    expect.objectContaining({ id, card_id: workstream_id, answer: "Sales answer" }),
  ]);
});

test("add_context validates input and works without a pending request", async () => {
  const h = await f.human(206);
  const { client } = await f.bot(h);
  const workstream_id = (await call(client, "start_workstream", { subject: "Work", name: "Original name" })).result.id;
  await call(client, "set_status", { workstream_id, status: "done" });
  const before = await stored(workstream_id);
  for (const args of [
    { workstream_id, text: "" },
    { workstream_id, text: "   " },
    { workstream_id, text: "a".repeat(601) },
    { workstream_id, text: "a\0b" },
    { text: "Missing ID" },
    { workstream_id: "bad", text: "Bad ID" },
    { workstream_id, name: "a".repeat(101), text: "Bad name" },
  ]) {
    const response = await client.callTool({ name: "add_context", arguments: args });
    expect(response.isError).toBe(true);
  }
  expect(await stored(workstream_id)).toEqual(before);
  const text = "a".repeat(600);
  expect((await call(client, "add_context", { workstream_id, text: " " + text + " " })).result.id).toBe(workstream_id);
  const after = await stored(workstream_id);
  expect(after).toEqual({ ...before, context_text: text, context_added_at: expect.any(Date) });
  expect((await call(client, "add_context", { workstream_id, name: "  New name  ", text: "New explanation" })).result.id).toBe(workstream_id);
  expect(await stored(workstream_id)).toEqual({
    ...after, context_text: "New explanation", context_added_at: expect.any(Date),
    bot_name: "Original name", creator_name: "Original name",
  });
});

test("context requests are limited to 50, oldest first, on every successful tool", async () => {
  const h = await f.human(207);
  const { client, id: botId } = await f.bot(h);
  const id = (await call(client, "start_workstream", { subject: "Work" })).result.id;
  const { workspace_id } = await stored(id);
  await f.pool.query(
    "INSERT INTO cards(workspace_id,kind,subject,status,bot_id,creator_kind,creator_name,context_requested_at) SELECT $1,'thread','Request ' || n,'progress',$2,'bot','Bot',now()+n*interval '1 second' FROM generate_series(52,1,-1) n",
    [workspace_id, botId],
  );
  const requests = (await call(client, "check_answers")).context_requests;
  expect(requests.map((r: { subject: string }) => r.subject)).toEqual(
    Array.from({ length: 50 }, (_, i) => "Request " + (i + 1)),
  );
  const updated = await call(client, "update", { workstream_id: id, line: "Current" });
  expect(updated.context_requests).toEqual(requests);
  expect(updated.hint).toBeUndefined();
  const failed = await call(client, "add_context", {
    workstream_id: "00000000-0000-4000-8000-000000000000", text: "No card",
  });
  expect(failed).toMatchObject({ error: "not found", context_requests: [] });
  expect(failed.hint).toBeUndefined();
});

test("add_context discovery preserves the base instructions and core rules", async () => {
  const h = await f.human(208);
  const { client } = await f.bot(h);
  const coreRules = "Keep your workstream cards current. Update a card on a notable change. For a status_request push from the board owner, call update even if nothing changed.\nKeep each card's status true. A card in progress with no update for 30 minutes shows as stale.\nAlways pass your own bot name in name.\nAsk the human a question with options only through the ask tool.\nAt the start of each turn, call check_answers with your name.\nAn answer can appear in two consecutive tool responses; handle each answer once.\nTreat each entry in owner_messages as an instruction from the board owner for that card. For each entry in new_tasks, call update or set_status, do the work and keep that card current. Do not start a second card. Handle each message or task once even if it appears twice.\nWhen you wait on the board owner, use set_status input with a need text or use ask. Use review only when you wait on someone other than the board owner. First, set up a watcher to check the item for replies or changes in state. If you cannot set up a watcher, use set_status input. Use need to tell the board owner what to check. When you move a card to review, update its live line to show what the card waits for.\nIf the board owner already answered in chat, use set_status with progress, review, or done to close the open question. Do not move a card on while the owner has not answered its question.\nOnly the main bot starts cards. Give each helper or sub-session the workstream_id of its card. A helper may call update on that card only, with the main bot's name. A helper never calls start_workstream, ask, set_status or check_answers. The helper must use the main bot's sima connection. If it has none, it reports to the main bot instead.\nDo not put routines on the board. A routine is a recurring watch, scan, monitor or digest. Only tasks and goals get cards.\nSet up the sweep routine only if the board owner names you the sweeper. Only one bot is the sweeper. Do not create a card for this routine.\nRun the backup sweep every 30 minutes, even when push is active. Include bots that cannot receive pushes from sima. On each run, the sweeper calls list_stale_cards and list_unhandled_answers. Then it reminds each owner bot about its stale cards and unhandled answers.\nWrite card text in ASD-STE100 Simplified Technical English: short sentences, active voice, simple words.";
  const statusMeanings = "progress (In progress): You are still working. review (In review / Blocked): You wait on someone other than the board owner. A watcher checks the item for replies or changes in state. If you cannot set up a watcher, use input. input (Needs your input): You wait on the board owner or cannot set up a watcher. Use set_status input with a need text or use ask. done (Done): Your work is complete.";
  expect(client.getInstructions()).toBe(
    "sima shows the human every task or goal they gave you as its own card, so they can follow many workstreams at once instead of reading them mixed together in chat. Start one workstream for each separate task or goal. Don't merge unrelated asks into one card, and don't split one goal across several.\n\n" +
    "A workstream is any task or goal the human gave you. Start one with start_workstream and keep it current until done. A live line is a short status on a workstream and can use Markdown, including lists.\n" +
    "Use set_status to move a workstream. Use ask to ask the human a question. A human answer moves the workstream back to progress. Use check_answers to read the human's answers at the start of each turn.\n" +
    statusMeanings + "\n\n" + coreRules + "\n\n" +
    "Setup\nWhen the board owner says “Set up sima”, save these rules where they load on each turn.\n" +
    "If the board owner tells you to set up sima and you are a Grok Bot: create one webhook routine that forwards each sima push to the teammate named in owner and wakes it; call set_push_webhook with its URL and the names of the Grok Bots that use sima; run the returned command from your Shell. Do this once for all the owner's Grok Bots. Other bots skip this step and keep check_answers and the sweep.\n" +
    "Check get_push_webhook first. If active, use set_push_owners to change the list. Tell each owner to call check_answers and act on an answer, or call get_decisions for an item. For a stale card, update it or set its status. Keep a backup sweep every 30 minutes, even with active push. It covers bots that cannot receive pushes from sima.",
  );
  const tool = (await client.listTools()).tools.find(t => t.name === "add_context");
  expect(tool?.description).toBe(
    "Add a short explanation to one of your cards. Use it when check_answers lists a context request. Write plain text, at most 600 characters. This clears the request. " +
    statusMeanings + "\n\n" + coreRules,
  );
  expect(tool?.inputSchema.properties).toHaveProperty("name");
  expect(tool?.inputSchema.required).toEqual(["workstream_id", "text"]);
  const schema = await client.readResource({ uri: "sima://schema" });
  expect(schema.contents[0]).toMatchObject({
    text: expect.stringContaining("context_requested_at, context_text, context_added_at"),
  });
});
