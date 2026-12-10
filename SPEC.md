# SIMA

## Goal

SIMA is a hosted Kanban board for the work a person's bots do. The bots (Grok Bot, ChatGPT, Claude or any other MCP client) create the cards and keep them current. The person sees one page with the work in progress and the questions that need them, and answers on the board instead of in chat.

Design choices:
- Bots are the only writers of status. It does not matter whether a bot does the work itself or dispatches agent sessions.
- Sign-in is GitHub only.
- Bots connect with the standard MCP authorization, because it works for all three clients.

## Architecture

One Fly.io app serves three things:
- The SIMA API.
- The web board.
- A remote MCP endpoint over Streamable HTTP.

## Sign-in and workspaces

On the OAuth approval page, the person signs in with GitHub, through a GitHub OAuth app. The first sign-in creates the person's workspace automatically.

SIMA limits how many workspaces one GitHub account can create.

## Connect a bot

A bot connects only through the standard MCP authorization: OAuth 2.1, with PKCE.

1. The person adds the SIMA MCP URL as a custom connector in Grok Bot, ChatGPT or Claude.
2. The bot sends the person to the SIMA OAuth approval page in the browser.
3. The person signs in with GitHub and approves access.
4. The bot is connected.

There is one bot per (workspace, OAuth client).

Each connected bot appears on the board by name, with a remove button that revokes its access.

SIMA supports Client ID Metadata Documents (CIMD) and Dynamic Client Registration (DCR) for OAuth clients. The MCP spec of 2026-07-28 deprecates DCR and recommends CIMD. All three clients support CIMD.

Every request is limited to one workspace. The server maps the OAuth token to the bot and its workspace.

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

So SIMA puts the core rules in the tool descriptions and in every tool response. The server instructions and the setup prompt add the same rules for clients that show them.

## Rules

Server instructions on initialize explain the concepts and the purpose of the board:

Sima shows the human every task or goal they gave you as its own card, so they can follow many workstreams at once instead of reading them mixed together in chat. Start one workstream for each separate task or goal. Don't merge unrelated asks into one card, and don't split one goal across several.

The core rules are:
- Keep your workstream cards current. Update a card only on a notable change.
- Ask the human only through the `ask` tool.
- At the start of each turn, call `check_answers`.
- An answer can appear in two consecutive tool responses; handle each answer once.

Schema resource: the server serves the data schema as a readable resource.

Setup prompt `sima_setup`: the prompt tells the bot to write the short rule block into its own rules or instructions, and explains the purpose of the board.

## Breaking change

The workstream rename changes the MCP and board API names; the old names are no longer supported.

| Old | New |
|---|---|
| `start_thread` | `start_workstream` |
| `thread_id` on `update`, `set_status` and `ask` | `workstream_id` |
| `/api/board` card `kind`: `thread` | `workstream` |

Existing card IDs and database rows stay valid. Connected bots must reconnect and replace their saved rules text with the updated rules.

## MCP tools

- `start_workstream(subject)`: start a workstream in In progress for a separate task or goal and return its id.
- `update(workstream_id, line)`: update the current status sentence on a notable change.
- `set_status(workstream_id, status)`: set the column (todo, progress, review, done). Fails with `question pending` while a question is open, or `card limit reached` when reopening a done card would exceed the open-card limit.
- `ask(workstream_id, question, options, context)`: ask the human a question. The card moves to Needs your input.
- `check_answers()`: read unread human answers at the start of each turn.
- `add_todo(subject)`: add an unclaimed to-do. Only bots add to-dos through MCP.
- `list_todos()`: list unclaimed to-dos and the bot’s parked workstreams.
- `claim_todo(todo_id)`: claim a to-do as a workstream or resume a parked workstream. The card moves to In progress. Returns `not found` if the card is neither an unclaimed to-do nor your own parked workstream.

## Answers back to bots

Bots get answers in two ways only:
- Every successful SIMA tool response includes the unread answers for that bot.
- The bot calls `check_answers` at the start of each turn.

An answer is returned in the call that first includes it and in the bot’s next successful call. If two consecutive tool responses are lost, the answer is lost. A bot can see the same answer up to three times (e.g. two tools in one request, then the next call). Error responses do not carry or consume unread answers.

## Cards

A workstream is any task or goal the human gave the bot. A to-do is unclaimed work that only bots can add through MCP. Each connected bot owns its workstream cards and keeps them current. A bot can mention its dispatched sessions in the live line.

Each card shows:
- Subject: a short phrase.
- Bot: the connected bot that owns the card.
- Creator: the human or the bot that created the card.
- Live line: optional, one short sentence, with "updated 2m ago".

## Columns

| Column | Rule |
|---|---|
| To do | Unclaimed to-dos and parked workstreams (todo). |
| In progress | The bot works on the workstream (progress). A human answer moves it here. |
| Needs your input | The bot asked the human a question with `ask` (input). |
| In review | The bot sets this state (review). |
| Done | The bot sets this state (done). |

- Needs your input holds only questions for the human.
- The card in Needs your input shows the question, the options and short context.
- Give Needs your input priority over every other column. Sort these cards by the oldest open question first.
- Use no progress bars.

## Who writes what

Bots create cards and move them between columns. The server stores and shows what bots send.

Only bots can add to-dos, using the MCP tool `add_todo`.

The human writes answers to questions on the board.

## MVP scope

- The Fly app with the API, the board and the remote MCP endpoint.
- GitHub sign-in, and one workspace per person.
- OAuth for bots, and the list of connected bots with a remove button.
- The eight MCP tools, the rules, and answers in tool responses.
- The five columns and to-dos.

## Storage

Use Fly Managed Postgres, with failover and backups. The app machines keep no data.
