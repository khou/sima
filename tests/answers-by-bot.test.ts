import { expect, test } from "vitest";
import { fixture, call, question, type Human } from "./helpers.js";
import { testPng } from "./png-fixture.js";

const f = fixture();
type BotClient = Awaited<ReturnType<typeof f.bot>>["client"];
const undelivered = { sent_call: null, delivered_at: null };

async function askOnCard(client: BotClient, name?: string) {
  const workstream = (await call(client, "start_workstream", {
    subject: "Work", ...(name === undefined ? {} : { name }),
  })).result.id;
  const id = (await call(client, "ask", question(workstream))).result.id;
  return { workstream, id };
}

async function answer(h: Human, id: string, text: string) {
  expect((await f.api(h, "/questions/" + id + "/answer", { answer: text })).status).toBe(200);
}

async function delivery(id: string) {
  return (await f.pool.query("SELECT sent_call,delivered_at FROM questions WHERE id=$1", [id])).rows[0];
}

test("check_answers delivers only answers for the named bot on a shared connection", async () => {
  const h = await f.human(901);
  const { client } = await f.bot(h, "Shared connection");
  const scout = await askOnCard(client, "Scout");
  const engineering = await askOnCard(client, "FD Engineering");
  await answer(h, scout.id, "Scout answer");
  await answer(h, engineering.id, "Engineering answer");

  const first = await call(client, "check_answers", { name: "Scout" });
  expect(first.unread_answers).toEqual([
    expect.objectContaining({ id: scout.id, answer: "Scout answer" }),
  ]);
  expect(await delivery(engineering.id)).toEqual(undelivered);
  const scoutDelivery = await delivery(scout.id);
  expect(scoutDelivery).toEqual({ sent_call: expect.any(String), delivered_at: null });

  const other = await call(client, "check_answers", { name: "FD Engineering" });
  expect(other.unread_answers).toEqual([
    expect.objectContaining({ id: engineering.id, answer: "Engineering answer" }),
  ]);
  expect(await delivery(scout.id)).toEqual(scoutDelivery);
  const engineeringDelivery = await delivery(engineering.id);
  expect(engineeringDelivery).toEqual({ sent_call: expect.any(String), delivered_at: null });

  expect((await call(client, "check_answers", { name: "Scout" })).unread_answers).toEqual(first.unread_answers);
  expect(await delivery(scout.id)).toMatchObject({ delivered_at: expect.any(Date) });
  expect(await delivery(engineering.id)).toEqual(engineeringDelivery);
  expect((await call(client, "check_answers", { name: "Scout" })).unread_answers).toEqual([]);
  expect(await delivery(engineering.id)).toEqual(engineeringDelivery);

  expect((await call(client, "check_answers", { name: "FD Engineering" })).unread_answers).toEqual(other.unread_answers);
  expect(await delivery(engineering.id)).toMatchObject({ delivered_at: expect.any(Date) });
  expect((await call(client, "check_answers", { name: "FD Engineering" })).unread_answers).toEqual([]);
});

test("piggybacked answers are scoped by the tool's name argument", async () => {
  const h = await f.human(902);
  const { client } = await f.bot(h, "Shared connection");
  const scout = await askOnCard(client, "Scout");
  const engineering = await askOnCard(client, "FD Engineering");
  await answer(h, scout.id, "Scout answer");
  await answer(h, engineering.id, "Engineering answer");

  for (const [tool, args] of [
    ["set_status", { workstream_id: scout.workstream, status: "review" }],
    ["ask", question(scout.workstream)],
  ] as const) {
    const data = await call(client, tool, args);
    expect(data.error).toBeUndefined();
    expect(data.unread_answers).toEqual([]);
    expect(data).not.toHaveProperty("answers_need_name");
    expect(data).not.toHaveProperty("answers_hint");
    expect(await delivery(scout.id)).toEqual(undelivered);
    expect(await delivery(engineering.id)).toEqual(undelivered);
  }

  const update = await call(client, "update", { workstream_id: scout.workstream, name: "Scout", line: "Working" });
  expect(update.unread_answers).toEqual([
    expect.objectContaining({ id: scout.id, answer: "Scout answer" }),
  ]);
  expect(await delivery(engineering.id)).toEqual(undelivered);
  const scoutDelivery = await delivery(scout.id);
  expect(scoutDelivery).toEqual({ sent_call: expect.any(String), delivered_at: null });

  const start = await call(client, "start_workstream", { subject: "More work", name: "FD Engineering" });
  expect(start.unread_answers).toEqual([
    expect.objectContaining({ id: engineering.id, answer: "Engineering answer" }),
  ]);
  expect(await delivery(scout.id)).toEqual(scoutDelivery);
  const engineeringDelivery = await delivery(engineering.id);
  expect(engineeringDelivery).toEqual({ sent_call: expect.any(String), delivered_at: null });

  const avatar = await call(client, "set_avatar", { name: "Scout", image_base64: testPng().toString("base64") });
  expect(avatar.unread_answers).toEqual(update.unread_answers);
  expect(await delivery(scout.id)).toMatchObject({ delivered_at: expect.any(Date) });
  expect(await delivery(engineering.id)).toEqual(engineeringDelivery);
});

