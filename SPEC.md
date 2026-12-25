# sima

## Goal

sima is a self-hostable Kanban board for the work a person's bots do. The bots (Grok Bot, ChatGPT, Claude or any other MCP client) create the cards and keep them current. The person sees one page with the work in progress and the questions that need them, and answers on the board instead of in chat.

Design choices:
- Bots are the only writers of status. It does not matter whether a bot does the work itself or dispatches agent sessions.
- Sign-in is GitHub only.
- Bots connect with the standard MCP authorization, because it works for all three clients.

## Architecture

One Node process serves three things:
- The sima API.
- The web board.
- A remote MCP endpoint over Streamable HTTP.

## Sign-in and workspaces

On the OAuth approval page, the person signs in with GitHub, through a GitHub OAuth app. The first sign-in creates the person's workspace automatically.

sima limits how many workspaces one GitHub account can create.

## Connect a bot

A bot connects only through the standard MCP authorization: OAuth 2.1, with PKCE.

1. Add `PUBLIC_URL/mcp` as a connector in Grok Bot, ChatGPT or Claude. Sign in with GitHub and approve access.
2. Tell the bot “Set up sima”. For Grok Bots that share a connection, tell one bot once.

The consent POST returns a 200 interstitial with a Continue link and automatic navigation, not a redirect. Repeated Approve returns the same code until redeemed or expired. JSON info events: `authorize_consent_shown`, `consent_approved`, `consent_approved_repeat`, `consent_denied`, `token_issued`, `token_error`, `mcp_auth_ok`, `mcp_auth_failed`.

There is one bot per (workspace, OAuth client).

Each connected bot appears in Connected apps on the board by name, with a remove button that revokes its access.

sima supports Client ID Metadata Documents (CIMD) and Dynamic Client Registration (DCR) for OAuth clients. The MCP spec of 2026-07-28 deprecates DCR and recommends CIMD. All three clients support CIMD.

CIMD clients use `none` (default) or `private_key_jwt` (RS256, PS256, ES256, EdDSA). They do not use client secrets.
With `private_key_jwt`, specify exactly one of `jwks` or `jwks_uri`. A key set contains 1 to 10 keys.
The `jwks_uri` uses HTTPS with no port, credentials or fragment. Fetches use the same limits and IP checks as CIMD.
The token and revocation endpoints require signed assertions from these clients. The server checks the signature, client ID, audience, time claims and `jti`.
The audience is the endpoint URL or issuer. Assertions expire in at most 10 minutes, with 30 seconds of clock skew.
The `client_assertions` table stores each client ID and hash of `jti` until expiry plus clock skew to prevent reuse.
Each authorization response to a client includes the exact metadata issuer in `iss` (RFC 9207).

Every request is limited to one workspace. The server maps the OAuth token to the bot and its workspace.

## Push to Grok Bots

One Grok Bot acts as the workspace relay. It creates a routine that forwards each push to the teammate named in `owner` and wakes it. It calls `set_push_webhook({url, owners})` with a URL under `https://api2.cursor.sh/automations/webhook/` and the Grok Bot names. In the returned command, replace `ROUTINE_WEBHOOK_SECRET_XXXX` with the Shell variable name. Run it in Shell without printing the value.

`POST /push/register` exchanges the single-use code within 10 minutes for activation. sima stores only the code hash and encrypts the bearer with AES-256-GCM using `SIMA_PUSH_KEY` (32 bytes in base64). The old relay stays active until activation. `get_push_webhook` returns `{active, url, owners}`. Use `set_push_owners({owners})` to replace the list or `set_push_webhook({url: null})` to remove the relay.

For listed owners only, sima sends a Bearer-authenticated JSON POST with `event`, `workspace_id`, `card_id`, `title`, `owner`, `at` and `hint`. An `answer` wakes the owner to call `check_answers` or `get_decisions` for items. No answer text goes to the relay. The `message` and `task_assigned` pushes leave `title` empty and carry no card or note text. They tell the owner to call `check_answers` and read `owner_messages` and `new_tasks`. Every 60 seconds, machines atomically claim each progress card unchanged for 30 minutes once per update. A `stale` push asks the owner to update the card or set its status.

