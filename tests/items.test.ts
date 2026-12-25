import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { chromium } from "playwright";
import { expect, test } from "vitest";
import { cleanup, migrate } from "../src/db.js";
import { call, callSweepTool, fixture } from "./helpers.js";

const f = fixture();
const name = "Marketing";
const item = {
  name, routine: "Daily scan", ask: "Use this draft?", artifact: "**Draft**",
  artifact_type: "draft", links: ["https://example.com/post", "https://example.org/info?filter[]=*"],
  dedupe_key: "post-1",
};
const approval = { ...item, decision_kind: "approval", action: "Publish draft" };

test("023 applies to a fresh database and preserves existing items when upgrading from 022", async () => {
  const h = await f.human(11);
  const { client } = await f.bot(h);
  await call(client, "post_item", item);
  const [before] = (await f.board(h)).cards;
  expect(before).toMatchObject({ decision_kind: null, action: null, proposal_revision: 0, revision_of: null });
  await f.pool.query(`
    ALTER TABLE questions DROP COLUMN decision, DROP COLUMN edited_text;
    ALTER TABLE cards DROP COLUMN decision_kind, DROP COLUMN action, DROP COLUMN proposal_revision, DROP COLUMN revision_of;
    DELETE FROM schema_migrations WHERE name='023_approvals.sql'`);
  await migrate(f.pool);
  expect((await f.board(h)).cards).toEqual([before]);
  expect((await f.api(h, "/questions/" + before.question_id + "/answer", { answer: "Okay" })).status).toBe(200);
  expect((await call(client, "get_decisions", { name })).result).toEqual([
    { item_id: before.id, decision: "okay", note: null, decided_at: expect.any(String) },
  ]);
});

test("post_item keeps the full approval text, validates revisions and preserves them after cleanup", async () => {
  const h = await f.human(12);
  const { client } = await f.bot(h);
  const artifact = "    " + "x".repeat(7995) + "\n";
  expect((await client.callTool({ name: "post_item", arguments: { ...approval, artifact } })).isError).toBeFalsy();
  const [card] = (await f.board(h)).cards;
  const item_id = card.id;
  expect(card).toMatchObject({
    kind: "item", status: "input", subject: approval.action, action: approval.action, artifact,
    decision_kind: "approval", proposal_revision: 0, revision_of: null,
  });
  const revision = { ...approval, dedupe_key: "next", revision_of: item_id };
  const other = await f.bot(h, "Second");
  const foreign = await f.bot(await f.human(13));
  for (const [caller, owner] of [[client, "Sales"], [other.client, name], [foreign.client, name]] as const)
    expect((await call(caller, "post_item", { ...revision, name: owner })).error).toBe("not found");
  const thread = (await call(client, "start_workstream", { name, subject: "Draft" })).result.id;
  for (const revision_of of [thread, randomUUID()])
    expect((await call(client, "post_item", { ...revision, revision_of })).error).toBe("not found");
  await f.pool.query("UPDATE cards SET expires_at=now() WHERE id=$1", [item_id]);
  const [expired] = (await call(client, "get_decisions", { name })).result;
  expect(expired).toMatchObject({ item_id, decision: "expired", decision_kind: "approval", decision_action: null, edited_text: null });
  const next = (await call(client, "post_item", revision)).result.item_id;
  expect((await f.board(h)).cards[0]).toMatchObject({ id: next, proposal_revision: 1, revision_of: item_id });
  await f.pool.query("UPDATE cards SET done_at=now()-interval '8 days' WHERE id=$1", [item_id]);
  await cleanup(f.pool);
  expect((await f.board(h)).cards).toMatchObject([{ id: next, revision_of: null, proposal_revision: 1 }, { id: thread }]);
  expect((await call(client, "post_item", revision)).result).toEqual({ item_id: next });
  expect((await call(client, "post_item", { ...revision, dedupe_key: "new" })).error).toBe("not found");
});

test("post_item rejects missing or oversized approval fields and keeps ordinary items limited to 2000", async () => {
  const h = await f.human(14);
  const { client } = await f.bot(h);
  for (const args of [
    { ...approval, action: undefined }, { ...approval, action: "  " }, { ...approval, action: "x".repeat(81) },
    { ...approval, artifact: "x".repeat(8001) }, { ...approval, decision_kind: "unknown" },
    { ...item, action: "Publish" }, { ...item, revision_of: randomUUID() }, { ...item, artifact: "x".repeat(2001) },
  ]) expect((await client.callTool({ name: "post_item", arguments: args })).isError).toBe(true);
  expect((await f.board(h)).cards).toHaveLength(0);
});

