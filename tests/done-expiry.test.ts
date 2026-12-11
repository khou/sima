import { expect, test } from "vitest";
import pg from "pg";
import { cleanup, migrate } from "../src/db.js";
import { fixture, call, database, question } from "./helpers.js";

const f = fixture();

async function start(n: number) {
  const h = await f.human(n), bot = await f.bot(h);
  const workstream_id = (await call(bot.client, "start_workstream", { subject: "Work" })).result.id as string;
  return { h, ...bot, workstream_id };
}

async function card(id: string) {
  return (await f.pool.query("SELECT status, done_at, updated_at FROM cards WHERE id=$1", [id])).rows[0];
}

async function questions(id: string) {
  return (await f.pool.query("SELECT id, answered_at FROM questions WHERE card_id=$1", [id])).rows;
}

async function ageDone(id: string, days: number) {
  await f.pool.query("UPDATE cards SET done_at=now()-$2*interval '1 day' WHERE id=$1", [id, days]);
}

async function doneWithQuestions(n: number) {
  const { h, client, workstream_id } = await start(n);
  const q = (await call(client, "ask", question(workstream_id))).result.id;
  expect((await f.api(h, "/questions/" + q + "/answer", { answer: "yes" })).status).toBe(200);
  expect((await call(client, "set_status", { workstream_id, status: "done" })).result.id).toBe(workstream_id);
  expect((await card(workstream_id)).done_at).toBeInstanceOf(Date);
  await f.pool.query(
    "INSERT INTO questions(workspace_id,card_id,bot_id,question,options,context) SELECT workspace_id,id,bot_id,'Pending','[]','' FROM cards WHERE id=$1",
    [workstream_id],
  );
  expect(await questions(workstream_id)).toHaveLength(2);
  return workstream_id;
}

test("deletes eight-day-old done cards and answered and unanswered questions", async () => {
  const id = await doneWithQuestions(80);
  await ageDone(id, 8);
  await cleanup(f.pool);
  expect(await card(id)).toBeUndefined();
  expect(await questions(id)).toEqual([]);
});

test("cleanup notifies affected workspaces only when done cards expire", async () => {
  const id = await doneWithQuestions(90);
  await ageDone(id, 8);
  const { rows: [expired] } = await f.pool.query("SELECT workspace_id FROM cards WHERE id=$1", [id]);
  const listener = new pg.Client({ connectionString: database });
  const payloads: string[] = [];
  await listener.connect();
  try {
    listener.on("notification", n => payloads.push(n.payload!));
    await listener.query("LISTEN sima_board");
    await cleanup(f.pool);
    expect(await card(id)).toBeUndefined();
    await expect.poll(() => payloads).toEqual([expired.workspace_id]);
    payloads.length = 0;
    await cleanup(f.pool);
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(payloads).toEqual([]);
  } finally {
    await listener.end();
  }
});

test("keeps six-day-old done cards and their questions", async () => {
  const id = await doneWithQuestions(81);
  await ageDone(id, 6);
  const before = await questions(id);
  await cleanup(f.pool);
  expect(await card(id)).toMatchObject({ status: "done" });
  expect(await questions(id)).toEqual(before);
});

test("keeps old progress, input and review cards and done cards without a done time", async () => {
  const { client, workstream_id } = await start(82);
  const ids = [workstream_id];
  for (const status of ["input", "review", "done"]) {
    const id = (await call(client, "start_workstream", { subject: status })).result.id;
    expect((await call(client, "set_status", {
      workstream_id: id, status, ...(status === "input" ? { need: "Proceed?" } : {}),
    })).error).toBeUndefined();
    ids.push(id);
  }
  await f.pool.query("UPDATE cards SET updated_at=now()-interval '8 days',done_at=NULL WHERE id=ANY($1::uuid[])", [ids]);
  await cleanup(f.pool);
  for (const [i, status] of ["progress", "input", "review", "done"].entries()) {
    expect(await card(ids[i])).toMatchObject({ status, done_at: null });
  }
});

test("reopening a done card via set_status or ask clears its done time", async () => {
  const { client, workstream_id } = await start(83);
  for (const reopen of ["set_status", "ask"]) {
    expect((await call(client, "set_status", { workstream_id, status: "done" })).result.id).toBe(workstream_id);
    await ageDone(workstream_id, 8);
    expect((await call(client, reopen, reopen === "ask" ? question(workstream_id) : { workstream_id, status: "progress" })).error).toBeUndefined();
    await cleanup(f.pool);
    expect(await card(workstream_id)).toMatchObject({ status: reopen === "ask" ? "input" : "progress", done_at: null });
  }
  expect(await questions(workstream_id)).toHaveLength(1);
});

test("updating a done card changes updated_at without extending expiry", async () => {
  const { client, workstream_id } = await start(84);
  await call(client, "set_status", { workstream_id, status: "done" });
  await ageDone(workstream_id, 8);
  await f.pool.query("UPDATE cards SET updated_at=done_at WHERE id=$1", [workstream_id]);
  const before = await card(workstream_id);
  expect((await call(client, "update", { workstream_id, line: "Still done" })).result.id).toBe(workstream_id);
  const after = await card(workstream_id);
  expect(after.updated_at.getTime()).toBeGreaterThan(before.updated_at.getTime());
  expect(after.done_at).toEqual(before.done_at);
  await cleanup(f.pool);
  expect(await card(workstream_id)).toBeUndefined();
});

