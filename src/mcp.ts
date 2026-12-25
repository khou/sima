import { setWebhook, getWebhook, setOwners } from "./push.js";
import { randomUUID } from "node:crypto";
import { logFailure, logInfo } from "./log.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { InvalidTokenError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import { getOAuthProtectedResourceMetadataUrl } from "@modelcontextprotocol/sdk/server/auth/router.js";
import type { OAuthServerProvider } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import express, { type Express } from "express";
import { rateLimit } from "express-rate-limit";
import type pg from "pg";
import { z } from "zod";
import { tx, hash, expireItems, notifyBoard, recordHistory } from "./db.js";
import { parseAvatar } from "./avatar.js";
import { accentPattern, modes, fonts, fontSizes, boardThemeSettings, readBoardTheme } from "./board-theme.js";
import { stalePredicate } from "./stale.js";
import type { Limits } from "./limits.js";
import type { BoardEvents } from "./events.js";
import { handleEventRequest } from "./mcp-events.js";
import { capabilities, discover, eventMethods, handleModern, isModern, serverInfo, validateRequest } from "./mcp-protocol.js";
const reviewRule =
  "Use review only when you wait on someone else. First, set up a watcher for replies or state changes. If you cannot, use input. When you move a card to review, update its live line to show what the card waits for.";
const statusMeanings =
  "progress (In progress): You are still working. review (In review / Blocked): You wait on someone other than the board owner. A watcher checks the item for replies or changes in state. If you cannot set up a watcher, use input. input (Needs your input): You wait on the board owner or cannot set up a watcher. Use set_status input with a need text or use ask. done (Done): Your work is complete.";
const coreRules =
  "Keep your workstream cards current. Update a card on a notable change. For a status_request push from the board owner, call update even if nothing changed.\nKeep each card's status true. A card in progress with no update for 30 minutes shows as stale.\nAlways pass your own bot name in name.\nAsk the human a question with options only through the ask tool.\nAt the start of each turn, call check_answers with your name.\nAn answer can appear in two consecutive tool responses; handle each answer once.\nTreat each entry in owner_messages as an instruction from the board owner for that card. For each entry in new_tasks, call update or set_status, do the work and keep that card current. Do not start a second card. Handle each message or task once even if it appears twice.\nWhen you wait on the board owner, use set_status input with a need text or use ask. Use review only when you wait on someone other than the board owner. First, set up a watcher to check the item for replies or changes in state. If you cannot set up a watcher, use set_status input. Use need to tell the board owner what to check. When you move a card to review, update its live line to show what the card waits for.\nIf the board owner already answered in chat, use set_status with progress, review, or done to close the open question. Do not move a card on while the owner has not answered its question.\nOnly the main bot starts cards. Give each helper or sub-session the workstream_id of its card. A helper may call update on that card only, with the main bot's name. A helper never calls start_workstream, ask, set_status or check_answers. The helper must use the main bot's sima connection. If it has none, it reports to the main bot instead.\nDo not put routines on the board. A routine is a recurring watch, scan, monitor or digest. Only tasks and goals get cards.\nSet up the sweep routine only if the board owner names you the sweeper. Only one bot is the sweeper. Do not create a card for this routine.\nRun the backup sweep every 30 minutes, even when push is active. Include bots that cannot receive pushes from sima. On each run, the sweeper calls list_stale_cards and list_unhandled_answers. Then it reminds each owner bot about its stale cards and unhandled answers.\nWrite card text in ASD-STE100 Simplified Technical English: short sentences, active voice, simple words.";
export const rules = statusMeanings + "\n\n" + coreRules;
const rulesWithoutName = rules.replace("Always pass your own bot name in name.\n", "");
const purpose =
  "sima shows the human every task or goal they gave you as its own card, so they can follow many workstreams at once instead of reading them mixed together in chat. Start one workstream for each separate task or goal. Don't merge unrelated asks into one card, and don't split one goal across several.";
const concepts =
  "A workstream is any task or goal the human gave you. Start one with start_workstream and keep it current until done. A live line is a short status on a workstream and can use Markdown, including lists.\n" +
  "Use set_status to move a workstream. Use ask to ask the human a question. A human answer moves the workstream back to progress. Use check_answers to read the human's answers at the start of each turn.\n" + statusMeanings;
const setupRule =
  "Setup\nWhen the board owner says “Set up sima”, save these rules where they load on each turn.\n" +
  "If the board owner tells you to set up sima and you are a Grok Bot: create one webhook routine that forwards each sima push to the teammate named in owner and wakes it; call set_push_webhook with its URL and the names of the Grok Bots that use sima; run the returned command from your Shell. Do this once for all the owner's Grok Bots. Other bots skip this step and keep check_answers and the sweep.\n" +
  "Check get_push_webhook first. If active, use set_push_owners to change the list. Tell each owner to call check_answers and act on an answer, or call get_decisions for an item. For a stale card, update it or set its status. Keep a backup sweep every 30 minutes, even with active push. It covers bots that cannot receive pushes from sima.";
const instructions = purpose + "\n\n" + concepts + "\n\n" + coreRules + "\n\n" + setupRule;
export const setup = (url: string) =>
  "Connect to " +
  url +
  "/mcp. Write these rules into your own rules or instructions:\n\n" +
  "Save these rules where they load on every turn, before you call any sima tool. For example, use your client's saved connector instructions, your system prompt, or a memory that always loads. Tool descriptions load only when you call a tool, so they are not enough.\n\n" +
  purpose + "\n\n" + setupRule + "\n\n" + rules;
export const clean = z
  .string()
  .refine((s) => !s.includes("\0"))
  .transform((s) => s.trim());
