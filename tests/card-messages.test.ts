import { expect, test } from "vitest";
import { migrate } from "../src/db.js";
import { recordStale } from "../src/event-log.js";
import { call, callSweepTool, fixture, question, type Human } from "./helpers.js";

const f = fixture();
const notes = (id: string) => "/cards/" + id + "/messages";
async function html(h: Human) {
  return (await f.req("/", { headers: { cookie: h.cookie + "; sima_stream=0" } })).text();
}

test("022 applies on a fresh database and keeps existing cards and history when upgrading from 021", async () => {
  const h = await f.human(1);
  const { client } = await f.bot(h);
  const workstream_id = (await call(client, "start_workstream", { subject: "Guide" })).result.id;
  await call(client, "update", { workstream_id, line: "Writing" });
  const [before] = (await f.board(h)).cards;
  expect(before).toMatchObject({ assigned_at: null, assigned_seen_at: null });
  await f.pool.query(`
    DROP TABLE owner_messages;
    ALTER TABLE cards DROP COLUMN assigned_at, DROP COLUMN assigned_seen_at;
    DELETE FROM schema_migrations WHERE name='022_card_messages_and_tasks.sql'`);
  await migrate(f.pool);
  expect((await f.board(h)).cards).toEqual([before]);
  expect((await f.api(h, notes(workstream_id), { body: "Keep it short" })).status).toBe(200);
  expect((await f.pool.query("SELECT line FROM card_history WHERE card_id=$1 ORDER BY id", [workstream_id])).rows)
    .toEqual([{ line: "Writing" }, { line: "Keep it short" }]);
  await f.pool.query("DELETE FROM cards WHERE id=$1", [workstream_id]);
  expect((await f.pool.query("SELECT id FROM owner_messages WHERE card_id=$1", [workstream_id])).rowCount).toBe(0);
});

test("a note keeps a stale card stale and leaves the question and answer buttons alone", async () => {
  const h = await f.human(2);
  const { client, id } = await f.bot(h);
  const workstream_id = (await call(client, "start_workstream", { subject: "Guide" })).result.id;
  await call(client, "update", { workstream_id, line: "Still writing" });
  await f.pool.query("UPDATE cards SET updated_at=now()-interval '31 minutes' WHERE id=$1", [workstream_id]);
  const before = (await f.board(h)).cards;
  const body = "<script>draft</script>";
  expect((await f.api(h, notes(workstream_id), { body })).status).toBe(200);
  expect((await f.board(h)).cards).toEqual(before);
  const page = await html(h);
  expect(page).toContain("Stale · 31m");
  expect(page).toContain("Send a note to Bot");
  expect(page).toContain("&lt;script&gt;draft&lt;/script&gt;");
  expect(page).not.toContain(body);
  expect(page).toContain(">Sent<");
  expect((await f.pool.query("SELECT bot_id,kind,body,source FROM owner_messages WHERE card_id=$1", [workstream_id])).rows)
    .toEqual([{ bot_id: id, kind: "follow_up", body, source: "typed" }]);
  expect((await f.pool.query("SELECT author,line,status FROM card_history WHERE card_id=$1 ORDER BY id DESC LIMIT 1", [workstream_id])).rows)
    .toEqual([{ author: "board owner", line: body, status: "progress" }]);
  const asked = await call(client, "ask", question(workstream_id));
  expect(asked.owner_messages).toMatchObject([{ body }]);
  const q = asked.result.id;
  expect((await f.api(h, notes(workstream_id), { body: "Another note", source: "voice" })).status).toBe(200);
  expect((await f.board(h)).cards[0]).toMatchObject({ status: "input", question_id: q, answer: null });
  expect(await html(h)).toContain('name="answer" value="yes"');
  expect((await f.api(h, "/questions/" + q + "/answer", { answer: "yes" })).status).toBe(200);
  const result = await call(client, "check_answers");
  expect(result.unread_answers).toMatchObject([{ answer: "yes" }]);
  expect(result.owner_messages).toMatchObject([{ body }, { body: "Another note", kind: "follow_up" }]);
});