test("bot removal records done time and the card expires after seven days", async () => {
  const { h, id, workstream_id } = await start(85);
  expect((await f.api(h, "/bots/" + id)).status).toBe(200);
  const removed = await card(workstream_id);
  expect(removed.status).toBe("done");
  expect(removed.done_at).toBeInstanceOf(Date);
  expect(removed.done_at).toEqual(removed.updated_at);
  await ageDone(workstream_id, 8);
  await cleanup(f.pool);
  expect(await card(workstream_id)).toBeUndefined();
});

test("cleanup deletes expired cards and questions in batches of 500", async () => {
  const kept = await doneWithQuestions(88);
  await ageDone(kept, 6);
  const before = await questions(kept);
  const { rows } = await f.pool.query(
    "INSERT INTO cards(workspace_id,kind,subject,status,bot_id,creator_kind,creator_name,done_at) SELECT workspace_id,'thread','Expired','done',bot_id,'bot','bot',now()-interval '8 days' FROM cards CROSS JOIN generate_series(1,503) WHERE id=$1 RETURNING id",
    [kept],
  );
  const ids = rows.map(row => row.id);
  expect(ids).toHaveLength(503);
  await f.pool.query(
    "INSERT INTO questions(workspace_id,card_id,bot_id,question,options,context) SELECT workspace_id,id,bot_id,'Pending','[]','' FROM cards WHERE id=ANY($1::uuid[])",
    [ids],
  );
  const remainingCards = () => f.pool.query("SELECT id FROM cards WHERE id=ANY($1::uuid[]) ORDER BY id", [ids]);
  const remainingQuestions = () => f.pool.query("SELECT card_id AS id FROM questions WHERE card_id=ANY($1::uuid[]) ORDER BY card_id", [ids]);
  await cleanup(f.pool);
  const remaining = (await remainingCards()).rows;
  expect(remaining).toHaveLength(3);
  expect((await remainingQuestions()).rows).toEqual(remaining);
  expect(await card(kept)).toMatchObject({ status: "done" });
  expect(await questions(kept)).toEqual(before);
  await cleanup(f.pool);
  expect((await remainingCards()).rows).toEqual([]);
  expect((await remainingQuestions()).rows).toEqual([]);
  expect(await card(kept)).toMatchObject({ status: "done" });
  expect(await questions(kept)).toEqual(before);
});

test("setting done again preserves the first done time", async () => {
  const { client, workstream_id } = await start(86);
  await call(client, "set_status", { workstream_id, status: "done" });
  await ageDone(workstream_id, 8);
  const before = await card(workstream_id);
  expect((await call(client, "set_status", { workstream_id, status: "done" })).result.id).toBe(workstream_id);
  expect(await card(workstream_id)).toMatchObject({ status: "done", done_at: before.done_at });
});

test("migration backfills done_at from updated_at for existing done cards only", async () => {
  const h = await f.human(87);
  const { client } = await f.bot(h);
  const id = (await call(client, "start_workstream", { subject: "Legacy work" })).result.id;
  const { workspace_id } = (await f.board(h)).cards[0];
  await f.pool.query("ALTER TABLE cards DROP COLUMN done_at; DELETE FROM schema_migrations WHERE name='005_done_at.sql'");
  const legacy = await f.pool.query(
    "INSERT INTO cards(workspace_id,kind,subject,status,creator_kind,creator_name,updated_at) VALUES($1,'thread','Legacy done','done','bot','bot',now()-interval '8 days') RETURNING id,updated_at",
    [workspace_id],
  );
  await migrate(f.pool);
  expect(await card(legacy.rows[0].id)).toMatchObject({ status: "done", done_at: legacy.rows[0].updated_at });
  expect(await card(id)).toMatchObject({ status: "progress", done_at: null });
});

test("migration and cleanup preserve legacy done todo cards and their questions", async () => {
  const { workstream_id } = await start(89);
  await f.pool.query("ALTER TABLE cards DROP COLUMN done_at; DELETE FROM schema_migrations WHERE name='005_done_at.sql'");
  const todo = (await f.pool.query(
    "INSERT INTO cards(workspace_id,kind,subject,status,bot_id,creator_kind,creator_name,updated_at) SELECT workspace_id,'todo','Legacy todo','done',bot_id,'bot','bot',now()-interval '60 days' FROM cards WHERE id=$1 RETURNING id",
    [workstream_id],
  )).rows[0].id;
  await f.pool.query(
    "INSERT INTO questions(workspace_id,card_id,bot_id,question,options,context) SELECT workspace_id,id,bot_id,'Pending','[]','' FROM cards WHERE id=$1",
    [todo],
  );
  await migrate(f.pool);
  expect(await card(todo)).toMatchObject({ status: "done", done_at: null });
  await ageDone(todo, 60);
  const before = await questions(todo);
  expect(before).toHaveLength(1);
  const expired = (await f.pool.query(
    "INSERT INTO cards(workspace_id,kind,subject,status,bot_id,creator_kind,creator_name,done_at) SELECT workspace_id,'thread','Expired','done',bot_id,'bot','bot',now()-interval '8 days' FROM cards WHERE id=$1 RETURNING id",
    [workstream_id],
  )).rows[0].id;
  await cleanup(f.pool);
  expect(await card(todo)).toMatchObject({ status: "done", done_at: expect.any(Date) });
  expect(await questions(todo)).toEqual(before);
  expect(await card(expired)).toBeUndefined();
});

test("migration creates the questions workspace and card index", async () => {
  await migrate(f.pool);
  const { rows } = await f.pool.query(
    "SELECT indexdef FROM pg_indexes WHERE schemaname='public' AND tablename='questions' AND indexname='questions_workspace_card'",
  );
  expect(rows).toHaveLength(1);
  expect(rows[0].indexdef).toMatch(/\(workspace_id, card_id\)$/);
});