test("unnamed calls deliver only unnamed-card answers and a private name hint", async () => {
  const h = await f.human(903);
  const { client } = await f.bot(h, "Shared connection");
  const unnamed = await askOnCard(client);
  const named = await askOnCard(client, "Scout");
  await answer(h, unnamed.id, "Unnamed answer");
  await answer(h, named.id, "Scout answer");
  const hint = {
    answers_need_name: true,
    answers_hint: "Pass your own bot name in name to get the answers for your cards.",
  };

  const first = await call(client, "check_answers");
  expect(first).toMatchObject(hint);
  expect(first.unread_answers).toEqual([
    expect.objectContaining({ id: unnamed.id, answer: "Unnamed answer" }),
  ]);
  expect(JSON.stringify(first)).not.toContain("Scout");
  expect(await delivery(named.id)).toEqual(undelivered);

  const second = await call(client, "check_answers");
  expect(second).toMatchObject(hint);
  expect(second.unread_answers).toEqual(first.unread_answers);
  expect(await delivery(named.id)).toEqual(undelivered);
  expect(await delivery(unnamed.id)).toMatchObject({ delivered_at: expect.any(Date) });

  const own = await call(client, "check_answers", { name: "Scout" });
  expect(own.unread_answers).toEqual([
    expect.objectContaining({ id: named.id, answer: "Scout answer" }),
  ]);
  expect(own).not.toHaveProperty("answers_need_name");
  expect(own).not.toHaveProperty("answers_hint");
  const namedDelivery = await delivery(named.id);
  expect(namedDelivery).toEqual({ sent_call: expect.any(String), delivered_at: null });

  const stillWaiting = await call(client, "check_answers");
  expect(stillWaiting).toMatchObject(hint);
  expect(stillWaiting.unread_answers).toEqual([]);
  expect(await delivery(named.id)).toEqual(namedDelivery);
  expect((await call(client, "check_answers", { name: "Scout" })).unread_answers).toEqual(own.unread_answers);

  const done = await call(client, "check_answers");
  expect(done.unread_answers).toEqual([]);
  expect(done).not.toHaveProperty("answers_need_name");
  expect(done).not.toHaveProperty("answers_hint");
});

test("a named caller can receive answers on unnamed cards with the connection's name", async () => {
  const h = await f.human(904);
  const { client } = await f.bot(h, "Scout");
  const unnamed = await askOnCard(client);
  await answer(h, unnamed.id, "Unnamed answer");
  expect((await call(client, "check_answers", { name: "Scout" })).unread_answers).toEqual([
    expect.objectContaining({ id: unnamed.id, answer: "Unnamed answer" }),
  ]);
  expect(await delivery(unnamed.id)).toEqual({ sent_call: expect.any(String), delivered_at: null });
});

test("identical card owner names on different connections remain isolated", async () => {
  const h = await f.human(905);
  const a = await f.bot(h, "First connection");
  const b = await f.bot(h, "Second connection");
  const first = await askOnCard(a.client, "Scout");
  const second = await askOnCard(b.client, "Scout");
  await answer(h, first.id, "First answer");
  const noName = await call(b.client, "check_answers");
  expect(noName.unread_answers).toEqual([]);
  expect(noName).not.toHaveProperty("answers_need_name");
  expect(noName).not.toHaveProperty("answers_hint");
  expect(await delivery(first.id)).toEqual(undelivered);

  await answer(h, second.id, "Second answer");
  expect((await call(b.client, "check_answers", { name: "Scout" })).unread_answers).toEqual([
    expect.objectContaining({ id: second.id, answer: "Second answer" }),
  ]);
  expect(await delivery(first.id)).toEqual(undelivered);
  const otherDelivery = await delivery(second.id);
  expect(otherDelivery).toEqual({ sent_call: expect.any(String), delivered_at: null });
  expect((await call(a.client, "check_answers", { name: "Scout" })).unread_answers).toEqual([
    expect.objectContaining({ id: first.id, answer: "First answer" }),
  ]);
  expect(await delivery(second.id)).toEqual(otherDelivery);
});

