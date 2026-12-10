# SIMA

A private Kanban board updated by bots via remote MCP. Humans sign in with GitHub and answer questions on the board.

## Configuration

- DATABASE_URL: Postgres connection URL.
- PUBLIC_URL: public base URL (OAuth issuer).
- GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET: GitHub OAuth app credentials.
- SIMA_COOKIE_KEY: required, separate login-state cookie HMAC key (at least 32 characters).
- PORT: defaults to 8080.
- DATABASE_URL_TEST: disposable Postgres database for tests.

Create a GitHub OAuth app with Homepage URL = PUBLIC_URL and callback URL = PUBLIC_URL/auth/github/callback.

## Local development

Use Node 24 and Postgres. Run `npm ci`, `npm run build`, and `npm start`. Startup applies migrations. Run `npm test` against the disposable test database; tests reset its schema.

Test database names must end in `_test`. Run `npm run e2e` and `npm run test:browser` separately against disposable databases (defaults: `sima_e2e_test` and `sima_browser_test` on the local Postgres server at port 55432). Create those databases first. The browser smoke test uses installed Google Chrome at `/usr/bin/google-chrome`.

## Fly.io

1. Run `fly apps create sima`.
2. Run `fly mpg create` and choose the Developer plan. Attach the database to the app or set DATABASE_URL as a Fly secret.
3. Set GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET and PUBLIC_URL using `fly secrets set`. Use the HTTPS app URL for PUBLIC_URL. Set the separate cookie key with `fly secrets set SIMA_COOKIE_KEY=...`.
4. Run `fly deploy`.

Add PUBLIC_URL/mcp as a custom connector and approve it on the board.
