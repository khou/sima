import { expect, test } from "vitest";
import { fixture, call, question } from "./helpers.js";
const f = fixture();

test("workspace boundaries protect cards, questions, bots and answers", async () => {
  const a = await f.human(1), b = await f.human(2);
  const botA = await f.bot(a, "A"), botB = await f.bot(b, "B");
  const c = botA.client, d = botB.client;
  const thread = (await call(c, "start_thread", { subject: "Private thread" })).result.id;
  const todo = (await call(c, "add_todo", { subject: "Private todo" })).result.id;
  const ownTodo = (await call(d, "add_todo", { subject: "B todo" })).result.id;
  expect((await call(d, "list_todos")).result.map((x: {id: string}) => x.id)).toEqual([ownTodo]);
  for (const [name, args] of [
    ["update", { thread_id: thread, line: "foreign" }],
    ["set_status", { thread_id: thread, status: "done" }],
    ["ask", question(thread)],
    ["claim_todo", { todo_id: todo }],
  ] as const) expect((await call(d, name, args)).error).toBe("not found");
  const q = (await call(c, "ask", question(thread))).result.id;
  const before = await f.board(a);
  expect((await f.board(b)).cards.map((x: {id: string}) => x.id)).toEqual([ownTodo]);
  expect((await f.api(b, "/questions/" + q + "/answer", { answer: "foreign" })).status).toBe(404);
  expect((await f.api(b, "/cards/" + thread + "/park")).status).toBe(404);
  expect((await f.api(b, "/bots/" + botA.id, {}, "DELETE")).status).toBe(404);
  expect((await f.api(b, "/bots/" + botA.id)).status).toBe(404);
  expect(await f.board(a)).toEqual(before);
  expect((await f.api(a, "/questions/" + q + "/answer", { answer: "private answer" })).status).toBe(200);
  expect((await call(d, "check_answers")).unread_answers).toEqual([]);
  expect((await call(d, "list_todos")).unread_answers).toEqual([]);
  expect((await call(c, "check_answers")).unread_answers).toEqual([expect.objectContaining({ id: q, answer: "private answer" })]);
  expect((await call(d, "check_answers")).unread_answers).toEqual([]);
});

test("two bots in the same workspace cannot modify each other's threads or receive each other's answers", async () => {
  const h = await f.human(3);
  const a = await f.bot(h, "First"), b = await f.bot(h, "Second");
  const thread = (await call(a.client, "start_thread", { subject: "First thread" })).result.id;
  const q = (await call(a.client, "ask", question(thread))).result.id;
  const before = await f.board(h);
  for (const [name, args] of [
    ["update", { thread_id: thread, line: "foreign" }],
    ["set_status", { thread_id: thread, status: "done" }],
    ["ask", question(thread)],
    ["claim_todo", { todo_id: thread }],
  ] as const) expect((await call(b.client, name, args)).error).toBe("not found");
  expect(await f.board(h)).toEqual(before);
  expect((await f.api(h, "/questions/" + q + "/answer", { answer: "first only" })).status).toBe(200);
  expect((await call(b.client, "check_answers")).unread_answers).toEqual([]);
  expect((await call(b.client, "start_thread", { subject: "Second thread" })).unread_answers).toEqual([]);
  expect((await call(a.client, "check_answers")).unread_answers).toEqual([expect.objectContaining({ id: q, answer: "first only" })]);
  expect((await f.api(h,"/cards/"+thread+"/park")).status).toBe(200);
  expect((await call(a.client,"list_todos")).result).toMatchObject([{id:thread}]);
  expect((await call(b.client,"list_todos")).result).toEqual([]);
  expect((await call(b.client,"claim_todo",{todo_id:thread})).error).toBe("not found");

  expect((await call(b.client, "check_answers")).unread_answers).toEqual([]);
});
