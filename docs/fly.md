# Deploy on Fly.io

This is one example host. Any platform that runs a container and gives you Postgres and HTTPS works the same way. See the README for the variables sima needs.

1. Edit `app` in `fly.toml` to a name you own, then run `fly apps create <name>`.
2. Create a Postgres database, for example with `fly mpg create`, and set `DATABASE_URL` as a secret. Use a direct URL, not a transaction-mode pooler.
   Fly Managed Postgres direct and PgBouncer hostnames work with the default verified TLS settings.
3. Set `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` and `PUBLIC_URL` with `fly secrets set`. `PUBLIC_URL` is the HTTPS app URL, for example `https://<name>.fly.dev`.
4. Create the GitHub OAuth app with the callback `<PUBLIC_URL>/auth/github/callback`.

`SIMA_COOKIE_KEY` is required. The release does not start without it. Stage it before the first deploy:

1. Generate a key with `openssl rand -base64 48` and keep it in a password manager.
2. Run `fly secrets set --stage SIMA_COOKIE_KEY=<key>`. `--stage` stores the secret without restarting a live app.
3. Run `fly deploy`.
4. Check `fly status`, `fly logs` and `<PUBLIC_URL>/healthz`.
5. Sign in once in a browser.

Sessions, MCP tokens and refresh tokens carry over between deploys. A person who is mid-sign-in during a deploy gets a 400 and signs in again.

Postgres serializes tool transactions, so one or two app machines are both safe. Rate limits are per machine, so two machines double them.

## Rolling back

If you roll back to the release before approval cards, `get_decisions` reports approvals as `okay` and rejections as `dismiss` with any reason in `note`. For `approved with edits`, use the full replacement in `note`. Never use the original proposal for that decision. After you roll forward, replies submitted through the older board appear in `note` with a null `decision_action`. They do not authorize an action.

Run `fly releases --image`, pick the previous image, and run `fly deploy --image <image>`. Rolling back the image does not undo migrations. Before you roll forward after a rollback to a release without `done_at`, run:

```sql
UPDATE cards SET done_at=updated_at WHERE status='done' AND (done_at IS NULL OR done_at<updated_at);
```
