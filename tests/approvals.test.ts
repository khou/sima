import { expect, test } from "vitest";
import { call, fixture } from "./helpers.js";

const f = fixture();
const proposal = {
  name: "Editor", routine: "Drafts", ask: "Use this draft?", decision_kind: "approval",
  action: "Publish <script>title</script>", artifact: "**Proposal** </textarea><img src=x> [mail](mailto:a@example.org)",
};
const path = (id: string) => "/items/" + id + "/decision";

test("the previous get_decisions parser can read approvals before acknowledging them", async () => {
  const h = await f.human(5);
  const { client } = await f.bot(h);
  const edited_text = "  Revised first line\n\nKeep this paragraph.\n";
  const reason = "Wait.\n\nCheck the date.";
  for (const [input, expected] of [
    [{ decision: "approve_edited", edited_text }, { decision: "approved with edits", note: edited_text }],
    [{ decision: "approve" }, { decision: "okay", note: null }],
    [{ decision: "reject", reason }, { decision: "dismiss", note: reason }],
  ] as const) {
    const { item_id } = (await call(client, "post_item", proposal)).result;
    expect((await f.api(h, path(item_id), input)).status).toBe(200);
    // The previous release reads only answer and splits at the first blank line.
    const { rows: [row] } = await f.pool.query(
      "SELECT q.answer FROM cards c JOIN questions q ON q.card_id=c.id WHERE c.id=$1 AND c.status='done' AND c.acked_at IS NULL AND q.answered_at IS NOT NULL",
      [item_id],
    );
    const [decision, ...note] = row.answer.split("\n\n");
    expect({ decision: decision === "Note" ? null : decision.toLowerCase(), note: note.join("\n\n") || null }).toEqual(expected);
    expect((await call(client, "ack_decision", { name: proposal.name, item_id })).result).toEqual({ item_id });
  }
});

test("answers from the previous release never authorize an open approval", async () => {
  const h = await f.human(6);
  const { client } = await f.bot(h);
  const text = "Okay for review.\n\nDo not publish.";
  // The old answer route prefixed typed replies with Note. Its API also accepted Okay directly.
  for (const [answer, note] of [["Note\n\n" + text, text], ["Okay", "Okay"]]) {
    const { item_id } = (await call(client, "post_item", proposal)).result;
    await f.pool.query("UPDATE questions SET answer=$2,answered_at=now() WHERE card_id=$1 AND answered_at IS NULL", [item_id, answer]);
    await f.pool.query("UPDATE cards SET status='done',done_at=now() WHERE id=$1 AND status='input'", [item_id]);
    expect((await call(client, "get_decisions", { name: proposal.name })).result).toEqual([{
      item_id, decision_kind: "approval", decision: null, decision_action: null, edited_text: null, note, decided_at: expect.any(String),
    }]);
    await call(client, "ack_decision", { name: proposal.name, item_id });
  }
});

test("only the signed-in workspace can decide, and only through the matching route", async () => {
  const h = await f.human(1);
  const { client } = await f.bot(h);
  const { item_id } = (await call(client, "post_item", proposal)).result;
  const card = (await f.board(h)).cards[0];
  const approve = { decision: "approve" };
  expect((await f.req("/api" + path(item_id), { method: "POST" })).status).toBe(401);
  expect((await f.api(h, path(item_id), approve, "POST", false)).status).toBe(403);
  expect((await f.api(h, path(item_id), approve, "POST", true, "https://example.org")).status).toBe(403);
  expect((await f.api(await f.human(2), path(item_id), approve)).status).toBe(404);
  expect((await f.api(h, "/questions/" + card.question_id + "/answer", { answer: "Okay" })).status).toBe(404);
  const old = (await call(client, "post_item", { name: "Editor", routine: "Drafts", ask: "Ready?", artifact: "Draft" })).result;
  expect((await f.api(h, path(old.item_id), approve)).status).toBe(404);
  for (const invalid of [
    {}, { decision: "okay" }, { decision: "approve_edited" }, { decision: "approve_edited", edited_text: " " },
    { decision: "approve_edited", edited_text: "x".repeat(8001) }, { decision: "reject", reason: "x".repeat(2001) },
    { decision: "approve", edited_text: "Not reviewed" }, { decision: "reject", edited_text: "Draft" },
  ]) expect((await f.api(h, path(item_id), invalid)).status).toBe(400);
  expect((await call(client, "get_decisions", { name: "Editor" })).result).toEqual([]);
  const results = await Promise.all([approve, { decision: "reject" }].map(body => f.api(h, path(item_id), body)));
  expect(results.map(r => r.status).sort()).toEqual([200, 404]);
  expect((await f.pool.query("SELECT id FROM owner_messages WHERE card_id=$1", [item_id])).rowCount).toBe(1);
});

test("late approvals stay expired and decisions share the session post limit", async () => {
  const h = await f.human(3);
  const { client } = await f.bot(h);
  const { item_id } = (await call(client, "post_item", { ...proposal, expires_at: "2020-01-01T00:00:00Z" })).result;
  const decide = () => f.api(h, path(item_id), { decision: "approve" });
  expect((await decide()).status).toBe(404);
  expect((await call(client, "get_decisions", { name: "Editor" })).result[0]).toMatchObject({
    decision: "expired", decision_kind: "approval", decision_action: null, edited_text: null,
  });
  for (let i = 1; i < 30; i++) expect((await decide()).status).toBe(404);
  expect((await decide()).status).toBe(429);
  expect((await f.api(h, "/tasks")).status).toBe(429);
});

test("the board escapes the action, Markdown, edits and reason, and links the previous item", async () => {
  const h = await f.human(4);
  const { client } = await f.bot(h);
  const board = async () => (await f.req("/", { headers: { cookie: h.cookie + "; sima_stream=0" } })).text();
  const { item_id } = (await call(client, "post_item", proposal)).result;
  const open = await board();
  expect(open).toContain("<h3>Publish &lt;script&gt;title&lt;/script&gt;</h3>");
  expect(open).toContain("<strong>Proposal</strong> &lt;/textarea&gt;&lt;img src=x&gt;");
  expect(open).not.toContain('href="mailto:');
  expect(open).not.toContain('<img src=x>');
  expect(open).not.toContain('value="Okay"');
  expect((await f.api(h, path(item_id), { decision: "reject", reason: "<script>reason</script>" })).status).toBe(200);
  const revision = (await call(client, "post_item", { ...proposal, revision_of: item_id })).result;
  const edited_text = "  </textarea><script>edits</script>\n";
  expect((await f.api(h, path(revision.item_id), { decision: "approve_edited", edited_text })).status).toBe(200);
  const done = await board();
  expect(done).toContain('href="#item-' + item_id + '"');
  expect(done).toContain("Revision of ");
  expect(done).toContain("&lt;script&gt;reason&lt;/script&gt;");
  expect(done).toContain("&lt;script&gt;edits&lt;/script&gt;");
  expect(done).not.toMatch(/<script>(reason|edits|title)/);
  expect((await call(client, "get_decisions", { name: "Editor" })).result[1].edited_text).toBe(edited_text);
});