test("board posts require a session, CSRF, valid lengths and a live owner in the same workspace", async () => {
  const h = await f.human(3), other = await f.human(4);
  const { id: bot_id, client } = await f.bot(h);
  const workstream_id = (await call(client, "start_workstream", { subject: "Guide" })).result.id;
  const path = notes(workstream_id);
  const task = { bot_id, title: "Task" };
  for (const [route, body] of [[path, { body: "Details" }], ["/tasks", task]] as const) {
    expect((await f.req("/api" + route, { method: "POST" })).status).toBe(401);
    expect((await f.api(h, route, body, "POST", false)).status).toBe(403);
    expect((await f.api(h, route, body, "POST", true, "https://example.org")).status).toBe(403);
    expect((await f.api(other, route, body)).status).toBe(404);
  }
  for (const args of [{}, { body: " " }, { body: "x".repeat(2001) }, { body: "Hi", source: "unknown" }])
    expect((await f.api(h, path, args)).status).toBe(400);
  for (const args of [{ title: " " }, { title: "x".repeat(201) }, { goal: " " }, { goal: "x".repeat(201) }, { bot_id: "bad" }])
    expect((await f.api(h, "/tasks", { ...task, ...args })).status).toBe(400);
  expect((await f.api(h, "/tasks", { ...task, bot_name: "Unknown" })).status).toBe(404);
  expect((await f.board(h)).cards).toHaveLength(1);
  await call(client, "set_status", { workstream_id, status: "review" });
  expect((await f.api(h, path, { body: "x".repeat(2000) })).status).toBe(200);
  await call(client, "set_status", { workstream_id, status: "done" });
  const item = await call(client, "post_item", { name: "Bot", routine: "Draft", ask: "Review?", artifact: "Text" });
  for (const route of [path, notes(item.result.item_id)]) {
    expect((await f.api(h, route, { body: "Hi" })).status).toBe(404);
    expect(await html(h)).not.toContain('action="/api' + route + '"');
  }
  await f.api(h, "/bots/" + bot_id);
  expect((await f.api(h, "/tasks", task)).status).toBe(404);
});

test("notes and tasks share a 30 per minute limit by session", async () => {
  const h = await f.human(5);
  const { id: bot_id, client } = await f.bot(h);
  const path = notes((await call(client, "start_workstream", { subject: "Plan" })).result.id);
  for (let i = 0; i < 30; i++) expect((await f.api(h, path, { body: "Change " + i })).status).toBe(200);
  const task = { bot_id, title: "Plan" };
  expect((await f.api(h, "/tasks", task)).status).toBe(429);
  expect((await f.api(await f.human(5), "/tasks", task)).status).toBe(200);
});

test("notes and tasks reach only their named connection twice, while the sweep tracks pickup", async () => {
  const h = await f.human(6);
  const { client, id: bot_id } = await f.bot(h, "Shared");
  const other = await f.bot(h, "Other");
  const name = "Writer";
  const workstream_id = (await call(client, "start_workstream", { name, subject: "Guide" })).result.id;
  const body = "Private changes";
  expect((await f.api(h, notes(workstream_id), { body })).status).toBe(200);
  const title = "Plan <script>guide</script>", goal = "Cover <img src=x>";
  const response = await f.api(h, "/tasks", { bot_id, bot_name: name, title, goal });
  expect(response.status).toBe(200);
  const task = (await response.json()).workstream_id;
  const cards = (await f.board(h)).cards;
  expect(cards).toHaveLength(2);
  expect(cards[0]).toMatchObject({ id: task, kind: "workstream", subject: title, goal, status: "progress",
    bot_id, bot_name: name, creator_kind: "human", assigned_at: expect.any(String), assigned_seen_at: null });
  const page = await html(h);
  expect(page).toContain("Waiting for Writer to pick up");
  expect(page).toContain("Plan &lt;script&gt;guide&lt;/script&gt;");
  expect(page).toContain("Cover &lt;img src=x&gt;");
  expect(page).not.toContain(title);
  expect(page).not.toContain(goal);
  const empty = { owner_messages: [], new_tasks: [] };
  for (const [reader, args] of [[client, {}], [client, { name: "Other" }], [other.client, { name }]] as const)
    expect(await call(reader, "check_answers", args)).toMatchObject(empty);
  const sweep = () => callSweepTool(other.client, "list_unhandled_answers", "Other");
  const missing = await sweep();
  expect(missing.unhandled_answers).toMatchObject([{ workstream_id, bot_name: name }, { workstream_id: task, bot_name: name }]);
  expect(JSON.stringify(missing)).not.toContain(body);
  expect(JSON.stringify(missing)).not.toContain(title);
  expect(JSON.stringify(missing)).not.toContain(goal);
  const { owner_messages, new_tasks } = await call(client, "check_answers", { name });
  expect(owner_messages).toEqual([{ message_id: expect.any(String), workstream_id, subject: "Guide",
    kind: "follow_up", body, created_at: expect.any(String) }]);
  expect(new_tasks).toEqual([{ workstream_id: task, subject: title, goal, created_at: cards[0].assigned_at }]);
  expect(await html(h)).toContain(">Read<");
  expect((await call(client, "update", { name, workstream_id: other.id, line: "Wrong" })).error).toBe("not found");
  expect(await call(client, "set_board_theme", { name })).toMatchObject({ owner_messages, new_tasks });
  expect(await call(client, "check_answers", { name })).toMatchObject(empty);
  expect((await f.pool.query("SELECT id FROM owner_messages WHERE bot_id=$1 AND delivered_at IS NULL", [bot_id])).rows).toEqual([]);
  expect((await sweep()).unhandled_answers).toMatchObject([{ workstream_id: task }]);
  expect(await html(h)).toContain("Waiting for Writer to pick up");
  await call(client, "update", { name, workstream_id: task, line: "Writing" });
  expect((await f.board(h)).cards[0].assigned_seen_at).toEqual(expect.any(String));
  expect(await html(h)).not.toContain("Waiting for Writer to pick up");
  expect((await sweep()).unhandled_answers).toEqual([]);
});

