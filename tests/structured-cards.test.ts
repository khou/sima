import { expect, test } from "vitest";
import { migrate } from "../src/db.js";
import { call, fixture } from "./helpers.js";

const f = fixture();

async function renderedCard(cookie: string) {
  const html = await (await f.req("/", { headers: { cookie: cookie + "; sima_stream=0" } })).text();
  return html.match(/<article\b.*?<\/article>/s)![0];
}

async function history(workspace: string, card: string) {
  return (await f.pool.query(
    `SELECT author,line,goal,summary,next_step,status,stage FROM card_history
     WHERE workspace_id=$1 AND card_id=$2 ORDER BY created_at,id`,
    [workspace, card],
  )).rows;
}

test("upgrading from 013 preserves existing cards and line-only updates", async () => {
  const h = await f.human(1);
  const { client } = await f.bot(h);
  const workstream_id = (await call(client, "start_workstream", { subject: "Existing" })).result.id;
  await call(client, "update", { workstream_id, line: "Before" });
  await f.pool.query(`
    DROP TABLE card_history;
    ALTER TABLE cards DROP COLUMN goal, DROP COLUMN summary, DROP COLUMN next_step,
      DROP COLUMN deliverable, DROP COLUMN deliverable_at;
    DELETE FROM schema_migrations WHERE name='021_structured_cards.sql'`);
  await migrate(f.pool);
  const [card] = (await f.board(h)).cards;
  expect(card).toMatchObject({
    live_line: "Before", goal: null, summary: null, next_step: null, deliverable: null, deliverable_at: null,
  });
  expect(await history(card.workspace_id, workstream_id)).toEqual([]);
  expect((await call(client, "update", { workstream_id, line: "After" })).result).toEqual({ id: workstream_id });
  expect(await history(card.workspace_id, workstream_id)).toMatchObject([
    { author: "Bot", line: "After", status: "progress" },
  ]);
  await f.pool.query("DELETE FROM cards WHERE workspace_id=$1 AND id=$2", [card.workspace_id, workstream_id]);
  expect(await history(card.workspace_id, workstream_id)).toEqual([]);
});

test("updates retain omitted fields and record each final status, line and stage", async () => {
  const h = await f.human(2);
  const { client } = await f.bot(h);
  const workstream_id = (await call(client, "start_workstream", {
    subject: "Guide", goal: "Explain setup", name: "Writer",
  })).result.id;
  const card = async () => (await f.board(h)).cards[0];
  const started = await card();
  expect(started.goal).toBe("Explain setup");
  expect(await history(started.workspace_id, workstream_id)).toEqual([]);
  const fields = { goal: "Explain installation", summary: "**Drafted**", next_step: "Review" };
  await call(client, "update", {
    workstream_id, line: "Writing", goal: fields.goal, summary: fields.summary, next: fields.next_step,
    deliverable: "*Guide*", stages: ["Plan", "Write"], stage: 1,
  });
  const updated = await card();
  expect(updated).toMatchObject({ ...fields, deliverable: "*Guide*", deliverable_at: expect.any(String) });
  await call(client, "update", { workstream_id, line: "Ready" });
  expect(await card()).toMatchObject({
    ...fields, live_line: "Ready", deliverable: "*Guide*", deliverable_at: updated.deliverable_at,
  });
  await call(client, "set_status", { workstream_id, status: "input", need: "Review?" });
  await call(client, "set_status", { workstream_id, status: "done" });
  await call(client, "update", { workstream_id, line: "Archived", deliverable: null });
  expect(await card()).toMatchObject({ ...fields, deliverable: null, deliverable_at: null });
  const snapshot = { ...fields, author: "Writer", stage: "Write" };
  expect(await history(updated.workspace_id, workstream_id)).toEqual([
    { ...snapshot, line: "Writing", status: "progress" },
    { ...snapshot, line: "Ready", status: "progress" },
    { ...snapshot, line: "Ready", status: "input" },
    { ...snapshot, line: "Question closed as answered in chat: Review?", status: "done" },
    { ...snapshot, line: "Archived", status: "done" },
  ]);
});

test("each card keeps its 100 newest snapshots, breaking timestamp ties by ID", async () => {
  const h = await f.human(3);
  const { client } = await f.bot(h);
  const workstream_id = (await call(client, "start_workstream", { subject: "Guide" })).result.id;
  const [{ workspace_id }] = (await f.board(h)).cards;
  const other = (await call(client, "start_workstream", { subject: "Other" })).result.id;
  await call(client, "update", { workstream_id: other, line: "Separate update" });
  await f.pool.query(
    `INSERT INTO card_history(workspace_id,card_id,author,status,line,created_at)
     SELECT $1,$2,'Bot','progress',i::text,now()-interval '1 hour' FROM generate_series(1,100) i`,
    [workspace_id, workstream_id],
  );
  await call(client, "update", { workstream_id, line: "Latest" });
  const rows = await history(workspace_id, workstream_id);
  expect(rows).toHaveLength(100);
  expect(rows[0].line).toBe("2");
  expect(rows.at(-1).line).toBe("Latest");
  await call(client, "set_status", { workstream_id, status: "review" });
  const reviewed = await history(workspace_id, workstream_id);
  expect(reviewed).toHaveLength(100);
  expect(reviewed[0].line).toBe("3");
  expect(reviewed.at(-1).status).toBe("review");
  expect(await history(workspace_id, other)).toHaveLength(1);
});

test("History shows the first status entry even without a line or goal", async () => {
  const h = await f.human(4);
  const { client } = await f.bot(h);
  const workstream_id = (await call(client, "start_workstream", { subject: "Guide" })).result.id;
  expect(await renderedCard(h.cookie)).not.toContain(">History<");
  await call(client, "set_status", { workstream_id, status: "progress" });
  const card = await renderedCard(h.cookie);
  expect(card).toMatch(/>History<.*In progress/s);
  expect(card.match(/<time\b/g)).toHaveLength(1);
});

test("Done shows why a bot's open card closed even when it has a summary", async () => {
  const h = await f.human(5);
  const { client, id } = await f.bot(h);
  const workstream_id = (await call(client, "start_workstream", { subject: "Guide" })).result.id;
  await call(client, "update", { workstream_id, line: "Writing", summary: "Draft ready" });
  expect(await renderedCard(h.cookie)).toContain('<div class="live-line"><b>Done</b> Draft ready');
  await f.api(h, "/bots/" + id, {}, "POST");
  expect(await renderedCard(h.cookie)).toContain('<div class="live-line"><b>Done</b> bot removed');
});

test("Done keeps mail links only when it displays the live line", async () => {
  const h = await f.human(6);
  const { client } = await f.bot(h);
  const workstream_id = (await call(client, "start_workstream", { subject: "Guide" })).result.id;
  const line = "[Email](mailto:editor@example.org)";
  await call(client, "update", { workstream_id, line, goal: "Contact the editor" });
  const [content, history] = (await renderedCard(h.cookie)).split(">History<");
  expect(content).toContain('<b>Done</b> <a href="mailto:editor@example.org"');
  expect(history).toContain(line);
  await call(client, "update", { workstream_id, line, summary: line, deliverable: line });
  expect(await renderedCard(h.cookie)).not.toContain('href="mailto:');
});
