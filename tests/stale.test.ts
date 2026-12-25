import { expect, test } from "vitest";
import { fixture, call, callSweepTool, question, type Human } from "./helpers.js";
import { testPng } from "./png-fixture.js";

const f = fixture();
type BotClient = Awaited<ReturnType<typeof f.bot>>["client"];
const hint = "Update each stale card, or set its status. Use review only when you wait on someone else. First, set up a watcher for replies or state changes. If you cannot, use input. When you move a card to review, update its live line to show what the card waits for. Use input when it waits on the owner. Use done when it is complete.";
const rule = "Keep each card's status true. A card in progress with no update for 30 minutes shows as stale.";

async function start(client: BotClient, subject: string, name?: string) {
  return (await call(client, "start_workstream", { subject, name })).result.id as string;
}

async function age(id: string, interval: string) {
  const { rows } = await f.pool.query(
    "UPDATE cards SET updated_at=now()-$2::interval WHERE id=$1 RETURNING id AS workstream_id,subject,updated_at AS last_update_at",
    [id, interval],
  );
  return { ...rows[0], last_update_at: rows[0].last_update_at.toISOString() };
}

async function boardHtml(h: Human) {
  return (await f.req("/", { headers: { cookie: h.cookie + "; sima_stream=0" } })).text();
}

function cardHtml(html: string, subject: string) {
  const card = html.match(/<article\b[^>]*>[\s\S]*?<\/article>/g)?.find(c => c.includes("<h3>" + subject + "</h3>"));
  expect(card).toBeDefined();
  return card!;
}

test("only progress cards at least 30 minutes old are stale", async () => {
  const h = await f.human(920);
  const { client } = await f.bot(h, "Sales");
  const fresh = await start(client, "Fresh", "Sales");
  const edge = await start(client, "At threshold", "Sales");
  const old = await start(client, "Old", "Sales");
  await age(fresh, "29 minutes 50 seconds");
  const threshold = await age(edge, "30 minutes");
  const stale = await age(old, "31 minutes");

  for (const status of ["input", "review", "done", "todo"]) {
    const id = await start(client, status, "Sales");
    await f.pool.query("UPDATE cards SET status=$2 WHERE id=$1", [id, status]);
    await age(id, "45 minutes");
  }

  const html = await boardHtml(h);
  expect(html).toMatch(/data-now="\d+"/);
  expect(cardHtml(html, "Fresh")).toMatch(/data-updated="\d+"/);
  expect(cardHtml(html, "Fresh")).not.toContain("stale-mark");
  expect(cardHtml(html, "At threshold")).toContain("Stale · 30m");
  expect(cardHtml(html, "Old")).toContain("Stale · 31m");
  for (const status of ["input", "review", "done"]) {
    expect(cardHtml(html, status)).not.toMatch(/stale-mark|data-updated/);
  }
  expect(html).not.toContain("<h3>todo</h3>");

  const data = await call(client, "check_answers", { name: "Sales" });
  expect(data.stale_cards).toEqual([stale, threshold]);
  expect(data.stale_hint).toBe(hint);
  expect(data.rules).toContain(rule);
  expect(html.match(/<code id="setup-text">([\s\S]*?)<\/code>/)?.[1]).toContain(rule.replace("'", "&#39;"));
  const tools = (await client.listTools()).tools;
  expect(tools.find(t => t.name === "check_answers")?.description).toContain("your stale cards");
});

test("updates, status changes and human answers reset staleness", async () => {
  const h = await f.human(921);
  const { client } = await f.bot(h, "Sales");
  const id = await start(client, "Work", "Sales");
  async function checkStale(expected: boolean) {
    expect(cardHtml(await boardHtml(h), "Work").includes("stale-mark")).toBe(expected);
    const data = await call(client, "check_answers", { name: "Sales" });
    expect(data.stale_cards).toHaveLength(expected ? 1 : 0);
    if (!expected) expect(data).not.toHaveProperty("stale_hint");
  }

  await age(id, "45 minutes");
  await checkStale(true);
  await call(client, "update", { workstream_id: id, name: "Sales", line: "Working" });
  await checkStale(false);
  await f.pool.query("UPDATE cards SET updated_at=now()-interval '45 minutes',live_line_at=now()-interval '45 minutes' WHERE id=$1", [id]);
  await checkStale(true);
  await call(client, "set_status", { workstream_id: id, status: "review" });
  await checkStale(false);
  await call(client, "set_status", { workstream_id: id, status: "progress" });
  await checkStale(false);

  const q = (await call(client, "ask", question(id))).result.id;
  await age(id, "45 minutes");
  await checkStale(false);
  expect((await f.api(h, "/questions/" + q + "/answer", { answer: "yes" })).status).toBe(200);
  expect((await f.board(h)).cards.find((c: { id: string }) => c.id === id).status).toBe("progress");
  await checkStale(false);
});

