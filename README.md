# SIMA

A private Kanban board updated by your bots via remote MCP. Humans sign in with GitHub and answer questions on the board.

## Configuration

Set these environment variables (never commit credentials):

- DATABASE_URL: Postgres connection URL
- PUBLIC_URL: public base URL (OAuth issuer)
- GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET: GitHub OAuth app credentials
- PORT: defaults to 8080

Register the GitHub OAuth callback as PUBLIC_URL + /auth/github/callback.

## Local development

Use Node 24 and Postgres. Run `npm ci`, `npm run build`, `npm run migrate`, and `npm start`. Startup also applies migrations. Run `npm test` with DATABASE_URL_TEST pointing at a disposable Postgres database; tests reset its schema.

## Fly.io

Provision the SIMA app and a managed Postgres database, configure the environment using Fly secrets, and run `fly deploy` from this directory. Set PUBLIC_URL to the HTTPS app URL and configure the GitHub callback accordingly. Add PUBLIC_URL + /mcp as a custom connector and approve on the board.