test("approval decisions reach only the owner twice and stay in get_decisions until acknowledgment", async () => {
  const h = await f.human(15);
  const { client } = await f.bot(h);
  const other = await f.bot(h, "Other");
  const foreign = await f.bot(await f.human(16));
  const check = () => call(client, "check_answers", { name });
  const sweep = async () => (await callSweepTool(other.client, "list_unhandled_answers", name)).unhandled_answers;
  for (const { decision, edited_text, reason } of [
    { decision: "approve" }, { decision: "approve_edited", edited_text: "    Revised\n" },
    { decision: "reject", reason: "Wait.\n\nRevise the introduction." }, { decision: "reject" },
  ]) {
    const { item_id } = (await call(client, "post_item", approval)).result;
    expect((await f.api(h, "/items/" + item_id + "/decision", { decision, edited_text, reason })).status).toBe(200);
    const fields = { decision_kind: "approval", decision_action: decision, edited_text: edited_text ?? null, note: reason ?? null };
    expect(await sweep()).toMatchObject([{ workstream_id: item_id, bot_name: name, subject: "" }]);
    expect((await callSweepTool(foreign.client, "list_unhandled_answers")).unhandled_answers).toEqual([]);
    for (const [caller, owner] of [[client, "Sales"], [other.client, name], [foreign.client, name]] as const) {
      expect(await call(caller, "get_decisions", { name: owner })).toMatchObject({ result: [], owner_messages: [] });
      expect((await call(caller, "ack_decision", { name: owner, item_id })).error).toBe("not found");
    }
    const first = await check();
    expect(first.owner_messages).toMatchObject([{ workstream_id: item_id, kind: "approval_decision", ...fields }]);
    expect(first.unread_answers).toEqual([]);
    expect(await sweep()).toEqual([]);
    expect((await check()).owner_messages).toEqual(first.owner_messages);
    expect((await check()).owner_messages).toEqual([]);
    expect((await call(client, "get_decisions", { name })).result).toEqual([
      { item_id, decision: null, decided_at: expect.any(String), ...fields },
    ]);
    expect((await call(client, "ack_decision", { name, item_id })).result).toEqual({ item_id });
    expect((await call(client, "get_decisions", { name })).result).toEqual([]);
  }
});

test("post_item creates one input card and one question per open key and owner", async () => {
  const h = await f.human(1);
  const { client } = await f.bot(h);
  const [first, repeat] = await Promise.all([call(client, "post_item", item), call(client, "post_item", item)]);
  const { item_id } = first.result;
  expect(repeat.result).toEqual({ item_id });
  expect((await call(client, "post_item", { ...item, ask: "Replacement?" })).result).toEqual({ item_id });
  const cards = (await f.board(h)).cards;
  expect(cards).toHaveLength(1);
  expect(cards[0]).toMatchObject({
    id: item_id, kind: "item", status: "input", bot_name: name, creator_kind: "bot",
    project: item.routine, subject: item.ask, artifact: item.artifact, artifact_type: "draft",
    question: item.ask, options: ["Okay", "Dismiss"],
    context: "**Draft**\n\n- [example.com](https://example.com/post)\n- [example.org](https://example.org/info?filter[]=*)",
  });
  const html = await (await f.req("/", { headers: { cookie: h.cookie + "; sima_stream=0" } })).text();
  const input = html.split('class="board-column column-input"')[1].split("</section>")[0];
  for (const part of [
    "Needs your input", 'class="bot-name">Marketing', 'class="card-project">Daily scan',
    'class="artifact-type">draft', '<h3>Use this draft?</h3>', "<strong>Draft</strong>",
    '<ul><li><a href="https://example.com/post"', 'href="https://example.org/info?filter[]=*"',
    'aria-label="Your answer"', 'aria-label="Request context"', 'value="Okay"', 'value="Dismiss"',
  ]) expect(input.includes(part), part).toBe(true);
  expect(input).not.toContain('name="note"');
  expect((await f.api(h, "/cards/" + item_id + "/context-request")).status).toBe(200);
  expect((await call(client, "get_decisions", { name })).context_requests).toEqual([
    { workstream_id: item_id, subject: item.ask },
  ]);
  expect((await call(client, "add_context", { name, workstream_id: item_id, text: "More detail" })).context_requests).toEqual([]);
  expect((await f.board(h)).cards[0]).toMatchObject({ context_text: "More detail", status: "input" });
  expect((await call(client, "post_item", { ...item, name: "Sales" })).result.item_id).not.toBe(item_id);
  const other = await f.bot(h, "Second");
  expect((await call(other.client, "post_item", item)).result.item_id).not.toBe(item_id);
  expect((await f.board(h)).cards).toHaveLength(3);
});

