import { expect, test } from "vitest";
import { call, fixture, callSweepTool, question, type Human } from "./helpers.js";

const f = fixture();
type BotClient = Awaited<ReturnType<typeof f.bot>>["client"];

async function ask(client: BotClient, subject: string, name?: string) {
  const workstream_id = (await call(client, "start_workstream", { subject, name })).result.id;
  const id = (await call(client, "ask", question(workstream_id))).result.id;
  return { workstream_id, id };
}

async function answer(h: Human, id: string) {
  expect((await f.api(h, "/questions/" + id + "/answer", { answer: "yes" })).status).toBe(200);
  const { rows } = await f.pool.query("SELECT answered_at FROM questions WHERE id=$1", [id]);
  return rows[0].answered_at.toISOString();
}

test("listing leaves answers untouched and stops showing them after first delivery", async () => {
  const h = await f.human(930);
  const { client } = await f.bot(h, "Chief");
  const { workstream_id, id } = await ask(client, "Plan", "Chief");
  expect(await callSweepTool(client, "list_unhandled_answers")).toEqual({ owner_messages: [], new_tasks: [], unhandled_answers: [] });
  const answered_at = await answer(h, id);
  const expected = { owner_messages: [], new_tasks: [], unhandled_answers: [{ workstream_id, subject: "Plan", bot_name: "Chief", answered_at }] };
  expect(await callSweepTool(client, "list_unhandled_answers", "Chief")).toEqual(expected);
  expect(await callSweepTool(client, "list_unhandled_answers")).toEqual(expected);
  expect((await f.pool.query("SELECT sent_call,delivered_at FROM questions WHERE id=$1", [id])).rows)
    .toEqual([{ sent_call: null, delivered_at: null }]);

  const check = () => call(client, "check_answers", { name: "Chief" });
  const first = (await check()).unread_answers;
  expect(first).toMatchObject([{ question_id: id, answer: "yes" }]);
  expect(await callSweepTool(client, "list_unhandled_answers")).toEqual({ owner_messages: [], new_tasks: [], unhandled_answers: [] });
  expect((await check()).unread_answers).toEqual(first);
  expect(await callSweepTool(client, "list_unhandled_answers")).toEqual({ owner_messages: [], new_tasks: [], unhandled_answers: [] });
});

test("the sweep lists active owners across connections only in its workspace", async () => {
  const h = await f.human(931);
  const reader = await f.bot(h, "Chief");
  const owner = await f.bot(h, "Shared");
  const foreign = await f.bot(await f.human(932), "Chief");
  const sales = await ask(owner.client, "Forecast", "Sales");
  const legacy = await ask(reader.client, "Plan");
  const forecast = {
    workstream_id: sales.workstream_id, subject: "Forecast", bot_name: "Sales", answered_at: await answer(h, sales.id),
  };
  const plan = {
    workstream_id: legacy.workstream_id, subject: "Plan", bot_name: "Chief", answered_at: await answer(h, legacy.id),
  };
  expect(await callSweepTool(reader.client, "list_unhandled_answers", "Chief")).toEqual({ owner_messages: [], new_tasks: [], unhandled_answers: [forecast, plan] });
  expect(await callSweepTool(foreign.client, "list_unhandled_answers")).toEqual({ owner_messages: [], new_tasks: [], unhandled_answers: [] });
  await f.pool.query("UPDATE bots SET removed=true WHERE id=$1", [owner.id]);
  expect(await callSweepTool(reader.client, "list_unhandled_answers")).toEqual({ owner_messages: [], new_tasks: [], unhandled_answers: [plan] });
});

test("the sweep keeps separate unread answers on one named card", async () => {
  const h = await f.human(934);
  const { client } = await f.bot(h);
  const { workstream_id, id } = await ask(client, "Plan", "Writer");
  const first = await answer(h, id);
  const second = await answer(h, (await call(client, "ask", question(workstream_id))).result.id);
  expect((await callSweepTool(client, "list_unhandled_answers")).unhandled_answers).toMatchObject([
    { workstream_id, answered_at: first }, { workstream_id, answered_at: second },
  ]);
});

test("the sweep excludes item decisions and questions closed in chat", async () => {
  const h = await f.human(933);
  const { client } = await f.bot(h, "Chief");
  await call(client, "post_item", { name: "Chief", routine: "Daily scan", ask: "Use this draft?", artifact: "Draft" });
  const id = (await f.board(h)).cards[0].question_id;
  expect((await f.api(h, "/questions/" + id + "/answer", { answer: "Okay" })).status).toBe(200);
  const { workstream_id } = await ask(client, "Plan", "Chief");
  await call(client, "set_status", { workstream_id, status: "progress" });
  expect(await callSweepTool(client, "list_unhandled_answers")).toEqual({ owner_messages: [], new_tasks: [], unhandled_answers: [] });
});