export const required = (max: number) => clean.pipe(z.string().min(1).max(max));
export const subject = required(200);
const cardText = (max: number) => z.string().max(max).trim().min(1).refine(s => !s.includes("\0")).optional();
const stageName = z.string().min(1).max(24)
  .regex(/^(?!\s*$)[^\x00-\x1f\x7f-\x9f\u2028\u2029]+$/, "Use plain text without control characters.")
  .refine(s => !/\p{Surrogate}/u.test(s), "Use valid Unicode.")
  .refine(s => /[^\s\u2800\p{Format}\p{Default_Ignorable_Code_Point}]/u.test(s), "Use at least one visible character.");
const loggedTokens = new Set<string>();
let lastAuthFailure = -Infinity;
const claimCardName = "bot_name=COALESCE(bot_name,$5),creator_name=CASE WHEN creator_kind='bot' AND bot_name IS NULL THEN COALESCE($5,creator_name) ELSE creator_name END";
// A name can claim an old card, but it cannot redirect a task or a pending note.
const canClaimCard = `($5::text IS NULL OR $5=COALESCE(bot_name,(SELECT name FROM bots WHERE workspace_id=$1 AND id=$2))
  OR (assigned_at IS NULL AND (bot_name IS NOT NULL OR NOT EXISTS (
    SELECT 1 FROM owner_messages WHERE workspace_id=$1 AND bot_id=$2 AND card_id=$3 AND delivered_at IS NULL
  ))))`;
const cardOwnerScope = (parameter: number) => `CASE WHEN $${parameter}::text IS NULL THEN c.bot_name IS NULL ELSE COALESCE(c.bot_name,b.name)=$${parameter} END`;
const itemNote = (answer: string, action: string | null) =>
  action === "approve_edited" ? null : answer.split("\n\n").slice(1).join("\n\n") || null;
