# sima

A private Kanban board updated by bots via remote MCP. Humans sign in with GitHub and answer questions on the board.

## Breaking change

The workstream rename changes the MCP and board API names; the old names are no longer supported.

| Old | New |
|---|---|
| `start_thread` | `start_workstream` |
| `thread_id` on `update`, `set_status` and `ask` | `workstream_id` |
| `/api/board` card `kind`: `thread` | `workstream` |

Existing workstream IDs remain valid; to-do card IDs remain stored but hidden. Connected bots must reconnect and replace their saved rules text with the updated rules.

**Breaking change: four-column board.** The To do column and `todo` status are removed from the public interface. The MCP tools `add_todo`, `list_todos`, and `claim_todo` and the Park action are removed. Existing to-do rows remain stored but hidden and do not count toward the open-card limit. `set_status` rejects `todo`. Remove bot now moves its open cards to Done, marked "bot removed", and resolves its open questions. Legacy open cards owned by already-removed bots are hidden and do not count toward the open-card limit. Connected bots must reconnect and refresh their tool lists and saved rules.

## Start a workstream

Use `start_workstream(subject, name?, project?)` to start a workstream. Always pass your own bot name in `name` (1 to 100 characters after trimming). If you omit it, the card shows the OAuth client name.

Use `update(workstream_id, line, name?, project?)` to update the required live line on a workstream you own. Pass your own bot name in `name` to claim a card that has no bot name. This does not change an existing bot name. The same name validation applies (no NUL characters). Omitting `name` preserves the stored name. On a bot-created card with no bot name, the claim also sets the creator name. Status and questions do not change.

An optional project name (1 to 40 characters after trimming) appears as a small label above the card title.

Use `set_avatar(name, image_base64)` to upload your bot icon as a base64 PNG (up to 256 KB and 1024×1024 pixels). Cards with that bot name show the icon and its dominant color.

## Workstream status

- progress (In progress): The bot is still working.
- review (In review / Blocked): The bot waits on someone other than the board owner, such as a Reviewer bot, a teammate, or an outside party.
- input (Needs your input): The bot waits on the board owner. Use `set_status` input with a need text or use `ask`. The owner can select Done or enter an answer. An answer moves the card to In progress.
- done (Done): The bot completed its work. sima deletes a done workstream card and its questions 7 days after it becomes done.

## Configuration

- DATABASE_URL: Postgres connection URL. Live board updates use LISTEN, so use a direct URL or a PgBouncer session-mode URL, not a transaction-mode URL.
- PUBLIC_URL: public base URL (OAuth issuer).
- GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET: GitHub OAuth app credentials.
- SIMA_COOKIE_KEY: Required, separate login-state cookie HMAC key. Use at least 32 decoded bytes and 16 distinct characters in the base64 key.
- PORT: defaults to 8080.
- DATABASE_URL_TEST: disposable Postgres database for tests.

Create a GitHub OAuth app with Homepage URL = PUBLIC_URL and callback URL = PUBLIC_URL/auth/github/callback.

## Local development

Use Node 24 and Postgres. Run `npm ci`, `npm run build`, and `npm start`. Startup applies migrations. Run `npm test` against the disposable test database; tests reset its schema.

Test database names must end in `_test`. Run `npm run e2e` and `npm run test:browser` separately against disposable databases (defaults: `sima_e2e_test` and `sima_browser_test` on the local Postgres server at port 55432). Create those databases first. The browser smoke test uses installed Google Chrome at `/usr/bin/google-chrome`.

The UI self-hosts Inter 5.3.1 variable Latin WOFF2 (SIL OFL 1.1, license at `/fonts/inter-OFL.txt`); CSP permits it via `font-src 'self'` and permits same-origin icons via `img-src 'self'`.

## Fly.io

1. Run `fly apps create sima`.
2. Run `fly mpg create` and choose the Developer plan. Attach the database to the app or set DATABASE_URL as a Fly secret.
3. Set GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET and PUBLIC_URL using `fly secrets set`. Use the HTTPS app URL for PUBLIC_URL.

**Warning:** The new release does not start without `SIMA_COOKIE_KEY`.

Use this deploy order:

1. Generate the key with `openssl rand -base64 48`. Keep it in a password manager.
2. Run `fly secrets set --stage SIMA_COOKIE_KEY=<key>`. The `--stage` option stores the secret without restarting the live app.
3. Run `fly deploy`.
4. Check `fly status`, `fly logs` and `/healthz`.
5. Sign in once in a browser.

Do not deploy before you stage SIMA_COOKIE_KEY.

Sessions, MCP tokens and refresh tokens carry over; only a person who is mid-sign-in during the deploy gets a 400 and clicks sign-in again.

Postgres serializes tool transactions, so one or two app machines are both safe. The app runs on one machine. Rate limits are per machine, so two machines double them.

Add PUBLIC_URL/mcp as a custom connector and approve it on the board.

## OAuth consent

The consent POST returns a 200 interstitial with a Continue link and automatic navigation, not a redirect. Repeated Approve returns the same code until redeemed or expired. JSON info events: `authorize_consent_shown`, `consent_approved`, `consent_approved_repeat`, `consent_denied`, `token_issued`, `token_error`, `mcp_auth_ok`, `mcp_auth_failed`.

## Operations

Before you roll forward after a rollback to a release without done_at, run: `UPDATE cards SET done_at=updated_at WHERE status='done' AND (done_at IS NULL OR done_at<updated_at);`