test("ask and set_status deliver the card owner's notes and tasks without changing answer delivery", async () => {
  const h = await f.human(11);
  const { client, id: bot_id } = await f.bot(h, "Shared");
  const unnamed = (await call(client, "start_workstream", { subject: "Plan" })).result.id;
  const named = (await call(client, "start_workstream", { subject: "Guide", name: "Writer" })).result.id;
  const q = (await call(client, "ask", question(unnamed))).result.id;
  await f.api(h, "/questions/" + q + "/answer", { answer: "yes" });
  await f.api(h, notes(unnamed), { body: "Plan note" });
  await f.api(h, notes(named), { body: "Guide note" });
  await f.api(h, "/tasks", { bot_id, title: "Plan task" });
  await f.api(h, "/tasks", { bot_id, bot_name: "Writer", title: "Guide task" });

  const writer = { owner_messages: [{ body: "Guide note" }], new_tasks: [{ subject: "Guide task" }] };
  const shared = { owner_messages: [{ body: "Plan note" }], new_tasks: [{ subject: "Plan task" }] };
  const unread_answers = [{ question_id: q, answer: "yes" }];
  expect(await call(client, "ask", question(named))).toMatchObject({ ...writer, unread_answers });
  expect(await call(client, "ask", question(unnamed))).toMatchObject({ ...shared, unread_answers });
  expect(await call(client, "set_status", { workstream_id: named, status: "progress" })).toMatchObject(writer);
  expect(await call(client, "check_answers", { name: "Shared" })).toMatchObject({ ...shared, unread_answers: [] });
  for (const args of [{}, { name: "Writer" }])
    expect(await call(client, "check_answers", args)).toMatchObject({ owner_messages: [], new_tasks: [] });
});

test("a second name can edit a named bot card without reading its note or claiming its assignment", async () => {
  const h = await f.human(12);
  const { client, id: bot_id } = await f.bot(h, "Shared");
  const workstream_id = (await call(client, "start_workstream", { subject: "Guide", name: "Writer" })).result.id;
  await f.api(h, notes(workstream_id), { body: "Guide note" });
  const task = (await (await f.api(h, "/tasks", { bot_id, bot_name: "Writer", title: "Draft" })).json()).workstream_id;
  const other = { workstream_id, name: "Other" };
  const edited = { result: { id: workstream_id }, owner_messages: [], new_tasks: [] };
  expect(await call(client, "update", { ...other, line: "Editing" })).toMatchObject(edited);
  expect(await call(client, "add_context", { ...other, text: "Details" })).toMatchObject(edited);
  expect((await call(client, "update", { ...other, workstream_id: task, line: "Claim" })).error).toBe("not found");
  const pending = { owner_messages: [{ body: "Guide note" }], new_tasks: [{ workstream_id: task }] };
  expect(await call(client, "update", { workstream_id, line: "Done editing" })).toMatchObject(pending);
  expect(await call(client, "add_context", { workstream_id, text: "Ready" })).toMatchObject(pending);
});