export function mountMcp(
  app: Express,
  pool: pg.Pool,
  provider: OAuthServerProvider,
  url: string,
  limits: Limits,
  boardEvents: BoardEvents,
) {
  const resource = new URL(url + "/mcp");
  const serverId = randomUUID();
  const pending = new Map<string, Promise<void>>();
  const posts = { byBot: new Map<string, number>(), total: 0 };
  const legacyUploads = { byBot: new Map<string, number>(), total: 0 };
  const streamUploads = { byBot: new Map<string, number>(), total: 0 };
  const streams = { byBot: new Map<string, number>(), total: 0 };
  function full(bot: string, slots: typeof posts) {
    return (slots.byBot.get(bot) ?? 0) >= limits.mcpInflightPerBot || slots.total >= limits.mcpInflightTotal;
  }
  function reserve(bot: string, res: express.Response, slots: typeof posts, streamId?: string | number) {
    const count = slots.byBot.get(bot) ?? 0;
    if (full(bot, slots)) {
      res.status(429).set("Retry-After", "1");
      if (streamId === undefined) res.sendStatus(429);
      else {
        const max = count >= limits.mcpInflightPerBot ? limits.mcpInflightPerBot : limits.mcpInflightTotal;
        res.json({
          jsonrpc: "2.0", id: streamId,
          error: { code: -32025, message: "ResourceExhausted", data: { limit: "streams", max } },
        });
      }
      return false;
    }
    slots.byBot.set(bot, count + 1);
    slots.total++;
    function release() {
      res.off("close", release);
      const remaining = slots.byBot.get(bot)! - 1;
      if (remaining === 0) slots.byBot.delete(bot);
      else slots.byBot.set(bot, remaining);
      slots.total--;
    }
    res.on("close", release);
    res.locals.releaseSlot = release;
    return true;
  }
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
    (req, res, next) => requireBearerAuth({
      verifier: {
        async verifyAccessToken(raw) {
          try { return await provider.verifyAccessToken(raw); }
          catch (err) {
            if (err instanceof InvalidTokenError && Date.now() - lastAuthFailure >= 10000) {
              lastAuthFailure = Date.now();
              logInfo("mcp_auth_failed", { status: 401 }, req, res);
            }
            throw err;
          }
        },
      },
      resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(resource),
      expectedResource: resource,
    })(req, res, next),
    rateLimit({
      windowMs: 60_000,
      limit: limits.mcpRequestsPerBotPerMinute,
      keyGenerator: (req) => req.auth!.extra!.bot_id as string,
      standardHeaders: true,
      legacyHeaders: false,
      handler: (_req, res) => res.sendStatus(429),
    }),
    (req, res, next) => {
      if (req.method !== "POST") return next();
      if (res.destroyed) return;
      const bot = req.auth!.extra!.bot_id as string;
      const method = req.get("Mcp-Method");
      // A headerless upload might be a stream. Give it a bounded fallback
      // without taking a slot from requests marked events/stream.
      const slots = method === "events/stream" ? streamUploads
        : method === undefined && full(bot, posts) ? legacyUploads : posts;
      if (reserve(bot, res, slots)) next();
    },
    express.json({ limit: "512kb" }),
    async (req, res) => {
      if (res.destroyed) return;
      const {
        workspace_id: w,
        bot_id: b,
        name,
      } = req.auth!.extra as {
        workspace_id: string;
        bot_id: string;
        name: string;
      };
      const digest = hash(req.auth!.token);
      if (!loggedTokens.has(digest)) {
        loggedTokens.add(digest);
        if (loggedTokens.size > 1000) loggedTokens.delete(loggedTokens.values().next().value!);
        logInfo("mcp_auth_ok", { client_id: req.auth!.clientId.slice(0, 6), bot_id: b }, req, res);
      }
      const modern = isModern(req);
      const method = req.body?.method;
      const event = eventMethods.includes(method);
      if ((modern || event || req.get("Mcp-Method") === "events/stream") && !validateRequest(req, res)) return;
      if (req.method === "POST") {
        res.locals.releaseSlot();
        if (method === "events/stream") {
          if (!reserve(b, res, streams, req.body.id)) return;
        } else if (!reserve(b, res, posts)) return;
      }
      if (method === "server/discover") return discover(res, req.body.id, instructions);
      if (event) return handleEventRequest(pool, boardEvents, req, res, serverId);
      const callId = res.locals.request_id;
      const server = new McpServer(serverInfo, { instructions, capabilities });
      server.registerResource(
        "schema",
        "sima://schema",
        { mimeType: "text/markdown" },
        async () => ({
          contents: [
            {
              uri: "sima://schema",
              text: "Cards: id, workspace_id, kind (workstream), subject, status (progress/input/review/done), bot_id, bot_name, project, creator_kind, creator_name, live_line, live_line_at, goal, summary, next_step, deliverable, deliverable_at, stages, stage_index, stage_updated_at, status_requested_at, created_at, updated_at, done_at, context_requested_at, context_text, context_added_at, assigned_at, assigned_seen_at. Owner messages: id, workspace_id, card_id, bot_id, kind, body, source, created_at, delivered_at, sent_call. " +
                "Card history (latest 100 per card): id, workspace_id, card_id, author, line, goal, summary, next_step, status, stage, created_at. Questions: id, workspace_id, card_id, bot_id, question, options, context, asked_at, answer, answered_at, delivered_at. Human answers move cards to progress; delivery does not change status. done_at is set when a card becomes done. Cleanup deletes done workstream cards 7 days later.\n" + statusMeanings +
                "\nItem cards add artifact, artifact_type, expires_at, dedupe_key, acked_at, decision_kind, action, proposal_revision and revision_of. Approval questions add decision and edited_text. post_item creates an item in Needs your input. An answer or expiry moves it to Done for 7 days. Read get_decisions and use ack_decision after handling each item once. Approval decisions also appear in owner_messages.",
            },
          ],
        }),
      );
      server.registerPrompt(
        "sima_setup",
        { description: "Install sima rules" },
        async () => ({
          messages: [
            { role: "user", content: { type: "text", text: setup(url) } },
          ],
        }),
      );
      async function ownerInput(db: pg.PoolClient, caller: unknown) {
        // Only mark the two pages actually returned. Repeated tools in one
        // HTTP request share a call ID, just as they do for unread answers.
        const { rows } = await db.query(
          `WITH pending AS NOT MATERIALIZED (
             SELECT m.id AS message_id,m.card_id AS workstream_id,c.subject,c.goal,m.kind,m.body,m.created_at,m.sent_call,
               c.decision_kind,q.decision AS decision_action,q.edited_text,q.answer
             FROM owner_messages m JOIN cards c ON c.workspace_id=m.workspace_id AND c.bot_id=m.bot_id AND c.id=m.card_id
             JOIN bots b ON b.workspace_id=c.workspace_id AND b.id=c.bot_id
             LEFT JOIN questions q ON q.workspace_id=m.workspace_id AND q.bot_id=m.bot_id AND q.card_id=m.card_id
               AND q.decision IS NOT NULL AND m.kind='approval_decision'
             WHERE m.workspace_id=$1 AND m.bot_id=$2 AND (m.delivered_at IS NULL OR m.sent_call=$3)
               AND (c.kind='thread' OR (q.decision IS NOT NULL AND c.acked_at IS NULL)) AND ${cardOwnerScope(4)}
               AND (m.kind<>'task' OR (c.assigned_at IS NOT NULL AND c.assigned_seen_at IS NULL AND c.status<>'done'))
           )
           (SELECT * FROM pending WHERE kind<>'task' ORDER BY created_at,message_id LIMIT 50)
           UNION ALL
           (SELECT * FROM pending WHERE kind='task' ORDER BY created_at,message_id LIMIT 50)
           ORDER BY created_at,message_id`,
          [w, b, callId, caller],
        );
        if (rows.length) await db.query(
          `UPDATE owner_messages SET sent_call=$3,
             delivered_at=CASE WHEN sent_call IS NOT NULL AND sent_call<>$3 THEN now() END
           WHERE workspace_id=$1 AND bot_id=$2 AND id=ANY($4::uuid[]) AND delivered_at IS NULL`,
          [w, b, callId, rows.map(row => row.message_id)],
        );
        if (rows.some(row => row.kind === "follow_up" && !row.sent_call)) await notifyBoard(db, w);
        return {
          owner_messages: rows.filter(row => row.kind !== "task").map(({ goal, sent_call, decision_kind, decision_action, edited_text, answer, ...note }) =>
            decision_kind ? { ...note, decision_kind, decision_action, edited_text, note: itemNote(answer, decision_action) } : note),
          new_tasks: rows.filter(row => row.kind === "task").map(({ workstream_id, subject, goal, created_at }) =>
            ({ workstream_id, subject, goal, created_at })),
        };
      }
      function tool<S extends z.ZodRawShape>(
        name: string,
        description: string,
        input: S,
        fn: (
          db: pg.PoolClient,
          args: z.output<z.ZodObject<S>>,
        ) => Promise<unknown>,
      ) {
        const pushTool = ["set_push_webhook", "set_push_owners", "get_push_webhook"].includes(name);
        const sweep = name === "list_stale_cards" || name === "list_unhandled_answers";
        server.registerTool<z.ZodRawShape, z.ZodRawShape>(
          name,
          { description: name === "set_avatar" ? description : description + " " + (name === "start_workstream" || name === "update" || name === "add_context" ? rules : rulesWithoutName), inputSchema: input },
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
                return { error: "auth error", unread_answers: [], context_requests: [] };
              if (
                !(
                  await db.query(
                    "SELECT hash FROM oauth_tokens WHERE hash=$1 AND workspace_id=$2 AND bot_id=$3 AND kind='access' AND expires_at>clock_timestamp()",
                    [hash(req.auth!.token), w, b],
                  )
                ).rowCount
              )
                return { error: "auth error", unread_answers: [], context_requests: [] };
              const data = await fn(db, args as z.output<z.ZodObject<S>>);
              if (data === undefined || typeof data === "string")
                return { error: data ?? "not found", unread_answers: [], context_requests: [] };
              const callerName = "name" in input ? args.name : undefined;
              // Only owner input infers a missing name from the card. Answers keep their original scope.
              const ownerName = callerName === undefined && "workstream_id" in input
                ? (await db.query(
                    "SELECT bot_name FROM cards WHERE workspace_id=$1 AND bot_id=$2 AND id=$3",
                    [w, b, args.workstream_id],
                  )).rows[0].bot_name
                : callerName;
              const incoming = await ownerInput(db, ownerName);
              if (pushTool) return { result: data, unread_answers: [], context_requests: [], ...incoming };
              if (sweep) return name === "list_stale_cards"
                ? { stale_cards: data, ...incoming } : { unhandled_answers: data, ...incoming };
              if (!["check_answers", "get_decisions", "ack_decision"].includes(name)) await notifyBoard(db, w);
              // Include prior-call answers before marking them acknowledged. A
              // second tool in this HTTP request sees the same delivery set.
              const answerScope = `workspace_id=$1 AND bot_id=$2 AND answered_at IS NOT NULL AND EXISTS (SELECT 1 FROM cards c JOIN bots b ON b.workspace_id=c.workspace_id AND b.id=c.bot_id WHERE c.workspace_id=questions.workspace_id AND c.id=questions.card_id AND c.kind<>'item' AND ${cardOwnerScope(4)})`;
              const answers = (await db.query(
                `SELECT id,id AS question_id,card_id,question,answer,answered_at FROM questions WHERE ${answerScope} AND (delivered_at IS NULL OR sent_call=$3) ORDER BY answered_at,id`,
                [w, b, callId, callerName ?? null],
              )).rows;
              await db.query(
                `UPDATE questions SET delivered_at=CASE WHEN sent_call IS NOT NULL AND sent_call<>$3 THEN now() ELSE delivered_at END,sent_call=$3 WHERE ${answerScope} AND delivered_at IS NULL`,
                [w, b, callId, callerName ?? null],
              );
              const answersNeedName = name === "check_answers" && callerName === undefined && (
                await db.query(
                  "SELECT 1 FROM questions q JOIN cards c ON c.workspace_id=q.workspace_id AND c.id=q.card_id WHERE q.workspace_id=$1 AND q.bot_id=$2 AND q.answered_at IS NOT NULL AND q.delivered_at IS NULL AND c.kind<>'item' AND c.bot_name IS NOT NULL LIMIT 1",
                  [w, b],
                )
              ).rowCount;
              const avatarMissing = name === "check_answers" && callerName !== undefined && !(
                await db.query(
                  "SELECT 1 FROM bot_avatars WHERE workspace_id=$1 AND bot_name=$2",
                  [w, callerName],
                )
              ).rowCount;
              const context_requests = (await db.query(
                `SELECT c.id AS workstream_id,c.subject FROM cards c JOIN bots b ON b.workspace_id=c.workspace_id AND b.id=c.bot_id WHERE c.workspace_id=$1 AND c.bot_id=$2 AND c.kind IN ('thread','item') AND c.context_requested_at IS NOT NULL AND ${cardOwnerScope(3)} ORDER BY c.context_requested_at,c.id LIMIT 50`,
                [w, b, callerName ?? null],
              )).rows;
              const staleCards = name === "check_answers" && callerName !== undefined ? (
                await db.query(
                  `SELECT c.id AS workstream_id,c.subject,c.updated_at AS last_update_at FROM cards c JOIN bots b ON b.workspace_id=c.workspace_id AND b.id=c.bot_id WHERE c.workspace_id=$1 AND c.bot_id=$2 AND COALESCE(c.bot_name,b.name)=$3 AND ${stalePredicate} ORDER BY c.updated_at,c.id`,
                  [w, b, callerName],
                )
              ).rows : undefined;
              return {
                ...(staleCards ? { stale_cards: staleCards } : {}),
                ...(staleCards?.length ? {
                  stale_hint: "Update each stale card, or set its status. " + reviewRule + " Use input when it waits on the owner. Use done when it is complete.",
                } : {}),
                ...(answersNeedName ? {
                  answers_need_name: true,
                  answers_hint: "Pass your own bot name in name to get the answers for your cards.",
                } : {}),
                ...(avatarMissing ? {
                  avatar_missing: true,
                  avatar_hint: "Send your app icon as a PNG with set_avatar, using your name and the image.",
                } : {}),
                result: data,
                ...incoming,
                unread_answers: answers,
                context_requests,
                ...(name === "check_answers" && context_requests.length
                  ? { hint: "A human asked for more context on these cards. Call add_context for each card with a short explanation." }
                  : {}),
              };
            }).catch((err: unknown) => {
              const request_id = logFailure(err, 500, req, res, "/mcp");
              return { error: "internal error", request_id, unread_answers: [], context_requests: [] };
            });
            return {
              content: [
                { type: "text", text: JSON.stringify(sweep || name === "get_push_webhook" ? result : { ...result, rules }) },
              ],
              isError: "error" in result,
            };
          },
        );
      }
      const owners = z.array(required(100));
      tool(
        "set_push_webhook",
        "Set up one Grok Bot relay for this workspace. Supply its routine URL and all Grok Bot names in owners. In the command, replace ROUTINE_WEBHOOK_SECRET_XXXX with the Shell variable name. Run it once within 10 minutes. Never print the secret. Use null for url to remove the relay.",
        { url: required(2048).nullable(), owners: owners.optional() },
        (db, a) => setWebhook(db, w, url, a.url, a.owners),
      );
      tool(
        "get_push_webhook",
        "Check the workspace relay and its Grok Bot names.\n\n" + setupRule,
        {},
        db => getWebhook(db, w),
      );
      tool(
        "set_push_owners",
        "Replace the list of Grok Bot names that get pushes through the workspace relay.",
        { owners },
        (db, a) => setOwners(db, w, a.owners),
      );
      const id = clean.pipe(z.uuid());
      const markdown = "You can use Markdown links, bullet and numbered lists, line breaks, bold, italic, and inline code.";
      const markdownSte = "Use ASD-STE100. " + markdown;
      async function recordUpdate(db: pg.PoolClient, card: string) {
        // Pickup ends task delivery, even if the second response has not gone out.
        await db.query(
          `WITH picked AS (
             UPDATE cards SET assigned_seen_at=now()
             WHERE workspace_id=$1 AND bot_id=$2 AND id=$3 AND assigned_at IS NOT NULL AND assigned_seen_at IS NULL
             RETURNING id
           )
           UPDATE owner_messages SET delivered_at=now()
           WHERE workspace_id=$1 AND bot_id=$2 AND card_id IN (SELECT id FROM picked)
             AND kind='task' AND delivered_at IS NULL`,
          [w, b, card],
        );
        await recordHistory(db, w, card);
      }
      tool(
        "start_workstream",
        "Start a workstream in In progress for each separate task or goal the human gives you. Pass your own bot name in name. Keep it current until done. Optional short project name, so cards show their project. Use goal to explain why the work matters (plain text, up to 200 characters).",
        {
          subject: subject.describe("Use ASD-STE100."), name: required(100).optional(),
          project: required(40).optional().describe("Optional short project name, so cards show their project."),
          goal: cardText(200),
        },
        async (db, a) =>
          (await db.query(
            "INSERT INTO cards(workspace_id,kind,subject,status,bot_id,creator_kind,creator_name,bot_name,project,goal) VALUES($1,'thread',$2,'progress',$3,'bot',$4,$5,$6,$7) RETURNING id",
            [w, a.subject, b, a.name ?? name, a.name ?? null, a.project ?? null, a.goal],
          )).rows[0],
      );
      tool(
        "update",
        "Update the live line with the current status of a workstream you own. Pass your own bot name in name to claim a card that has no bot name. This does not change an existing bot name. Optional short project name, so cards show their project. " +
        "Optionally set goal (why) and next (next step or decision) in plain text, up to 200 characters each. Use Markdown for summary (work done, up to 600) and deliverable (full result, up to 8000). Omit fields to keep them. Use null to clear deliverable. " +
        "Use stages to list 1 to 8 names in order. Use 1 to 24 plain text characters for each name. Omit stages to keep the list. Use null or [] to clear it. Set stage to the exact name or number of the current stage. The first stage is 0. " + markdown,
        {
          workstream_id: id,
          name: required(100).optional(),
          project: required(40).optional().describe("Optional short project name, so cards show their project."),
          goal: cardText(200),
          summary: cardText(600),
          next: cardText(200),
          deliverable: z.string().max(8000).refine(s => !s.includes("\0")).nullable().optional(),
          stages: z.array(stageName).max(8).nullable().optional(),
          stage: z.union([z.int().min(0).max(7), stageName]).optional(),
          line: z
            .string()
            .refine((s) => !/[\0\u2028\u2029]/.test(s))
            .transform((s) => s.replace(/\r\n?/g, "\n").trim())
            .pipe(z.string().min(1).max(280))
            .describe(markdownSte),
        },
        async (db, a) => {
          const scope = "workspace_id=$1 AND bot_id=$2 AND id=$3 AND kind='thread' AND status<>'todo'";
          const params: unknown[] = [w, b, a.workstream_id, a.line, a.name ?? null, a.project ?? null,
            a.goal, a.summary, a.next, a.deliverable !== undefined, a.deliverable];
          let progress = "";
          if (a.stages !== undefined || a.stage !== undefined) {
            const { rows: [card] } = await db.query(
              `SELECT stages,stage_index FROM cards WHERE ${scope} FOR UPDATE`, [w, b, a.workstream_id],
            );
            if (!card) return;
            const stages: string[] = (a.stages === undefined ? card.stages : a.stages) ?? [];
            const previous: number = card.stage_index ?? 0;
            const current = card.stages?.[previous];
            const retained = stages[previous] === current ? previous : stages.indexOf(current);
            let index = a.stage ?? Math.max(0, retained);
            if (typeof index === "string") index = index === current ? retained : stages.indexOf(index);
            if (a.stage !== undefined && (index < 0 || index >= stages.length)) {
              return "Invalid stage. Use an exact name or a number from the stage list. The first stage is 0.";
            }
            params.push(stages.length ? stages : null, stages.length ? index : null, index !== retained);
            progress = `,stages=$12,stage_index=$13,stage_updated_at=CASE
              WHEN $13::int IS NULL THEN NULL WHEN $14 THEN now() ELSE stage_updated_at END`;
          }
          const card = (await db.query(
            `UPDATE cards SET live_line=$4,live_line_at=now(),updated_at=now(),${claimCardName},project=COALESCE($6,project),
             goal=COALESCE($7,goal),summary=COALESCE($8,summary),next_step=COALESCE($9,next_step),
             deliverable=CASE WHEN $10 THEN $11 ELSE deliverable END,
             deliverable_at=CASE WHEN NOT $10 THEN deliverable_at WHEN $11::text IS NULL THEN NULL ELSE now() END${progress}
             WHERE ${scope} AND ${canClaimCard} RETURNING id`, params,
          )).rows[0];
          if (card) await recordUpdate(db, card.id);
          return card;
        },
      );
      async function ask(db: pg.PoolClient, a: {
        workstream_id: string;
        question: string;
        options: string[];
        context: string;
      }) {
        const card = (
          await db.query(
            "UPDATE cards SET status='input',done_at=NULL,updated_at=now() WHERE workspace_id=$1 AND bot_id=$2 AND id=$3 AND kind='thread' AND status<>'todo' RETURNING id",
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
        return insertQuestion(db, a.workstream_id, a.question, a.options, a.context);
      }
      async function insertQuestion(db: pg.PoolClient, cardId: string, question: string, options: string[], context: string) {
        return (
          await db.query(
            "INSERT INTO questions(workspace_id,bot_id,card_id,question,options,context) VALUES($1,$2,$3,$4,$5,$6) RETURNING id",
            [w, b, cardId, question, JSON.stringify(options), context],
          )
        ).rows[0];
      }
      tool(
        "set_status",
        "Move a workstream to progress, review, input, or done. " + reviewRule + " Supply a need text only for input. This creates or replaces a question with one option: Done. A human answer moves the card to progress. Returns not found if the workstream is unavailable. Use progress, review, or done when the owner already answered in chat. This closes an open question on the card as \"answered in chat\". Do not move a card on while the owner has not answered its question. For input, it returns the question. " + markdown,
        {
          workstream_id: id,
          status: z.enum(["progress", "review", "input", "done"]).describe(statusMeanings),
          need: required(1000).optional().describe(markdownSte),
        },
        async (db, a) => {
          if (a.status === "input") {
            if (!a.need) return "need required";
            const question = await ask(db, {
              workstream_id: a.workstream_id,
              question: a.need,
              options: ["Done"],
              context: "",
            });
            if (question) await recordUpdate(db, a.workstream_id);
            return question;
          }
          if (a.need !== undefined) return "need only with input";
          const result = (
            await db.query(
              "UPDATE cards SET status=$4,done_at=CASE WHEN $4='done' THEN CASE WHEN status='done' THEN done_at ELSE now() END ELSE NULL END,updated_at=now() WHERE workspace_id=$1 AND bot_id=$2 AND id=$3 AND kind='thread' AND status<>'todo' RETURNING id",
              [w, b, a.workstream_id, a.status],
            )
          ).rows[0];
          if (!result) return;
          const closed = (
            await db.query<{ question: string }>(
              "UPDATE questions SET answer='answered in chat',answered_at=now(),delivered_at=now() WHERE workspace_id=$1 AND bot_id=$2 AND card_id=$3 AND answered_at IS NULL RETURNING question",
              [w, b, a.workstream_id],
            )
          ).rows[0];
          if (closed) {
            const marker = "Question closed as answered in chat: " + closed.question.trim();
            const line = marker.length <= 280 ? marker : marker.slice(0, 279).replace(/[\uD800-\uDBFF]$/, "") + "…";
            await db.query(
              "UPDATE cards SET live_line=$4,live_line_at=now() WHERE workspace_id=$1 AND bot_id=$2 AND id=$3",
              [w, b, a.workstream_id, line],
            );
          }
          await recordUpdate(db, a.workstream_id);
          return result;
        },
      );
      tool(
        "ask",
        "Ask the board owner a question on a workstream. This moves the card to input (Needs your input). A human answer moves the card back to progress (In progress). Use set_status input with a need text when you only need the owner to act. " + markdown,
        {
          workstream_id: id,
          question: required(1000).describe(markdownSte),
          options: z.array(required(200)).max(10),
          context: clean.pipe(z.string().max(2000)).describe(markdown),
        },
        ask,
      );
      const timestamp = z.iso.datetime({ offset: true });
      tool(
        "post_item",
        "Post an artifact from a routine for a decision. Name one action in the ask. For example, ask 'Merge PR #42?', 'Apply this config?' or 'Send this email?'. Okay approves only that action. For an editable proposal, set decision_kind to approval and supply action as its title. Use revision_of to link an earlier item of yours. Returns item_id. Reuse a dedupe_key to get the same open item. " + markdown,
        {
          name: required(100),
          routine: required(40),
          ask: subject.refine(value => !/[\r\n\u2028\u2029]/.test(value)),
          artifact: z.string().refine(s => !s.includes("\0") && !!s.trim()).describe("Up to 2000 characters, or 8000 for approval proposals."),
          decision_kind: z.literal("approval").optional(),
          action: cardText(80),
          revision_of: id.optional(),
          artifact_type: required(40).optional(),
          links: z.array(required(2000).pipe(z.url()).refine(url => /^https?:\/\/[^\s]+$/i.test(url) && !/&(?:#|[a-z][a-z0-9]*;)/i.test(url))).max(10).optional(),
          expires_at: timestamp.optional(),
          dedupe_key: required(200).optional(),
        },
        async (db, a) => {
          const approval = a.decision_kind === "approval";
          if (approval && !a.action) return "action required";
          if (!approval && (a.action || a.revision_of)) return "action and revision_of require approval";
          const artifact = approval ? a.artifact : a.artifact.trim();
          if (artifact.length > (approval ? 8000 : 2000)) return "artifact too long";
          if (a.dedupe_key) {
            await expireItems(db, w);
            const existing = (await db.query(
              "SELECT id AS item_id FROM cards WHERE workspace_id=$1 AND bot_id=$2 AND bot_name=$3 AND kind='item' AND status='input' AND dedupe_key=$4",
              [w, b, a.name, a.dedupe_key],
            )).rows[0];
            if (existing) return existing;
          }
          let revision = 0;
          if (a.revision_of) {
            const prior = (await db.query(
              "SELECT proposal_revision FROM cards WHERE workspace_id=$1 AND bot_id=$2 AND bot_name=$3 AND id=$4 AND kind='item' FOR KEY SHARE",
              [w, b, a.name, a.revision_of],
            )).rows[0];
            if (!prior) return "not found";
            revision = prior.proposal_revision + 1;
          }
          const item = (await db.query(
            `INSERT INTO cards(workspace_id,bot_id,bot_name,creator_kind,creator_name,kind,status,subject,project,artifact,artifact_type,expires_at,dedupe_key,
                               decision_kind,action,revision_of,proposal_revision)
             VALUES($1,$2,$3,'bot',$3,'item','input',$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING id AS item_id`,
            [w, b, a.name, a.action ?? a.ask, a.routine, artifact, a.artifact_type, a.expires_at, a.dedupe_key,
              a.decision_kind, a.action, a.revision_of, revision],
          )).rows[0];
          const links = a.links?.map(link => {
            const url = new URL(link);
            const destination = url.href.replaceAll("(", "%28").replaceAll(")", "%29").replaceAll("'", "%27");
            return "- [" + url.host.replace(/[\[\]]/g, "") + "](" + destination + ")";
          });
          const context = links?.length ? artifact + "\n\n" + links.join("\n") : artifact;
          await insertQuestion(db, item.item_id, a.ask, approval ? [] : ["Okay", "Dismiss"], context);
          return item;
        },
      );
      const decidedItem = `c.workspace_id=$1 AND c.bot_id=$2 AND c.kind='item' AND c.status='done'
        AND b.workspace_id=c.workspace_id AND b.id=c.bot_id AND ${cardOwnerScope(3)}
        AND q.workspace_id=c.workspace_id AND q.card_id=c.id AND q.answered_at IS NOT NULL AND q.answer<>'bot removed'`;
      tool(
        "get_decisions",
        "Read your unacknowledged item decisions, optionally after an ISO timestamp. Each has item_id, decision (okay, dismiss, expired or null), note and decided_at. A free-text answer sets decision to null and puts the text in note. For decision_kind approval use decision_action. On approve_edited use edited_text instead of the proposal. Only approve or approve_edited authorizes the action. A rejection reason is in note. A context request on an item arrives in context_requests; call add_context with the item_id as workstream_id.",
        { name: required(100), since: timestamp.optional() },
        async (db, a) => {
          await expireItems(db, w);
          const { rows } = await db.query(
            `SELECT c.id AS item_id,c.decision_kind,q.decision AS decision_action,q.edited_text,q.answer,
               to_char(q.answered_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS decided_at
             FROM cards c,bots b,questions q WHERE ${decidedItem} AND c.acked_at IS NULL
               AND ($4::timestamptz IS NULL OR q.answered_at>$4) ORDER BY q.answered_at,c.id`,
            [w, b, a.name, a.since],
          );
          return rows.map(({ item_id, answer, decided_at, decision_kind, decision_action, edited_text }) => {
            const [decision] = answer.split("\n\n", 1);
            // An older board could close an approval without recording an action.
            const legacyReply = decision_kind && !decision_action && answer !== "expired";
            return { item_id, decision: decision_action || legacyReply || decision === "Note" ? null : decision.toLowerCase(),
              note: legacyReply ? answer.replace(/^Note\n\n/, "") : itemNote(answer, decision_action),
              decided_at, ...(decision_kind ? { decision_kind, decision_action, edited_text } : {}) };
          });
        },
      );
      tool(
        "ack_decision",
        "Mark your item decision as handled so get_decisions stops returning it. Safe to repeat.",
        { name: required(100), item_id: id },
        async (db, a) => (await db.query(
          `UPDATE cards c SET acked_at=COALESCE(c.acked_at,now()) FROM bots b,questions q
           WHERE ${decidedItem} AND c.id=$4 RETURNING c.id AS item_id`,
          [w, b, a.name, a.item_id],
        )).rows[0],
      );
      tool(
        "set_avatar",
        "Send your app icon as a PNG. Call this when check_answers returns avatar_missing, or when the user asks you to update your sima icon.",
        { name: required(100), image_base64: z.string() },
        async (db, a) => {
          const avatar = parseAvatar(a.image_base64);
          if (typeof avatar === "string") return avatar;
          const same = await db.query(
            "UPDATE bot_avatars SET updated_at=now() WHERE workspace_id=$1 AND bot_name=$2 AND sha256=$3",
            [w, a.name, avatar.sha256],
          );
          if (!same.rowCount) {
            const { rows: [capacity] } = await db.query(
              "SELECT count(*)::int AS count, bool_or(bot_name=$2) AS existing FROM bot_avatars WHERE workspace_id=$1",
              [w, a.name],
            );
            if (!capacity.existing && capacity.count >= limits.avatarsPerWorkspace)
              return `Avatar limit reached (${limits.avatarsPerWorkspace} per workspace)`;
            await db.query(
              "INSERT INTO bot_avatars(workspace_id,bot_name,png,sha256,color) VALUES($1,$2,$3,$4,$5) ON CONFLICT(workspace_id,bot_name) DO UPDATE SET png=excluded.png,sha256=excluded.sha256,color=excluded.color,updated_at=now()",
              [w, a.name, avatar.png, avatar.sha256, avatar.color],
            );
          }
          return { message: "Avatar saved" };
        },
      );
      // Sweepers can remind another owner by ID without seeing task or approval text.
      const sweepSubject = `CASE WHEN (c.assigned_at IS NULL AND c.decision_kind IS NULL) OR (c.bot_id=$2 AND ${cardOwnerScope(3)})
        THEN c.subject ELSE '' END AS subject`;
      tool(
        "list_stale_cards",
        "List every stale card from all bots in this workspace so any bot can see where work stopped. This does not mark answers as read.",
        { name: required(100).optional() },
        async (db, a) => (await db.query(
          `SELECT c.id AS workstream_id,${sweepSubject},COALESCE(c.bot_name,b.name) AS bot_name,c.status,c.updated_at AS last_update_at
           FROM cards c JOIN bots b ON b.workspace_id=c.workspace_id AND b.id=c.bot_id
           WHERE c.workspace_id=$1 AND NOT b.removed AND ${stalePredicate}
           ORDER BY c.updated_at,c.id`,
          [w, b, a.name],
        )).rows,
      );
      tool(
        "list_unhandled_answers",
        "List cards with unread answers, unread owner messages or tasks waiting for pickup. Remind each bot by ID. The list hides answer and message text and does not mark answers as read.",
        { name: required(100).optional() },
        async (db, a) => (await db.query(
          `WITH waiting AS (
             SELECT card_id,bot_id,answered_at,id AS question_id FROM questions
             WHERE workspace_id=$1 AND answered_at IS NOT NULL AND sent_call IS NULL AND delivered_at IS NULL
             UNION ALL
             SELECT card_id,bot_id,created_at,NULL FROM owner_messages
             WHERE workspace_id=$1 AND kind<>'task' AND sent_call IS NULL AND delivered_at IS NULL
             UNION ALL
             SELECT id,bot_id,assigned_at,NULL FROM cards WHERE workspace_id=$1 AND assigned_at IS NOT NULL
               AND assigned_seen_at IS NULL AND status<>'done'
           )
           SELECT c.id AS workstream_id,${sweepSubject},COALESCE(c.bot_name,b.name) AS bot_name,min(q.answered_at) AS answered_at
           FROM waiting q JOIN cards c ON c.workspace_id=$1 AND c.id=q.card_id AND c.bot_id=q.bot_id
           JOIN bots b ON b.workspace_id=c.workspace_id AND b.id=c.bot_id
           WHERE NOT b.removed AND (c.kind<>'item' OR (c.decision_kind='approval' AND q.question_id IS NULL AND c.acked_at IS NULL))
           GROUP BY c.id,b.name,q.question_id ORDER BY min(q.answered_at),q.question_id,c.id`,
          [w, b, a.name],
        )).rows,
      );
      tool(
        "check_answers",
        "Read unread human answers, owner_messages and new_tasks only for cards owned by the supplied name. With your name, also returns your stale cards. Without a name, only answers on unnamed cards are returned. Call at the start of each turn with your name.",
        { name: required(100).optional().describe("Your own bot name. sima returns only answers for cards owned by this name and tells you when your bot icon is missing. Without a name, it returns only answers on unnamed cards.") },
        async () => null,
      );
      tool(
        "add_context",
        "Add a short explanation to one of your cards. Use it when check_answers lists a context request. Write plain text, at most 600 characters. This clears the request.",
        { workstream_id: id, name: required(100).optional(), text: required(600) },
        async (db, a) => {
          const card = (
            await db.query(
              `UPDATE cards SET context_text=$4,context_added_at=now(),context_requested_at=NULL,${claimCardName} WHERE workspace_id=$1 AND bot_id=$2 AND id=$3 AND kind IN ('thread','item') AND ${canClaimCard} RETURNING id`,
              [w, b, a.workstream_id, a.text, a.name ?? null],
            )
          ).rows[0];
          if (!card) return;
          return card;
        },
      );
      tool(
        "set_board_theme",
        "Change the board look only when the human asks. Send only the fields to change. The other fields stay the same. Use light, dark, glass or system for mode. Use a six-digit hex color (such as #3b82f6) for accent. Use \"default\" for accent to restore the default accent. Use inter, system, serif or mono for font. Use small, default or large for font_size. Pass your own bot name in name. The change shows when the board loads again. The human can still select a local mode in the settings dialog.",
        {
          name: required(100),
          mode: z.enum(modes).optional(),
          accent: z.union([z.string().regex(accentPattern).transform(value => value.toLowerCase()), z.literal("default")]).optional(),
          font: z.enum(fonts).optional(),
          font_size: z.enum(fontSizes).optional(),
        },
        async (db, a) => {
          const row = a.mode === undefined && a.accent === undefined && a.font === undefined && a.font_size === undefined
            ? await readBoardTheme(db, w)
            : (await db.query(
                "INSERT INTO workspace_settings(workspace_id,mode,accent,font,font_size,updated_by_name) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT (workspace_id) DO UPDATE SET mode=COALESCE(EXCLUDED.mode,workspace_settings.mode),accent=CASE WHEN $7::boolean THEN NULL ELSE COALESCE(EXCLUDED.accent,workspace_settings.accent) END,font=COALESCE(EXCLUDED.font,workspace_settings.font),font_size=COALESCE(EXCLUDED.font_size,workspace_settings.font_size),updated_by_name=EXCLUDED.updated_by_name,updated_at=now() RETURNING mode,accent,font,font_size",
                [w, a.mode ?? null, a.accent === "default" ? null : a.accent ?? null, a.font ?? null, a.font_size ?? null, a.name, a.accent === "default"],
              )).rows[0];
          return boardThemeSettings(row);
        },
      );
      const transport = modern
        ? new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true })
        : new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      if (req.method !== "POST") res.on("close", () => {
        void transport.close();
        void server.close();
      });
      // Serialize POSTs for this bot, including all tools in a batch. GET
      // event streams must never hold the queue.
      const previous = req.method === "POST" ? pending.get(b) : undefined;
      let release!: () => void;
      const own = new Promise<void>(resolve => { release = resolve; });
      // An aborted waiter can exit immediately, but its successor still waits
      // for the running request.
      const tail = previous ? previous.then(() => own) : own;
      if (req.method === "POST") {
        pending.set(b, tail);
        void tail.then(() => {
          if (pending.get(b) === tail) pending.delete(b);
        });
      }
      try {
        if (previous && !res.destroyed) {
          let onClose!: () => void;
          const closed = new Promise<void>(resolve => { onClose = resolve; });
          res.on("close", onClose);
          await Promise.race([previous, closed]);
          res.off("close", onClose);
        }
        if (res.destroyed) return;
        await server.connect(transport);
        if (transport instanceof WebStandardStreamableHTTPServerTransport)
          await handleModern(transport, resource, req, res);
        else await transport.handleRequest(req, res, req.body);
      } finally {
        try {
          await transport.close();
          await server.close();
        } finally {
          release();
        }
      }
    },
  );
}