test("Okay with a note travels from MCP to the board and back until acknowledged", async () => {
  const h = await f.human(2);
  const { client } = await f.bot(h);
  const { item_id } = (await call(client, "post_item", item)).result;
  const ack = { name, item_id };
  expect((await call(client, "ack_decision", ack)).error).toBe("not found");
  expect((await call(client, "get_decisions", { name })).result).toEqual([]);
  const path = "/questions/" + (await f.board(h)).cards[0].question_id + "/answer";
  expect((await f.api(h, path, { answer: "Dismiss", note: "x".repeat(2001) })).status).toBe(400);
  const note = "Looks good.\n\nKeep the link.";
  expect((await f.form(h, "/api" + path, { answer: "Okay", note })).status).toBe(303);
  expect((await f.api(h, path, { answer: "Dismiss" })).status).toBe(404);
  expect((await f.board(h)).cards[0]).toMatchObject({
    status: "done", done_at: expect.any(String), question_id: null, answer: "Okay\n\n" + note,
  });
  expect((await call(client, "check_answers")).answers_need_name).toBeUndefined();
  expect((await call(client, "check_answers", { name })).unread_answers).toEqual([]);
  const poll = await call(client, "get_decisions", { name });
  expect(poll.unread_answers).toEqual([]);
  expect(poll.result).toEqual([{ item_id, decision: "okay", note, decided_at: expect.any(String) }]);
  const since = poll.result[0].decided_at;
  expect((await call(client, "get_decisions", { name, since })).result).toEqual([]);
  expect((await call(client, "get_decisions", { name, since: "2000-01-01T00:00:00Z" })).result).toEqual(poll.result);
  const other = await f.bot(h, "Second");
  const foreign = await f.bot(await f.human(3));
  for (const [caller, owner] of [[client, "Sales"], [other.client, name], [foreign.client, name]] as const) {
    expect((await call(caller, "get_decisions", { name: owner })).result).toEqual([]);
    expect((await call(caller, "ack_decision", { name: owner, item_id })).error).toBe("not found");
  }
  expect((await call(client, "ack_decision", { name, item_id: randomUUID() })).error).toBe("not found");
  expect((await call(client, "get_decisions", { name })).result).toEqual(poll.result);
  expect((await call(client, "ack_decision", ack)).result).toEqual({ item_id });
  const acked = (await f.board(h)).cards[0].acked_at;
  expect(acked).toEqual(expect.any(String));
  expect((await call(client, "ack_decision", ack)).result).toEqual({ item_id });
  expect((await f.board(h)).cards[0].acked_at).toBe(acked);
  expect((await call(client, "get_decisions", { name })).result).toEqual([]);
});

test("free text completes an item with a note only, even if it starts with a choice", async () => {
  const h = await f.human(5);
  const { client } = await f.bot(h);
  const { item_id } = (await call(client, "post_item", item)).result;
  const path = "/questions/" + (await f.board(h)).cards[0].question_id + "/answer";
  const note = "Okay\n\nWait until Friday.";
  expect((await f.api(h, path, { answer: note })).status).toBe(200);
  expect((await f.board(h)).cards[0]).toMatchObject({ status: "done", done_at: expect.any(String), question_id: null });
  const poll = await call(client, "get_decisions", { name });
  expect(poll.unread_answers).toEqual([]);
  expect(poll.result).toEqual([{ item_id, decision: null, note, decided_at: expect.any(String) }]);
  expect((await call(client, "ack_decision", { name, item_id })).result).toEqual({ item_id });
  expect((await call(client, "get_decisions", { name })).result).toEqual([]);
});

test("Dismiss without a note completes the card and frees its key for a revision", async () => {
  const h = await f.human(4);
  const { client } = await f.bot(h);
  const { item_id } = (await call(client, "post_item", item)).result;
  const path = "/questions/" + (await f.board(h)).cards[0].question_id + "/answer";
  expect((await f.api(h, path, { answer: "Dismiss" })).status).toBe(200);
  expect((await f.board(h)).cards[0].status).toBe("done");
  expect((await call(client, "post_item", item)).result.item_id).not.toBe(item_id);
  expect((await call(client, "get_decisions", { name })).result).toEqual([
    { item_id, decision: "dismiss", note: null, decided_at: expect.any(String) },
  ]);
});

test("a stale Okay cannot beat expiry even before polling or refreshing the board", async () => {
  const h = await f.human(6);
  const { client } = await f.bot(h);
  const { item_id } = (await call(client, "post_item", { ...item, expires_at: "2099-01-01T00:00:00Z" })).result;
  const path = "/questions/" + (await f.board(h)).cards[0].question_id + "/answer";
  await f.pool.query("UPDATE cards SET expires_at=now()-interval '1 minute' WHERE id=$1", [item_id]);
  expect((await f.api(h, path, { answer: "Okay" })).status).toBe(404);
  const poll = await call(client, "get_decisions", { name });
  expect(poll.result).toEqual([{ item_id, decision: "expired", note: null, decided_at: expect.any(String) }]);
  expect(poll.unread_answers).toEqual([]);
  expect((await f.api(h, path, { answer: "Okay" })).status).toBe(404);
  expect((await f.board(h)).cards[0]).toMatchObject({ status: "done", answer: "expired", question_id: null });
  expect((await call(client, "ack_decision", { name, item_id })).result).toEqual({ item_id });
});

