import { expect, test } from "vitest";
import { fixture, type Human } from "./helpers.js";

const f = fixture();

async function addCard(
  humanId: number, status: string, subject: string, created: number, updated: number,
  id?: string,
) {
  const { rows } = await f.pool.query(
    "INSERT INTO cards(workspace_id,kind,subject,status,creator_kind,creator_name,created_at,updated_at,id) " +
      "SELECT w.id,'thread',$2,$3,'bot','Bot', $4::timestamptz,$5::timestamptz,COALESCE($6::uuid,gen_random_uuid()) " +
      "FROM workspaces w JOIN users u ON u.id=w.user_id WHERE u.github_id=$1 RETURNING id",
    [String(humanId), subject, status, at(created), at(updated), id ?? null],
  );
  return rows[0].id as string;
}

function at(day: number) {
  return new Date(Date.UTC(2026, 0, day));
}

async function expectColumn(h: Human, status: string, subjects: string[]) {
  const response = await f.req("/", { headers: { cookie: h.cookie + "; sima_stream=0" } });
  expect(response.status).toBe(200);
  const html = await response.text();
  const column = html.split('class="board-column column-' + status + '"')[1].split("</section>")[0];
  expect(Array.from(column.matchAll(/<h3>(.*?)<\/h3>/g), m => m[1])).toEqual(subjects);

  const board = await f.board(h);
  expect(board.cards
    .filter((c: { status: string }) => c.status === status)
    .map((c: { subject: string }) => c.subject)).toEqual(subjects);
}

test.each([
  [201, "progress"],
  [202, "review"],
  [203, "done"],
] as const)("%s: %s cards are sorted by newest update, not creation", async (humanId, status) => {
  const h = await f.human(humanId);
  await addCard(humanId, status, "Middle update", 1, 5);
  await addCard(humanId, status, "Newest update", 2, 6);
  await addCard(humanId, status, "Oldest update", 3, 4);
  await expectColumn(h, status, ["Newest update", "Middle update", "Oldest update"]);
});

test("review cards with equal activity are sorted by ascending id", async () => {
  const h = await f.human(205);
  await addCard(205, "review", "Larger id", 1, 5, "ffffffff-ffff-4fff-8fff-ffffffffffff");
  await addCard(205, "review", "Smaller id", 1, 5, "00000000-0000-4000-8000-000000000001");
  await f.pool.query("ANALYZE cards");
  await expectColumn(h, "review", ["Smaller id", "Larger id"]);
});

test("input cards are sorted by the later of their update and open question", async () => {
  const h = await f.human(204);
  const { rows: [bot] } = await f.pool.query(
    "INSERT INTO bots(workspace_id,client_id,name) " +
      "SELECT w.id,'sort-test-bot','Bot' FROM workspaces w JOIN users u ON u.id=w.user_id " +
      "WHERE u.github_id=$1 RETURNING id",
    ["204"],
  );
  const newQuestion = await addCard(204, "input", "Newest question", 1, 2);
  const newUpdate = await addCard(204, "input", "Recent update", 1, 5);
  const oldActivity = await addCard(204, "input", "Old activity", 1, 3);

  for (const [cardId, day] of [[newQuestion, 6], [newUpdate, 2], [oldActivity, 4]] as const) {
    await f.pool.query("UPDATE cards SET bot_id=$2 WHERE id=$1", [cardId, bot.id]);
    await f.pool.query(
      "INSERT INTO questions(workspace_id,card_id,bot_id,question,options,context,asked_at) " +
        "SELECT workspace_id,id,$2,'Proceed?','[\"yes\",\"no\"]','Context',$3 FROM cards WHERE id=$1",
      [cardId, bot.id, at(day)],
    );
  }

  await expectColumn(h, "input", ["Newest question", "Recent update", "Old activity"]);
});