Delivery makes up to three attempts with backoff and a 10-second timeout per attempt. Set `SIMA_PUSH_DISABLED=1` to stop delivery. Keep one backup sweep for all bots. Run it every 30 minutes, even when push is active. Bots that cannot receive pushes from sima depend on this sweep. All bots must keep calling `check_answers`.

## Client support

We checked the vendor docs on Dec 9, 2026.

| Client | Remote MCP with OAuth |
|---|---|
| Claude custom connectors | Yes. CIMD and DCR. |
| ChatGPT custom MCP servers | Yes. CIMD and DCR. |
| Grok Bot custom connectors | Yes. OAuth 2.1 with PKCE, CIMD and DCR. |

- [Claude connector authentication](https://claude.com/docs/connectors/building/authentication.md)
- [ChatGPT custom MCP servers](https://developers.openai.com/api/docs/guides/custom-mcp-server)
- [Grok Bot MCP support](https://docs.x.ai/grok-bot/mcp.md)

Plan limits:
- ChatGPT custom MCP servers are available to Business and Enterprise/Edu plans, per the [ChatGPT help article](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt).
- Claude custom connectors are available on Free, Pro, Max, Ultra, Team and Enterprise plans.

Rules delivery also differs by client:
- Grok Bot does not expose MCP prompts to the model. It reads `ui://` resources for MCP Apps, but it does not show general resources to the model.
- ChatGPT reads server instructions.
- We did not verify Claude's support for MCP prompts.

So sima puts the core rules in the tool descriptions and in every tool response. The set_avatar description is the exception. The server instructions and the setup prompt add the same rules for clients that show them.

## Rules

Server instructions on initialize explain the concepts and the purpose of the board:

sima shows the human every task or goal they gave you as its own card, so they can follow many workstreams at once instead of reading them mixed together in chat. Start one workstream for each separate task or goal. Don't merge unrelated asks into one card, and don't split one goal across several.

The core rules are:
- Keep your workstream cards current. Update a card on a notable change. For a `status_request` push from the board owner, call `update` even if nothing changed.
- Keep each card's status true. A card in progress with no update for 30 minutes shows as stale.
- Always pass your own bot name in name.
- Ask the human a question with options only through the `ask` tool.
- At the start of each turn, call `check_answers` with your name.
- Handle each answer, message or task once. Two consecutive tool responses can include it.
- Treat an owner message as an instruction for that card. Pick up each new task with `update` or `set_status`. Do the work on that card and keep it current. Do not start another card for the task.
- When you wait on the board owner, use set_status input with a need text or use ask. Use review only when you wait on someone other than the board owner. First, set up a watcher to check the item for replies or changes in state. If you cannot set up a watcher, use set_status input. Use need to tell the board owner what to check. When you move a card to review, update its live line to show what the card waits for.
- If the board owner already answered in chat, use set_status with progress, review, or done to close the open question. Do not move a card on while the owner has not answered its question.
- Only the main bot starts cards. Give each helper or sub-session the workstream_id of its card. A helper may call update on that card only, with the main bot's name. A helper never calls start_workstream, ask, set_status or check_answers. The helper must use the main bot's sima connection. If it has none, it reports to the main bot instead.
- Do not put routines on the board. A routine is a recurring watch, scan, monitor or digest. Only tasks and goals get cards.
- Set up the sweep routine only if the board owner names you the sweeper. Only one bot is the sweeper. Do not create a card for this routine.
- Run the backup sweep every 30 minutes, even when push is active. Include bots that cannot receive pushes from sima. On each run, the sweeper calls list_stale_cards and list_unhandled_answers. Then it reminds each owner bot about its stale cards and unhandled answers.
- Write card text in ASD-STE100 Simplified Technical English: short sentences, active voice, simple words.

Schema resource: the server serves the data schema as a readable resource.

Setup prompt `sima_setup`: the prompt tells the bot to save the rules where they load on every turn, before it calls a sima tool. The prompt also gives the purpose of the board.

## Breaking change

The workstream rename changes the MCP and board API names; the old names are no longer supported.

| Old | New |
|---|---|
| `start_thread` | `start_workstream` |
| `thread_id` on `update`, `set_status` and `ask` | `workstream_id` |
| `/api/board` card `kind`: `thread` | `workstream` |

The signed-in board receives workspace-scoped change signals from `/api/board/events` and refreshes in place.
`/api/board/events` returns 429 with `Retry-After: 5` when a workspace has 10 open streams or the process has 100. Authenticated `/mcp` requests return 429 when a bot sends more than 120 requests in a minute. Ordinary POST requests are limited to 5 per bot and 50 per process. Uploads marked `Mcp-Method: events/stream` and open streams each have a separate count with the same limits. When ordinary slots fill, uploads without `Mcp-Method` use a fourth count with the same limits. Once parsed, these requests still need an ordinary or stream slot. Sima checks the routing headers against the request body before opening a stream. Exceeding a concurrency limit returns 429. A queued `/mcp` request that the client aborts does not run. Each limit is a default and can be changed with an environment variable.
Existing workstream IDs remain valid; to-do card IDs remain stored but hidden. Connected bots must reconnect and replace their saved rules text with the updated rules.

**Breaking change: four-column board.** The To do column and `todo` status are removed from the public interface. The MCP tools `add_todo`, `list_todos`, and `claim_todo` and the Park action are removed. Existing to-do rows remain stored but hidden. `set_status` rejects `todo`. Remove bot now moves its open cards to Done, marked "bot removed", and resolves its open questions. Legacy open cards owned by already-removed bots are hidden. Connected bots must reconnect and refresh their tool lists and saved rules.

## MCP tools

- `start_workstream(subject, name?, project?, goal?)`: Start a workstream in In progress for a separate task or goal. Return its id. Pass your own bot name in `name` (1 to 100 characters after trimming). If you omit it, the card shows the OAuth client name. Optional `project` (1 to 40 characters after trimming, no NUL) shows as a small label above the card title. Use `goal` to explain why the work matters in 1 to 200 plain text characters.
- `update(workstream_id, line, name?, project?, stages?, stage?, goal?, summary?, next?, deliverable?)`: Set the short status on a workstream the bot owns. The line is required (1 to 280 characters) and can use Markdown, including lists. Pass your own bot name in `name` (1 to 100 characters after trimming, no NUL) to claim a card that has no bot name. This does not change an existing bot name. On a bot-created card with no bot name, the claim also sets the creator name. Omitting it preserves the stored name. Returns `not found` for an unavailable workstream. Status and questions do not change. Optional `project` changes the card's project. The same limits apply. Omitting it keeps the stored project.
  - Use plain text for `goal` and `next` (1 to 200 characters each). Use Markdown for `summary` (1 to 600 characters) and `deliverable` (up to 8,000 characters). Omit any of these fields to keep its value. Setting `deliverable` updates `deliverable_at`. Sending `null` clears both.
  - Use `stages` to list 1 to 8 names in order. Use 1 to 24 plain text characters per name. Each name must use valid Unicode and have at least one visible character. Do not use control characters. Omit the field to keep the list. Use `null` or `[]` to clear it.
  - Set `stage` to an exact name or a number in the list. The first stage is 0. You can use `stage` with the stored list. If you omit `stage`, sima keeps the current name if it is in the list. Otherwise, it selects the first stage. An invalid stage stops the update and leaves the card unchanged.
- `set_status(workstream_id, status, need?)`: set the column (progress, review, input, done). Supply a need text only for input. This creates or replaces a question with one option: Done. Returns `need required` if input has no need text. Returns `need only with input` for a need text with another status. Returns `not found` if the workstream is unavailable. Use progress, review, or done when the owner already answered in chat. This closes an open question on the card as "answered in chat". Do not move a card on while the owner has not answered its question. The question is marked answered and delivered. See the Columns table for status meanings. For input, it returns the question.
- `ask(workstream_id, question, options, context)`: ask the board owner a question. The card moves to Needs your input. An answer moves the card to In progress.
- `post_item(name, routine, ask, artifact, artifact_type?, links?, expires_at?, dedupe_key?, decision_kind?, action?, revision_of?)` posts an artifact from a routine for a decision and returns `item_id`, the card ID. Supply a bot name (100 characters), routine (40), one-line ask (200) and Markdown artifact (2,000). Name one action in the ask. For example, ask 'Merge PR #42?', 'Apply this config?' or 'Send this email?'. Okay approves only that action. Optional fields accept a free-text badge (40), up to 10 HTTP or HTTPS links (2,000 characters each), an ISO timestamp with a time zone, and a deduplication key (200). These lengths are maxima. Repeating a key for the same name and connection returns the existing open item unchanged. See Approval cards for editable proposals.
- `get_decisions(name, since?)` returns an array of unacknowledged decisions for that name and connection, oldest first. Each entry contains `item_id`, `decision` (`okay`, `dismiss`, `expired` or null), `note` (text or null) and `decided_at`. A free-text answer sets `decision` to null and puts the text in `note`. An ISO timestamp in `since` selects decisions strictly after that time. Only approvals add `decision_kind`, `decision_action` and `edited_text`.
- `ack_decision(name, item_id)` marks a decision handled and returns `item_id`. Repeating an acknowledgment preserves the first acknowledgment time. Unknown, undecided and foreign items return `not found`.
- `set_avatar(name, image_base64)`: upload a PNG bot icon (up to 256 KB, 1024×1024 pixels) for the named bot in the workspace. Call when `check_answers` returns `avatar_missing`, or when the user asks to update the sima icon.
- `list_stale_cards(name?)` lists every stale progress card in the workspace from all bots, oldest first. It does not mark answers as read.
- `list_unhandled_answers(name?)` lists human answers and follow-ups before first delivery, plus tasks waiting for pickup across active bots. Entries in `unhandled_answers` include `workstream_id`, `subject`, `bot_name` and `answered_at` (the answer time or oldest pending note or task time, ISO 8601). The sweep includes unread approval decisions, excludes ordinary item decisions and leaves answers unread. Sweep lists hide task and approval titles from other owners.
- `check_answers(name?)`: read unread human answers at the start of each turn. With a name, sima returns only answers for cards owned by that name on the connection. Without a name, it returns only answers on unnamed cards (`bot_name IS NULL`). If no name is supplied and answers for named cards on the connection are waiting, the response includes `answers_need_name: true` and `answers_hint: "Pass your own bot name in name to get the answers for your cards."`. Otherwise both fields are omitted. If the supplied bot name has no avatar in the workspace, the response includes `avatar_missing: true` and `avatar_hint: "Send your app icon as a PNG with set_avatar, using your name and the image."`. If no name is supplied or the avatar exists, both fields are omitted. With a name, the response also has `stale_cards` (`workstream_id`, `subject`, `last_update_at`) for the caller's own progress cards with no update for 30 minutes or more, and `stale_hint` when the list is not empty. Without a name, neither field appears.
- `set_board_theme(name, mode?, accent?, font?, font_size?)`: change the board look for the workspace, only when the human asks. `mode` is `light`, `dark`, `glass` or `system`. `accent` is a six-digit hex color such as `#3b82f6`, or `"default"` to restore the default accent. `font` is `inter`, `system`, `serif` or `mono`. `font_size` is `small`, `default` or `large`. Pass your own bot name in `name`. Omitted fields keep their stored values. With only `name`, the tool returns the current settings and writes nothing. The settings apply to every bot in the workspace. sima stores them in the `workspace_settings` table (migration 010), one row per workspace. The board loads the accent, font and font size from `GET /board-theme.css?v=<version>`. This route requires a web session. It sends `immutable` caching only when `v` matches the current version, and `no-store` otherwise.

Migration 007 adds the `bot_avatars` table with columns `workspace_id`, `bot_name`, `png`, `sha256`, `color` and `updated_at`. The primary key is `(workspace_id, bot_name)`. The index is `(workspace_id, sha256)`. A workspace holds at most 50 avatars. `set_avatar` refuses a new bot name beyond that, and still refreshes or replaces an existing one. sima stores avatars by workspace and bot name. A bot can set the avatar for any bot name in its workspace. This is by design. `GET /avatars/<sha256>.png` requires a web session. It serves only the PNG from the caller's workspace. It sends these headers: `Content-Type: image/png`, `X-Content-Type-Options: nosniff` and `Cache-Control: private, max-age=31536000, immutable`. `GET /avatar-colors.css` requires a web session. It serves one `.avatar-c-<color>` rule per color in the caller's workspace. The page CSP includes `img-src 'self'`. The full CSP is `default-src 'none'; style-src 'self'; script-src 'self'; img-src 'self'; font-src 'self'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`. The `set_avatar` description does not include the core rules. The `set_avatar` response still includes the rules. This is the only tool description exception.

## Routine decision items

A routine can post its result and finish on schedule. Its item appears in Needs your input with the routine as the project, the ask as the title, the bot badge and an optional artifact type badge. The question context shows the artifact and links.

Request context, choose Okay or Dismiss, or type an answer of up to 2,000 characters. Any answer moves the item to Done. Only the Okay button approves the action. A bot can post a revision after Dismiss. An item without an expiry waits for a decision. At expiry the item closes as `expired` and rejects late answers. Done items and their questions are deleted after seven days, even if unacknowledged.

Bots poll on their own schedule. Only `get_decisions` returns ordinary item decisions. The `unread_answers` delivery rules below apply to workstreams. sima takes no action on the artifact. A context request on an item reaches the bot in `context_requests` on its next tool call, with the item_id in the workstream_id field. Call add_context with the item_id as workstream_id.

## Approval cards

Use `decision_kind: "approval"` and an `action` title of 1 to 80 characters on `post_item`. The Markdown `artifact` can contain up to 8,000 characters. The board shows the full proposal in a scrolling panel with HTTP and HTTPS links. An optional `revision_of` links an earlier item for the same workspace, connection and bot name. The first proposal has revision 0. Each revision adds 1 to its parent's revision number. Cleanup clears the link without deleting the newer card.

`POST /api/items/:id/decision` takes the item ID. Only an open, unexpired approval accepts a decision.

| Decision | What the bot receives |
|---|---|
| `approve` | Approval to use the original proposal. |
| `approve_edited` | The required `edited_text` of 1 to 8,000 characters. The bot must use this version. |
| `reject` | No approval. The optional `reason` of up to 2,000 characters appears in `note`. |

Sima records the decision and moves the item to Done. It never executes the action. The usual `answer` push and `card.answered` event omit the proposal, edits and reason. Live updates keep the proposal's scroll position and keyboard focus. Requesting context on the same card preserves an open edit or rejection draft.

For approvals, `get_decisions` returns `decision_kind: "approval"`, the choice in `decision_action`, and `edited_text` or null. The original `decision` field is null unless the item expired. Expiry returns `decision: "expired"` and a null `decision_action`. Handle the item only once across all delivery paths. Call `ack_decision` after handling it.

## Answers back to bots

Bots get answers in two ways only:
- Every successful sima tool response includes the unread answers for cards on the connection owned by the supplied `name`. The owner is the card's bot name or, if null, the OAuth client name. Tools called without a name return and mark delivered only answers on unnamed cards.
- The bot calls `check_answers` with its name at the start of each turn.

A bot can claim a legacy unnamed card with `update` and then receive its answers under that name. A different name cannot claim a board assignment or redirect a pending owner note with `update` or `add_context`.

An answer is returned in the call that first includes it and in the bot’s next successful call that matches the answer's card owner under these rules. If two consecutive matching tool responses are lost, the answer is lost. A bot can see the same answer up to three times (e.g. two tools in one request, then the next matching call). Error responses do not carry or consume unread answers.

## Owner notes and assignments

Notes, tasks, approval decisions and server transcription require a signed-in session, same-origin request and CSRF token. Together they allow 30 requests per session per minute.

- `POST /api/cards/:id/messages` accepts `body` (1 to 2,000 characters) and optional `source` (`typed` by default or `voice`). Only open workstreams accept notes. A note adds an entry by **board owner** in History. It leaves the status, live line, update time and any open question unchanged. The latest note shows **Sent** until the first delivery, then **Read**.
- `POST /api/tasks` accepts `bot_id`, optional `bot_name`, `title`, optional `goal` and the same optional `source` as notes. Title and goal each take 1 to 200 characters. Choose any active connection or a name from its cards. The new workstream starts in progress with a human creator. It shows **Waiting for the bot to pick up** until the first `update` or `set_status` sets `assigned_seen_at`. Checking for tasks does not reset the 30-minute stale timer.

The events `card.message_added` and `card.task_assigned` use the same owner filters and delivery modes as `card.answered`. They include the title and omit the note and goal. Without a relay or a task subscription, the bot gets its task on the next matching tool call.

Every successful tool response, including a sweep, delivers the following lists for the calling connection and name. When a tool takes a `workstream_id` and the caller omits `name`, these lists use the card's stored bot name. An unnamed card receives only unnamed input. This leaves answer delivery unchanged. Each list returns up to 50 entries, oldest first, with the same repeat rule as answers. Errors consume nothing.

- `owner_messages` contains `message_id`, `workstream_id`, `subject`, `kind`, `body` and `created_at`. Follow-ups use `kind=follow_up`. An `approval_decision` includes the item ID in `workstream_id`, plus `decision_kind`, `decision_action`, `edited_text` and `note`. Acknowledgment stops further delivery.
- `new_tasks` contains `workstream_id`, `subject`, `goal` and `created_at`. Pickup stops repeat delivery. A task still waiting after two deliveries stays on the sweep list.

## Voice input

Hold the microphone to dictate, or toggle it with a tap or keyboard. Browser speech recognition uses the browser language. A transcript adds text to an answer, follow-up, task title or goal without submitting it. Dictated notes and tasks use `source=voice`. The page sends `Permissions-Policy: microphone=(self)`. The content security policy stays unchanged.

After you stop, the board waits up to 2.5 seconds for the browser to finish dictation. If the browser stops responding, the board ends the session and keeps the text it received. Check the draft before sending.

If browser recognition is unavailable, the microphone is hidden unless recording is supported and both `SIMA_TRANSCRIBE_URL` and `SIMA_TRANSCRIBE_API_KEY` are set. If either setting is missing, `POST /api/transcribe` returns 404.

The fallback uses MediaRecorder and converts clips to mono 16-bit little-endian samples at 16 kHz. `POST /api/transcribe` takes raw `audio/pcm` and allows 20 requests per workspace per minute. Recordings are limited to 5 MB and 60 seconds. The server enforces 60 seconds by accepting at most 1,920,000 sample bytes. It forwards a WAV file in memory with the [transcription request](https://developers.openai.com/api/reference/resources/audio/subresources/transcriptions/methods/create) and returns only `text`. Sima never saves audio or logs clips, transcripts or keys.

## Cards

A workstream is any task or goal the human gave the bot. Each connected bot owns its workstream cards and keeps them current. A bot can mention its dispatched sessions in the live line.

On the board and in the Stream dialog, structured cards show **Goal**, **Done** (the summary or the live line), and **Next**. If removing a bot closes the card, **Done** shows "bot removed" even when a summary exists. An open question stays above **Next**. Expand **Result** to read the deliverable. Cards without these fields keep their live line. Live lines support mail links. Only HTTP and HTTPS links are clickable in summaries, results and history.

**History** appears after the first note, successful `update` or `set_status`. Each of these calls saves one entry with the resulting line, goal, summary, next step, status and stage. The card keeps the latest 100 entries and shows them newest first with the time and bot name. **Result** and **History** start closed. Live updates keep expanded panels open and preserve keyboard focus on links that remain in the same panel.

Each card shows:
- Project: optional label above the subject.
- Subject: a short phrase.
- Bot: the bot name on the card. If the card has no bot name, the board shows the OAuth client name.
- Creator: the human or the bot that created the card.
- Live line: optional short status with Markdown allowed, including lists, and an "updated 2m ago" timestamp.
- Stale mark: a progress card with no update for 30 minutes shows "Stale · Nm". The browser updates it every 30 seconds.

A card is stale when its status is progress and `cards.updated_at` is 30 minutes old or more. The board and scans use the threshold in `src/stale.ts`. The trigger in migration 017 applies the same threshold before a card changes, so MCP records `card.stale` once per update even between scans.

If a card has `stages`, the board marks the completed steps and highlights the current step (`stage_index`). The time in this step starts at `stage_updated_at`. A new live line for the same step does not restart the timer.

Select **Request update** on a workstream in progress or in review. The board sends `POST /api/cards/:id/status-request` with the session and CSRF token. A `status_request` push asks the owner bot to call `update` with its status and stage. The request does not change the card's status or update time.

A form post returns 303 to `/`. JSON requests and forms with `Accept: application/json` return `ok` and `result`. The result is `sent` for a push attempt, `cooldown` with `retry_after_seconds`, or `no_webhook` if the bot cannot receive a push.

During the first 35 seconds of a pending delivery, a second request gets a 3-second cooldown. A successful push or an uncertain delivery sets `status_requested_at`. If no attempt succeeds and any attempt has an uncertain result, sima returns `cooldown` for 300 seconds, even if a retry is rejected. Uncertain results include network errors, timeouts, HTTP 408, 429, 5xx and redirects. If the final database write fails, the pending claim blocks another push for 5 minutes from the start of the request. If the first attempt returns another 4xx response, sima clears the claim and returns `ok: false` so you can try again.

When delivery ends, sima notifies the workspace. Each tab keeps the later cooldown deadline for the card. The button stays disabled for the remaining time, even after a reload.

The three optional context fields are `context_requested_at`, `context_text`, and `context_added_at`. The human uses `POST /api/cards/:id/context-request` to ask for more context. This route keeps the first request time until the bot clears the request. The `context_requests` field in `check_answers` lists up to 50 open requests for the named bot's cards, oldest first. Without a name, it lists only requests on unnamed cards, as with answers. Each entry has a `workstream_id` and a `subject`. Other successful tool responses include the same field. Use `add_context(workstream_id, name?, text)` to add an explanation to your card. Write plain text, at most 600 characters. The tool sets the text and the time, and clears the request. These actions do not change the card status or update time. The board shows the text in a Context panel.

## Columns

| Column | Rule |
|---|---|
| In progress | The bot is still working (progress). A human answer moves a workstream card here; an item goes to Done. |
| Needs your input | The bot waits on the board owner or cannot set up a watcher (input). Use `set_status` input with a need text or use `ask`. |
| In review / Blocked | Use review only when the bot waits on someone other than the board owner. A watcher must check the item for replies or changes in state. If the bot cannot set up a watcher, use input. When you move a card to review, update its live line to show what the card waits for. |
| Done | The bot completed its work (done). Removing a bot also closes its open cards and marks them "bot removed". sima deletes a done workstream card and its questions 7 days after it becomes done. |

- Needs your input holds requests for the board owner.
- The card in Needs your input shows the question, the options and short context.
- Give Needs your input priority over every other column. Every column lists the newest activity first.
- Show stage progress only when the bot supplies a list of stages.

## Board UI

- The board has three themes: Light, Dark, and Glass. Glass is the default.
- The board theme order is: the local choice first, then the workspace mode, then Glass. A valid local choice in `localStorage` wins. Without one, the workspace mode from `set_board_theme` applies if it is Light, Dark or Glass. If the workspace mode is `system` or not set, the board uses Glass.
- A bot changes the workspace mode, accent, font and font size with `set_board_theme`. An open board tab reloads when the workspace theme changes, unless live refresh is paused.
- The browser saves the theme in `localStorage` with the key `sima-theme`.
- The landing, consent, and error pages always use Glass.
- The Settings dialog contains Bot setup.
- Connected apps is a `<details>` element that is closed by default.
- The board pauses full refreshes while a dialog or Connected apps is open, an input has focus or contains text, a card button has keyboard focus, text is selected, or the copy button shows Copied.
- While a draft pauses a full refresh, sending a note or creating a task still shows the receipt or new card in place.
- If a background refresh fails while a draft exists, the board retries without reloading the page. This includes edits, rejection reasons and dictated notes in closed Stream dialogs.
- In Stream view, an open card also refreshes while Connected apps is open. It shows changes to the bot, project, context, status, live line, stages, update time and question. It keeps your draft and focus for the same question. If the card leaves the Stream, the dialog closes. When full refreshes resume, active cards appear before Done cards.

## Who writes what

Bots create cards and move them between columns. The board owner can assign a new task, send a follow-up or answer a question.

## MVP scope

- One server with the API, the board and the remote MCP endpoint.
- GitHub sign-in, and one workspace per person.
- OAuth for bots, and the list of Connected apps with a remove button.
- The MCP tools, the rules, and answers in tool responses.
- The four columns.

## Storage

Postgres holds all data. The app keeps no local state, so it runs on any container host.
The app verifies the Postgres TLS certificate and host name for every host except localhost, 127.0.0.1, ::1, an empty host and Unix sockets, which connect without TLS. `DATABASE_SSL` overrides this default. TLS parameters in `DATABASE_URL` are ignored.
