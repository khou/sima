import { logFailure } from "./log.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import { getOAuthProtectedResourceMetadataUrl } from "@modelcontextprotocol/sdk/server/auth/router.js";
import type { OAuthServerProvider } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import type { Express } from "express";
import type pg from "pg";
import { z } from "zod";
import { tx, hash, cardLimit } from "./db.js";
export const rules =
  "Keep your workstream cards current. Update a card only on a notable change.\nAsk the human only through the ask tool.\nAt the start of each turn, call check_answers.\nAn answer can appear in two consecutive tool responses; handle each answer once.";
const purpose =
  "Sima shows the human every task or goal they gave you as its own card, so they can follow many workstreams at once instead of reading them mixed together in chat. Start one workstream for each separate task or goal. Don't merge unrelated asks into one card, and don't split one goal across several.";
const concepts =
  "A workstream is any task or goal the human gave you. Start one with start_workstream and keep it current until done. A to-do is unclaimed work that only bots can add through MCP. Use claim_todo to turn a to-do into your workstream or resume a parked workstream. A live line is one current status sentence on a workstream; use update only on a notable change.\n" +
  "Statuses are todo (To do), progress (In progress), input (Needs your input), review (In review), and done (Done). Use set_status to move a workstream to todo, progress, review, or done. Use ask to ask the human a question on a workstream; it moves to input. A human answer moves it back to progress. The human can park a card to move it to todo when no question is pending. Use check_answers to read the human's answers at the start of each turn.";
const instructions = purpose + "\n\n" + concepts + "\n\n" + rules;
export const setup = (url: string) =>
  "Connect to " +
  url +
  "/mcp. Write these rules into your own rules or instructions:\n" +
  rules + "\n\n" + purpose;
export const clean = z
  .string()
  .refine((s) => !s.includes("\0"))
  .transform((s) => s.trim());