test("named stale cards are isolated by owner, connection and workspace", async () => {
  const h = await f.human(922);
  const { client } = await f.bot(h, "Shared connection");
  const sales = await age(await start(client, "Sales work", "Sales"), "45 minutes");
  const engineering = await age(await start(client, "Engineering work", "Engineer"), "32 minutes");
  const legacy = await age(await start(client, "Legacy work"), "45 minutes");
  const other = await f.bot(h, "Other connection");
  const foreign = await f.bot(await f.human(923), "Shared connection");

  for (const [bot, name, cards] of [
    [client, "Sales", [sales]],
    [client, "Engineer", [engineering]],
    [client, "Shared connection", [legacy]],
    [client, "sales", []],
    [other.client, "Sales", []],
    [foreign.client, "Sales", []],
  ] as const) {
    const data = await call(bot, "check_answers", { name });
    expect(data.stale_cards).toEqual(cards);
    expect(data.stale_hint).toBe(cards.length ? hint : undefined);
  }

  const unnamed = await call(client, "check_answers");
  expect(unnamed).not.toHaveProperty("stale_cards");
  expect(unnamed).not.toHaveProperty("stale_hint");

  const work = await start(client, "New work", "Sales");
  for (const [tool, args] of [
    ["start_workstream", { subject: "More work", name: "Sales" }],
    ["update", { workstream_id: work, name: "Sales", line: "Working" }],
    ["set_status", { workstream_id: work, status: "review" }],
    ["ask", question(work)],
    ["set_avatar", { name: "Sales", image_base64: testPng().toString("base64") }],
  ] as const) {
    const data = await call(client, tool, args);
    expect(data.error).toBeUndefined();
    expect(data).not.toHaveProperty("stale_cards");
    expect(data).not.toHaveProperty("stale_hint");
  }
});

test("list_stale_cards shows all workspace owners with or without a caller name", async () => {
  const h = await f.human(924);
  const { client } = await f.bot(h, "Shared connection");
  const other = await f.bot(h, "Chief");
  const foreign = await f.bot(await f.human(925), "Chief");
  expect(await callSweepTool(other.client, "list_stale_cards")).toEqual({ owner_messages: [], new_tasks: [], stale_cards: [] });

  const sales = await age(await start(client, "Sales work", "Sales"), "45 minutes");
  const legacy = await age(await start(client, "Legacy work"), "30 minutes");
  const own = await age(await start(other.client, "Other work", "Ops"), "35 minutes");
  await start(client, "Fresh", "Sales");
  const review = await start(client, "Waiting", "Sales");
  await call(client, "set_status", { workstream_id: review, status: "review" });
  await age(review, "60 minutes");

  const expected = {
    owner_messages: [], new_tasks: [],
    stale_cards: [
      { ...sales, bot_name: "Sales", status: "progress" },
      { ...own, bot_name: "Ops", status: "progress" },
      { ...legacy, bot_name: "Shared connection", status: "progress" },
    ],
  };
  expect(await callSweepTool(other.client, "list_stale_cards", "Chief")).toEqual(expected);
  expect(await callSweepTool(other.client, "list_stale_cards")).toEqual(expected);
  expect(await callSweepTool(foreign.client, "list_stale_cards")).toEqual({ owner_messages: [], new_tasks: [], stale_cards: [] });
});

test("list_stale_cards leaves unread answers untouched for check_answers", async () => {
  const h = await f.human(926);
  const { client } = await f.bot(h, "Chief");
  const id = await start(client, "Decision", "Chief");
  const q = (await call(client, "ask", question(id))).result.id;
  expect((await f.api(h, "/questions/" + q + "/answer", { answer: "yes" })).status).toBe(200);

  expect(await callSweepTool(client, "list_stale_cards", "Chief")).toEqual({ owner_messages: [], new_tasks: [], stale_cards: [] });
  expect((await f.pool.query("SELECT sent_call,delivered_at FROM questions WHERE id=$1", [q])).rows)
    .toEqual([{ sent_call: null, delivered_at: null }]);
  expect((await call(client, "check_answers", { name: "Chief" })).unread_answers)
    .toMatchObject([{ question_id: q, answer: "yes" }]);
});

test("list_stale_cards skips cards of removed bots", async () => {
  const h = await f.human(927);
  const reader = await f.bot(h, "Chief");
  const gone = await f.bot(h, "Gone connection");
  const card = await age(await start(gone.client, "Old work", "Gone"), "45 minutes");
  expect((await callSweepTool(reader.client, "list_stale_cards")).stale_cards).toHaveLength(1);
  await f.pool.query("UPDATE bots SET removed=true WHERE id=(SELECT bot_id FROM cards WHERE id=$1)", [card.workstream_id]);
  expect(await f.pool.query("SELECT status FROM cards WHERE id=$1", [card.workstream_id]).then(r => r.rows[0].status)).toBe("progress");
  expect(await callSweepTool(reader.client, "list_stale_cards")).toEqual({ owner_messages: [], new_tasks: [], stale_cards: [] });
});