test("updating another bot's named card preserves its owner and both answer deliveries", async () => {
  const h = await f.human(906);
  const { client } = await f.bot(h, "ChatGPT");
  const card = await askOnCard(client, "BotA");
  await answer(h, card.id, "BotA answer");

  const update = await call(client, "update", { workstream_id: card.workstream, name: "BotB", line: "Working" });
  expect(update.result).toEqual({ id: card.workstream });
  expect(update.unread_answers).toEqual([]);
  expect((await f.pool.query("SELECT bot_name,creator_name,live_line FROM cards WHERE id=$1", [card.workstream])).rows[0])
    .toEqual({ bot_name: "BotA", creator_name: "BotA", live_line: "Working" });
  expect(await delivery(card.id)).toEqual(undelivered);

  const first = await call(client, "check_answers", { name: "BotA" });
  expect(first.unread_answers).toEqual([
    expect.objectContaining({ id: card.id, answer: "BotA answer" }),
  ]);
  const firstDelivery = await delivery(card.id);
  expect(firstDelivery).toEqual({ sent_call: expect.any(String), delivered_at: null });

  const later = await call(client, "update", { workstream_id: card.workstream, name: "BotB", line: "Still working" });
  expect(later.result).toEqual({ id: card.workstream });
  expect(later.unread_answers).toEqual([]);
  expect(await delivery(card.id)).toEqual(firstDelivery);
  expect((await call(client, "check_answers", { name: "BotA" })).unread_answers).toEqual(first.unread_answers);
  expect(await delivery(card.id)).toMatchObject({ delivered_at: expect.any(Date) });
});

test("update claims a legacy card for a named bot on the connection", async () => {
  const h = await f.human(907);
  const { client } = await f.bot(h, "ChatGPT");
  const card = await askOnCard(client);
  const stored = async () => (await f.pool.query("SELECT bot_name FROM cards WHERE id=$1", [card.workstream])).rows[0];
  expect(await stored()).toEqual({ bot_name: null });
  await answer(h, card.id, "Legacy answer");

  const update = await call(client, "update", { workstream_id: card.workstream, name: "Scout", line: "Working" });
  expect(update.result).toEqual({ id: card.workstream });
  expect(await stored()).toEqual({ bot_name: "Scout" });
  expect(update.unread_answers).toEqual([
    expect.objectContaining({ id: card.id, answer: "Legacy answer" }),
  ]);
  expect((await call(client, "check_answers", { name: "Scout" })).unread_answers).toEqual(update.unread_answers);
});

test("a different named caller does not receive unnamed-card answers", async () => {
  const h = await f.human(908);
  const { client } = await f.bot(h, "ChatGPT");
  const card = await askOnCard(client);
  await answer(h, card.id, "Unnamed answer");

  expect((await call(client, "check_answers", { name: "Other" })).unread_answers).toEqual([]);
  expect(await delivery(card.id)).toEqual(undelivered);
});

test("unnamed calls do not receive named-card answers even when the name matches the connection", async () => {
  const h = await f.human(909);
  const { client } = await f.bot(h, "Scout");
  const card = await askOnCard(client, "Scout");
  await answer(h, card.id, "Scout answer");

  const noName = await call(client, "check_answers");
  expect(noName.unread_answers).toEqual([]);
  expect(noName.answers_need_name).toBe(true);
  expect(await delivery(card.id)).toEqual(undelivered);
});

test("answer delivery matches bot names case-sensitively", async () => {
  const h = await f.human(910);
  const { client } = await f.bot(h, "ChatGPT");
  const card = await askOnCard(client, "Scout");
  await answer(h, card.id, "Scout answer");

  expect((await call(client, "check_answers", { name: "scout" })).unread_answers).toEqual([]);
  expect(await delivery(card.id)).toEqual(undelivered);
  expect((await call(client, "check_answers", { name: "Scout" })).unread_answers).toEqual([
    expect.objectContaining({ id: card.id, answer: "Scout answer" }),
  ]);
});
