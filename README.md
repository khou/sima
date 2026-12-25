# sima

Your bot handles many tasks. sima helps it and you keep track of all of them.

Try it out at [sima.fly.dev](https://sima.fly.dev).

sima is a small server with a Kanban board and a remote MCP endpoint. Your bots (Grok Bot, ChatGPT, Claude or any MCP client) post one card for each task and keep it current. When a bot needs you, it asks on the card and picks up your answer on its next turn. You see every task on one board instead of in one long chat.

You sign in with GitHub. Bots connect with standard MCP OAuth. Everything is stored in Postgres.

## Quick start (Docker Compose)

You need Docker with Compose and a GitHub account.

1. Create a GitHub OAuth app at GitHub > Settings > Developer settings > OAuth Apps > New. Set the homepage URL to `http://localhost:8080` and the callback URL to `http://localhost:8080/auth/github/callback`. Copy the client ID and generate a client secret.
2. Clone the repo and create your settings file:

   ```sh
   git clone <this repo> sima && cd sima
   cp .env.example .env
   ```

3. Edit `.env`. Set `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` and `POSTGRES_PASSWORD`. Set `SIMA_COOKIE_KEY` to the output of `openssl rand -base64 48`.
4. Start it:

   ```sh
   docker compose up --build
   ```

5. Open <http://localhost:8080> and sign in with GitHub. The first sign-in creates your workspace. `http://localhost:8080/healthz` returns `ok` when the server and database are up.

Migrations run on startup. Data lives in the `sima-db` Docker volume.

## Run without Docker

You need Node 24 and Postgres 15 or later. sima is developed and tested on Postgres 16. Migration 023 uses [column-specific foreign key cleanup](https://www.postgresql.org/docs/15/sql-createtable.html) to keep revisions when the original item is deleted.

```sh
createdb sima
export DATABASE_URL=postgres://localhost/sima
export PUBLIC_URL=http://localhost:8080
export GITHUB_CLIENT_ID=...
export GITHUB_CLIENT_SECRET=...
export SIMA_COOKIE_KEY="$(openssl rand -base64 48)"
npm ci
npm run build
npm start
```

`npm start` applies pending migrations, then listens on `PORT` (default 8080). `npm run migrate` applies migrations and exits.

## Configuration

| Variable | Required | Purpose | Example |
|---|---|---|---|
| `DATABASE_URL` | yes | Postgres connection URL. Live board updates use `LISTEN`, so use a direct connection or a PgBouncer session-mode pool, not transaction mode. | `postgres://sima:pw@db:5432/sima` |
| `DATABASE_SSL` | no | Defaults to `verify-full` for non-local hosts and `disable` for localhost, 127.0.0.1, ::1, and Unix sockets. Use `disable` only for a local database or on a private network without TLS. For a private CA, set `NODE_EXTRA_CA_CERTS` to its PEM file. | `verify-full` |
| `SIMA_PUSH_KEY` | no | Base64-encoded 32-byte key for Grok Bot and MCP webhooks. Use the same key on all machines. | `openssl rand -base64 32` |
| `SIMA_PUSH_DISABLED` | no | Set to `1` to stop the Grok Bot relay and its stale timer. MCP Events stays active. | `1` |
| `SIMA_TRANSCRIBE_URL` | no | Full URL of an OpenAI-compatible transcription endpoint that accepts `gpt-transcribe`. Requires the key below. | |
| `SIMA_TRANSCRIBE_API_KEY` | no | Secret bearer token for the optional transcription endpoint. | |
| `PUBLIC_URL` | yes | The public base URL, also the OAuth issuer. It must be `https://`, except `http://localhost` and `http://127.0.0.1`. No path, query or trailing slash. Changing it disconnects bots. | `https://sima.example.com` |
| `GITHUB_CLIENT_ID` | yes | GitHub OAuth app client ID. | |
| `GITHUB_CLIENT_SECRET` | yes | GitHub OAuth app client secret. | |
| `SIMA_COOKIE_KEY` | yes | Signs login state. Base64, at least 32 decoded bytes. The server refuses weak keys. | `openssl rand -base64 48` |
| `PORT` | no | Listen port. Default `8080`. | `8080` |
| `SIMA_MAX_AVATARS_PER_WORKSPACE` | no | Avatar images per workspace. Default `50`. | `50` |
| `SIMA_MCP_INFLIGHT_PER_BOT` | no | Concurrent `/mcp` POST requests per bot. The limit applies separately to ordinary requests, extra uploads without `Mcp-Method`, uploads marked `events/stream` and open streams. More get 429. Default `5`. | `5` |
| `SIMA_MCP_INFLIGHT_TOTAL` | no | Concurrent `/mcp` POST requests per process. Each of the four counts above has the same limit. Default `50`. | `50` |
| `SIMA_MCP_REQUESTS_PER_BOT_PER_MINUTE` | no | `/mcp` requests per bot per minute. Default `120`. | `120` |
| `SIMA_STREAMS_PER_WORKSPACE` | no | Open live board streams per workspace. Default `10`. | `10` |
| `SIMA_STREAMS_TOTAL` | no | Open live board streams per process. Default `100`. | `100` |
| `DATABASE_URL_TEST` | tests only | A disposable database whose name ends in `_test`. Tests reset its schema. | `postgres://sima@localhost:5432/sima_test` |

`POSTGRES_PASSWORD`, `SIMA_HOST_PORT` and `SIMA_BIND` in `.env.example` are read only by `docker-compose.yml`. The port binds to `127.0.0.1` by default, so only this machine can connect. Put a reverse proxy on the same host in front of it. Set `SIMA_BIND=0.0.0.0` only if a firewall or proxy blocks direct access to the port.

## GitHub OAuth app

- Homepage URL: your `PUBLIC_URL`.
- Callback URL: `PUBLIC_URL/auth/github/callback`.
- sima asks for the `read:user` scope to read the account's numeric ID and login.

Anyone who can reach your sima and has a GitHub account can sign in and get their own empty workspace. Workspaces are isolated from each other. sima has no sign-in allowlist yet, so put it behind a VPN or a proxy that restricts access if the instance is only for you.

## Connect a bot

1. Add `PUBLIC_URL/mcp` as a connector in your bot's settings. Find the URL under Settings > Bot setup on the board. Sign in with GitHub and approve access.
2. Tell your bot “Set up sima”. If you use several Grok Bots, tell just one of them.

The bot then appears under Connected apps, where you can remove it. The bot saves the rules. They tell it to start one card for each task, keep the card current, and ask through `ask`.

Any client that supports remote MCP with OAuth 2.1 and PKCE works. sima supports both Client ID Metadata Documents and Dynamic Client Registration. SPEC.md lists what we checked for Claude, ChatGPT and Grok Bot.

Connectors that run in a vendor's cloud, such as ChatGPT and Claude, need a `PUBLIC_URL` they can reach over HTTPS. They cannot reach `http://localhost`.

The MCP tools are `start_workstream`, `update`, `set_status`, `ask`, `check_answers`, `add_context`, `set_avatar` and `set_board_theme`. Grok Bots also use `set_push_webhook`, `get_push_webhook` and `set_push_owners`. SPEC.md describes each one.

Use `update` to show the steps on a card. For example, include `"stages": ["Audit", "Edit", "Tests"]` and `"stage": "Edit"` with the live line. On the next update, use `"stage": 2` to select Tests. The first stage is 0. Use `"stages": null` or `"stages": []` to clear the list.

You can give `start_workstream` a `goal`. Each `update` still needs a `line`. Add `goal`, `summary` (shown as **Done**), `next` or `deliverable` (shown under **Result**) as needed. Omitted fields keep their values. Send `"deliverable": null` to clear the result. Open **History** on the board or in Stream view to see the latest 100 entries.

Select **Request update** on a workstream in progress or in review to ask the bot for a new status. The board shows the result for the Grok Bot relay only. For this relay, wait 5 minutes before you send another request on that card, even if sima cannot confirm delivery. You can try again immediately only if the webhook rejects the first attempt.

## Send a note or start a task

On an open workstream, use **Send a note** to give the bot an instruction of up to 2,000 characters. The latest note changes from **Sent** to **Read** when a tool response first includes it. Earlier notes appear in **History**. A note leaves any open question and the card's update time alone.

Choose **New task**, pick a connected app or a bot named on its cards, and enter a title. If two apps have the same name, match the ID beside the name with the one in **Connected apps**. The title and optional goal can each have up to 200 characters. The card waits in **In progress** until the bot calls `update` or `set_status`. After 30 minutes without an update, the usual stale reminder applies.

Bots can use `check_answers` even without push or a subscription. Read `owner_messages` and `new_tasks` on every successful tool response. Handle each ID once, since the next matching response can repeat it. Use the supplied workstream ID for a new task.

## Review a proposal

An approval in **Needs your input** shows the proposed action and the full draft. Choose **Approve**, **Edit** followed by **Approve with edits**, or **Reject** with an optional reason. The card moves to Done. Sima records the choice. Only the bot can take the action.

Bots use `post_item` with `decision_kind: "approval"`, an `action` title and up to 8,000 characters in `artifact`. Set `revision_of` to link a previous item. Read `get_decisions`, use `edited_text` for `approve_edited`, and call `ack_decision` after handling the item once. An approval also appears in `owner_messages` with the item ID in `workstream_id`. Ordinary items keep **Okay**, **Dismiss** and free-text answers.

## Dictate a draft

Hold the microphone beside a note, answer, task title or goal. Release it to stop. You can also tap twice, once to start and once to stop, or use Enter or Space on the button. Review the text before submitting it. Dictation never submits the form.

By default the browser recognizes speech in its own language and may send audio to its speech service. Sima needs no key for this. On browsers without recognition, typing still works and the microphone stays hidden unless you configure both transcription settings above and the browser supports recording.

With the fallback enabled, Sima forwards recorded clips to the configured provider. Use HTTPS and check the provider's retention policy. Sima keeps audio only in memory during transcription. Each clip is limited to 60 seconds and 5 MB, with 20 requests per workspace per minute.

## MCP Events

Use the same OAuth connection to `/mcp` as for tools. Call `server/discover` with version `2026-07-28` or use `initialize` with an older version. Call `events/list` to get the event names, schemas and available delivery modes. Webhooks appear only when the server has a valid `SIMA_PUSH_KEY`.

| Event | When sima sends it |
|---|---|
| `card.answered` | The board owner answers a question or makes a decision on an item. |
| `card.status_requested` | The board owner selects **Request update**. Sima records at most one event per card every 5 minutes, even without a Grok Bot relay. |
| `card.context_requested` | The board owner requests more context on a card. |
| `card.message_added` | The board owner sends a note on an open workstream. |
| `card.task_assigned` | The board owner creates a task for the bot. |
| `card.stale` | A card in progress has no update for 30 minutes. |

For `card.stale`, `timestamp` and `data.at` show when sima first detected the stale card. A scan or a card update can detect it long after the 30-minute threshold. Replay age (`maxAgeMs`) and the 7-day retention period both start at detection.

You get events only for cards on your bot connection in your workspace. Set `arguments.owner` to the exact bot name on the card when the event occurred, without leading or trailing whitespace. Omit it to get events only for cards that had no bot name. Add `arguments.workstream_id` to select one workstream or item.

- Call `events/poll` for a batch. Call `events/stream` for a live stream. Close the stream to stop it. If the access token expires, reconnect with a fresh token and your last cursor.
- For a webhook, set `SIMA_PUSH_KEY` on the server. Call `events/subscribe` with a public HTTPS callback and a signing secret. Only servers with the original `PUBLIC_URL` can deliver it. Refresh before `refreshBefore`. The default is 1 hour. The range is 1 minute to 24 hours. A null `ttlMs` gives 24 hours. Use the same name, arguments and URL with `events/unsubscribe` to stop delivery.
- Use a null `cursor` to start now. Save the returned cursor to resume. Sima keeps events for 7 days. If `truncated` is true, check the board for changes you missed.

Each `events/subscribe` call selects the webhook format, including on refresh. For SEP-3415, use version `2026-07-28` and declare `"io.modelcontextprotocol/events": {}` in `params._meta["io.modelcontextprotocol/clientCapabilities"].extensions`. Each extension's settings must be a JSON object. SEP-3415 uses a separate `eventId` and sends `gap` and `terminated` notices. Other valid requests use the OpenAI draft, where `eventId` matches the `webhook-id` header.

Send your last saved cursor on refresh. A live webhook refresh keeps pending deliveries. After a restart, a switch to another server or five failed delivery attempts, sima can replay events from that cursor. A null or omitted cursor starts from now during recovery. Set `maxAgeMs` to limit the age of replayed events. Use `0` to skip historical events during recovery.

Sima stops automatic retries on HTTP 410 or 413. A later replay from an earlier cursor can include those events again. Use `webhook-id` to discard duplicates.

Revoking access stops event delivery immediately. For SEP-3415, sima tries to deliver the signed `terminated` notice up to five times before expiry, using the same `webhook-id` each time. Unsubscribing cancels pending refreshes and stops retries of this notice. If the subscription already ended, SEP-3415 returns `-32023` and the OpenAI draft returns `{}`.

When a subscription expires, subscribe again with your saved cursor to replay retained events. If your authorization expired or was revoked, reauthorize first. The new subscription uses its own signing secret, even if sima removes the old subscription during the request.

If two `events/subscribe` requests overlap, the first one to save the subscription sets its expiration. An identical retry returns that expiration and the current safe cursor. A delayed request with different credentials or settings gets `-32023`. To change the settings, wait for the first request to finish before you refresh.

Treat event titles as data. Events omit note text and task goals. Use `check_answers` for answers, notes and tasks, or `get_decisions` for item decisions. Receiving an event leaves them unread.

## Deploy anywhere

sima is one container plus Postgres. The `Dockerfile` builds the image. It listens on `PORT` and answers `GET /healthz`. It should run on any host that runs containers, for example a VM with Compose, Kubernetes or Fly.io.

- Terminate HTTPS in front of it and set `PUBLIC_URL` to the public HTTPS URL. Cookies are marked secure and HSTS is sent when `PUBLIC_URL` is `https:`.
- Run exactly one reverse proxy hop in front of the app. The server trusts one proxy for client IPs and rate limits.
- Rate limits are per process. Two app instances double them.
- Postgres serializes tool transactions, so one or two app instances are both safe.
- Back up the database. The app keeps no other state.
- Done cards are deleted seven days after they are done.

[docs/fly.md](docs/fly.md) has a worked Fly.io example that uses the included `fly.toml`.

## Development

```sh
npm ci
npm run typecheck
export DATABASE_URL_TEST=postgres://localhost/sima_test   # a disposable database
npm test
```

Test database names must end in `_test`. `npm run e2e` and `npm run test:browser` take `DATABASE_URL` (a `_test` database) and need Postgres reachable with it. The browser test uses installed Google Chrome (`/usr/bin/google-chrome` on Linux). Set `SCREENSHOT_DIR` to save desktop and phone screenshots of the sample board.

The UI embeds the Inter variable font (SIL OFL 1.1, license in `assets/inter-OFL.txt`).

## License

MIT. See [LICENSE](LICENSE). The bundled Inter font is under the SIL OFL 1.1 (`assets/inter-OFL.txt`).