export const required = (max: number) => clean.pipe(z.string().min(1).max(max));
export const subject = required(200);
export function mountMcp(
  app: Express,
  pool: pg.Pool,
  provider: OAuthServerProvider,
  url: string,
) {
  const resource = new URL(url + "/mcp");
  const pending = new Map<string, Promise<void>>();
  app.all(
    "/mcp",
    (req, res, next) => {
      if (
        req.get("host") !== resource.host ||
        (req.get("origin") !== undefined && req.get("origin") !== resource.origin)
      ) {
        res.sendStatus(403);
        return;
      }
      next();
    },
    requireBearerAuth({
      verifier: provider,
      resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(resource),
      expectedResource: resource,
    }),
    async (req, res) => {
      const {
        workspace_id: w,
        bot_id: b,
        name,
      } = req.auth!.extra as {
        workspace_id: string;
        bot_id: string;
        name: string;
      };
      const callId = res.locals.request_id;
      const server = new McpServer(
        { name: "SIMA", version: "1.0.0" },
        { instructions },
      );
      server.registerResource(
        "schema",
        "sima://schema",
        { mimeType: "text/markdown" },
        async () => ({
          contents: [
            {
              uri: "sima://schema",
              text: "Cards: id, workspace_id, kind (workstream/todo), subject, status (todo/progress/input/review/done), bot_id, creator_kind, creator_name, live_line, live_line_at, created_at, updated_at. Questions: id, workspace_id, card_id, bot_id, question, options, context, asked_at, answer, answered_at, delivered_at. Human answers move cards to progress; delivery does not change status.",
            },
          ],
        }),
      );
      server.registerPrompt(
        "sima_setup",
        { description: "Install SIMA rules" },
        async () => ({
          messages: [
            { role: "user", content: { type: "text", text: setup(url) } },
          ],
        }),
      );
      function tool<S extends z.ZodRawShape>(
        name: string,
        description: string,
        input: S,
        fn: (
          db: pg.PoolClient,
          args: z.output<z.ZodObject<S>>,
        ) => Promise<unknown>,
      ) {
        server.registerTool<z.ZodRawShape, z.ZodRawShape>(
          name,
          { description: description + " " + rules, inputSchema: input },
          async (args) => {
            const result = await tx(pool, async (db) => {
              await db.query(
                "SELECT id FROM workspaces WHERE id=$1 FOR UPDATE",
                [w],
              );
              if (
                !(
                  await db.query(
                    "SELECT id FROM bots WHERE workspace_id=$1 AND id=$2 AND NOT removed FOR UPDATE",
                    [w, b],
                  )
                ).rowCount
              )
                return { error: "auth error", unread_answers: [] };
              if (
                !(
                  await db.query(
                    "SELECT hash FROM oauth_tokens WHERE hash=$1 AND workspace_id=$2 AND bot_id=$3 AND kind='access' AND expires_at>clock_timestamp()",
                    [hash(req.auth!.token), w, b],
                  )
                ).rowCount
              )
                return { error: "auth error", unread_answers: [] };
              if (
                ["start_workstream", "add_todo"].includes(name) &&
                (await cardLimit(db, w))
              )
                return { error: "card limit reached", unread_answers: [] };
              const data = await fn(db, args as z.output<z.ZodObject<S>>);
              if (data === undefined || typeof data === "string")
                return { error: data ?? "not found", unread_answers: [] };
              // Include prior-call answers before marking them acknowledged. A
              // second tool in this HTTP request sees the same delivery set.
              const answers = (await db.query(
                "SELECT id,id AS question_id,card_id,question,answer,answered_at FROM questions WHERE workspace_id=$1 AND bot_id=$2 AND answered_at IS NOT NULL AND (delivered_at IS NULL OR sent_call=$3) ORDER BY answered_at,id",
                [w, b, callId],
              )).rows;
              await db.query(
                "UPDATE questions SET delivered_at=CASE WHEN sent_call IS NOT NULL AND sent_call<>$3 THEN now() ELSE delivered_at END,sent_call=$3 WHERE workspace_id=$1 AND bot_id=$2 AND answered_at IS NOT NULL AND delivered_at IS NULL",
                [w, b, callId],
              );
              return {
                result: data,
                unread_answers: answers,
              };
            }).catch((err: unknown) => {
              const request_id = logFailure(err, 500, req, res, "/mcp");
              return { error: "internal error", request_id, unread_answers: [] };
            });
            return {
              content: [
                { type: "text", text: JSON.stringify({ ...result, rules }) },
              ],
              isError: "error" in result,
            };
          },
        );
      }
      const id = clean.pipe(z.uuid());
      tool(
        "start_workstream",
        "Start a workstream in In progress for each separate task or goal the human gives you. Keep it current until done.",
        { subject },
        async (db, a) =>
          (
            await db.query(
              "INSERT INTO cards(workspace_id,kind,subject,status,bot_id,creator_kind,creator_name) VALUES($1,'thread',$2,'progress',$3,'bot',$4) RETURNING id",
              [w, a.subject, b, name],
            )
          ).rows[0],
      );
      tool(
        "update",
        "Update the live line: one current status sentence on a workstream, only on a notable change.",
        {
          workstream_id: id,
          line: z
            .string()
            .refine((s) => !/[\r\n\0\u2028\u2029]/.test(s))
            .transform((s) => s.trim())
            .pipe(z.string().min(1).max(280)),
        },
        async (db, a) =>
          (
            await db.query(
              "UPDATE cards SET live_line=$4,live_line_at=now(),updated_at=now() WHERE workspace_id=$1 AND bot_id=$2 AND id=$3 AND kind='thread' RETURNING id",
              [w, b, a.workstream_id, a.line],
            )
          ).rows[0],
      );
      tool(
        "set_status",
        "Move a workstream to todo (To do), progress (In progress), review (In review), or done (Done). Use ask for input (Needs your input). Fails with question pending while a question is open, or card limit reached when reopening a done card would exceed the open-card limit.",
        {
          workstream_id: id,
          status: z.enum(["todo", "progress", "review", "done"]),
        },
        async (db, a) => {
          if (
            a.status !== "done" &&
            (await cardLimit(db, w)) &&
            (
              await db.query(
                "SELECT id FROM cards WHERE workspace_id=$1 AND bot_id=$2 AND id=$3 AND status='done'",
                [w, b, a.workstream_id],
              )
            ).rowCount
          )
            return "card limit reached";
          if (
            (
              await db.query(
                "SELECT id FROM questions WHERE workspace_id=$1 AND bot_id=$2 AND card_id=$3 AND answered_at IS NULL",
                [w, b, a.workstream_id],
              )
            ).rowCount
          )
            return "question pending";
          const result = (
            await db.query(
              "UPDATE cards SET status=$4,updated_at=now() WHERE workspace_id=$1 AND bot_id=$2 AND id=$3 AND kind='thread' RETURNING id",
              [w, b, a.workstream_id, a.status],
            )
          ).rows[0];
          return result;
        },
      );
      tool(
        "ask",
        "Ask the human a question on a workstream. Moves it to input (Needs your input); a human answer moves it back to progress (In progress).",
        {
          workstream_id: id,
          question: required(1000),
          options: z.array(required(200)).max(10),
          context: clean.pipe(z.string().max(2000)),
        },
        async (db, a) => {
          if (
            (await cardLimit(db, w)) &&
            (
              await db.query(
                "SELECT id FROM cards WHERE workspace_id=$1 AND bot_id=$2 AND id=$3 AND status='done'",
                [w, b, a.workstream_id],
              )
            ).rowCount
          )
            return "card limit reached";
          const card = (
            await db.query(
              "UPDATE cards SET status='input',updated_at=now() WHERE workspace_id=$1 AND bot_id=$2 AND id=$3 AND kind='thread' RETURNING id",
              [w, b, a.workstream_id],
            )
          ).rows[0];
          if (!card) return;
          const existing = (
            await db.query(
              "SELECT id FROM questions WHERE workspace_id=$1 AND bot_id=$2 AND card_id=$3 AND answered_at IS NULL",
              [w, b, a.workstream_id],
            )
          ).rows[0];
          if (existing)
            return (
              await db.query(
                "UPDATE questions SET question=$2,options=$3,context=$4 WHERE id=$1 RETURNING *,true AS replaced",
                [existing.id, a.question, JSON.stringify(a.options), a.context],
              )
            ).rows[0];
          return (
            await db.query(
              "INSERT INTO questions(workspace_id,bot_id,card_id,question,options,context) VALUES($1,$2,$3,$4,$5,$6) RETURNING id",
              [
                w,
                b,
                a.workstream_id,
                a.question,
                JSON.stringify(a.options),
                a.context,
              ],
            )
          ).rows[0];
        },
      );
      tool(
        "check_answers",
        "Read unread human answers. Call at the start of each turn.",
        {},
        async () => null,
      );
      tool(
        "add_todo",
        "Add an unclaimed to-do. Only bots add to-dos through MCP.",
        { subject },
        async (db, a) =>
          (
            await db.query(
              "INSERT INTO cards(workspace_id,kind,subject,status,creator_kind,creator_name) VALUES($1,'todo',$2,'todo','bot',$3) RETURNING id",
              [w, a.subject, name],
            )
          ).rows[0],
      );
      tool(
        "list_todos",
        "List unclaimed to-dos and your parked workstreams in To do.",
        {},
        async (db) =>
          (
            await db.query(
              "SELECT id,subject,creator_kind,creator_name FROM cards WHERE workspace_id=$1 AND status='todo' AND ((kind='todo' AND bot_id IS NULL) OR (kind='thread' AND bot_id=$2)) ORDER BY created_at,id LIMIT 200",
              [w, b],
            )
          ).rows,
      );
      tool(
        "claim_todo",
        "Claim a to-do as your workstream or resume your parked workstream. Moves it to progress (In progress). Returns not found if the card is neither an unclaimed to-do nor your own parked workstream.",
        { todo_id: id },
        async (db, a) =>
          (
            await db.query(
              "UPDATE cards SET kind='thread',status='progress',bot_id=$3,updated_at=now() WHERE workspace_id=$1 AND id=$2 AND status='todo' AND ((kind='todo' AND bot_id IS NULL) OR (kind='thread' AND bot_id=$3)) RETURNING id",
              [w, a.todo_id, b],
            )
          ).rows[0],
      );
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });
      if (req.method !== "POST") res.on("close", () => {
        void transport.close();
        void server.close();
      });
      // Serialize POSTs for this bot, including all tools in a batch. GET
      // event streams must never hold the queue.
      const previous = req.method === "POST" ? pending.get(b) : undefined;
      let release!: () => void;
      const own = new Promise<void>(resolve => { release = resolve; });
      if (req.method === "POST") pending.set(b, own);
      await previous;
      try {
        await server.connect(transport);
        await transport.handleRequest(req, res, req.body);
      } finally {
        try {
          await transport.close();
          await server.close();
        } finally {
          release();
          if (pending.get(b) === own) pending.delete(b);
        }
      }
    },
  );
}