test("board, deduplication and cleanup expire due items and keep undated items open", async () => {
  const h = await f.human(7);
  const { client } = await f.bot(h);
  const expired = { ...item, expires_at: "2020-01-01T00:00:00+01:00" };
  const first = (await call(client, "post_item", expired)).result.item_id;
  expect((await f.board(h)).cards[0]).toMatchObject({ id: first, status: "done", answer: "expired" });
  const second = (await call(client, "post_item", expired)).result.item_id;
  const open = (await call(client, "post_item", item)).result.item_id;
  expect(open).not.toBe(second);
  const third = (await call(client, "post_item", { ...expired, dedupe_key: "other" })).result.item_id;
  await f.pool.query("UPDATE cards SET done_at=now()-interval '8 days' WHERE id=$1", [first]);
  await cleanup(f.pool);
  expect((await f.pool.query("SELECT id FROM cards WHERE id=$1", [first])).rowCount).toBe(0);
  expect((await f.pool.query("SELECT id FROM questions WHERE card_id=$1", [first])).rowCount).toBe(0);
  const { rows } = await f.pool.query(
    "SELECT c.id,c.status,q.answer FROM cards c JOIN questions q ON q.card_id=c.id WHERE c.id=ANY($1::uuid[])",
    [[second, open, third]],
  );
  expect(rows).toHaveLength(3);
  expect(rows).toContainEqual({ id: open, status: "input", answer: null });
  for (const id of [second, third]) expect(rows).toContainEqual({ id, status: "done", answer: "expired" });
});

test("post_item rejects oversized fields, multiline asks, unsafe links and invalid dates", async () => {
  const h = await f.human(8);
  const { client } = await f.bot(h);
  for (const invalid of [
    { name: " " }, { routine: "x".repeat(41) }, { ask: "one\ntwo" }, { artifact: "x".repeat(2001) },
    { links: ["javascript:alert(1)"] }, { links: ["no"] }, { links: ["https://example.org/p?a=1&#s"] }, { links: ["https://example.org/p?x&copy;"] }, { expires_at: "tomorrow" },
  ]) {
    const response = await client.callTool({ name: "post_item", arguments: { ...item, ...invalid } });
    expect(response.isError).toBe(true);
  }
  expect((await f.board(h)).cards).toHaveLength(0);
});

test("competing poll and stale answer produce exactly one expiry", async () => {
  const h = await f.human(9);
  const { client } = await f.bot(h);
  const { item_id } = (await call(client, "post_item", item)).result;
  const path = "/questions/" + (await f.board(h)).cards[0].question_id + "/answer";
  await f.pool.query("UPDATE cards SET expires_at=now() WHERE id=$1", [item_id]);
  const [poll, answer] = await Promise.all([
    call(client, "get_decisions", { name }),
    f.api(h, path, { answer: "Okay" }),
  ]);
  expect(answer.status).toBe(404);
  expect(poll.result).toEqual([{ item_id, decision: "expired", note: null, decided_at: expect.any(String) }]);
  expect((await call(client, "get_decisions", { name })).result).toEqual(poll.result);
});

const chrome = process.platform === "darwin" ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" : "/usr/bin/google-chrome";
test.runIf(existsSync(chrome))("Enter in a note cannot approve an item, but keyboard users can choose either decision", async () => {
  const h = await f.human(10);
  const { client } = await f.bot(h);
  const browser = await chromium.launch({ executablePath: chrome });
  try {
    const page = await browser.newPage();
    const [key, value] = h.cookie.split("=");
    await page.context().addCookies([
      { name: key, value, url: f.base },
      { name: "sima_stream", value: "0", url: f.base },
    ]);
    for (const choice of [null, "Dismiss", "Okay"]) {
      const { item_id } = (await call(client, "post_item", item)).result;
      await page.goto(f.base);
      const input = page.locator(".column-input");
      expect(await input.locator('form[action$="/messages"]').count()).toBe(0);
      if (choice) {
        await input.getByRole("button", { name: choice, exact: true }).press("Enter");
      } else {
        const answer = input.getByRole("textbox", { name: "Your answer" });
        await answer.fill("Okay");
        await answer.press("Enter");
      }
      await input.locator("article").waitFor({ state: "detached" });
      expect((await call(client, "get_decisions", { name })).result).toContainEqual({
        item_id, decision: choice?.toLowerCase() ?? null, note: choice ? null : "Okay", decided_at: expect.any(String),
      });
    }
  } finally {
    await browser.close();
  }
}, 15000);