test("naming an update cannot redirect queued owner input on an unnamed card", async () => {
  const h = await f.human(10);
  const { client, id: bot_id } = await f.bot(h, "Shared");
  const workstream_id = (await call(client, "start_workstream", { subject: "Plan" })).result.id;
  const task = (await (await f.api(h, "/tasks", { bot_id, title: "Draft" })).json()).workstream_id;
  await f.api(h, notes(workstream_id), { body: "Private note" });
  expect((await call(client, "add_context", { workstream_id: task, text: "More", name: "Other" })).error).toBe("not found");
  expect((await call(client, "update", { workstream_id, line: "Working", name: "Other" })).error).toBe("not found");
  expect(await call(client, "check_answers", { name: "Other" })).toMatchObject({ owner_messages: [], new_tasks: [] });
  expect(await call(client, "check_answers", { name: "Shared" })).toMatchObject({
    owner_messages: [{ body: "Private note" }], new_tasks: [{ workstream_id: task }],
  });
});

test("an unpicked task goes stale after 30 minutes and set_status picks it up once", async () => {
  const h = await f.human(7);
  const { client, id: bot_id } = await f.bot(h);
  const response = await f.api(h, "/tasks", { bot_id, title: "Write" });
  expect(response.status).toBe(200);
  const { workstream_id } = await response.json();
  await f.pool.query("UPDATE cards SET assigned_at=now()-interval '30 minutes',updated_at=now()-interval '30 minutes' WHERE id=$1", [workstream_id]);
  await recordStale(f.pool);
  expect((await f.pool.query("SELECT name FROM mcp_events WHERE card_id=$1 ORDER BY position", [workstream_id])).rows)
    .toEqual([{ name: "card.task_assigned" }, { name: "card.stale" }]);
  expect(await html(h)).toContain("Stale · 30m");
  expect((await call(client, "check_answers")).new_tasks).toMatchObject([{ workstream_id, goal: null }]);
  await call(client, "set_status", { workstream_id, status: "input", need: "Review" });
  const [picked] = (await f.board(h)).cards;
  expect(picked.assigned_seen_at).toEqual(expect.any(String));
  expect((await call(client, "check_answers")).new_tasks).toEqual([]);
  await call(client, "set_status", { workstream_id, status: "review" });
  expect((await f.board(h)).cards[0].assigned_seen_at).toBe(picked.assigned_seen_at);
  expect(await html(h)).not.toContain("Waiting for Bot to pick up");
});

test("all successful tools include scoped delivery without consuming answers during a sweep", async () => {
  const h = await f.human(9);
  const { client, id: bot_id } = await f.bot(h);
  const workstream_id = (await call(client, "start_workstream", { subject: "Plan" })).result.id;
  await f.api(h, notes(workstream_id), { body: "Revise" });
  await f.api(h, "/tasks", { bot_id, title: "Write" });
  const expected = { owner_messages: [{ body: "Revise" }], new_tasks: [{ subject: "Write" }] };
  expect(await callSweepTool(client, "list_stale_cards")).toMatchObject(expected);
  expect(await call(client, "get_push_webhook")).toMatchObject(expected);
  expect(await call(client, "check_answers")).toMatchObject({ owner_messages: [], new_tasks: [] });
});

test("only the oldest 50 notes in a response count as delivered", async () => {
  const h = await f.human(8);
  const { client } = await f.bot(h);
  const id = (await call(client, "start_workstream", { subject: "Edit" })).result.id;
  await f.pool.query(`INSERT INTO owner_messages(workspace_id,card_id,bot_id,kind,body,created_at)
    SELECT workspace_id,id,bot_id,'follow_up',i::text,now()-i*interval '1 minute'
    FROM cards,generate_series(1,51) i WHERE id=$1`, [id]);
  const check = async () => (await call(client, "check_answers")).owner_messages;
  const first = await check();
  expect(first).toHaveLength(50);
  expect(first[0].body).toBe("51");
  expect(first.at(-1).body).toBe("2");
  expect(await check()).toEqual(first);
  expect(await check()).toMatchObject([{ body: "1" }]);
  expect(await check()).toMatchObject([{ body: "1" }]);
  expect(await check()).toEqual([]);
});
