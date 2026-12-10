import type pg from "pg";
import type { Express } from "express";
import {
  OAuthServerProvider,
  AuthorizationParams,
} from "@modelcontextprotocol/sdk/server/auth/provider.js";
import { OAuthClientInformationFull } from "@modelcontextprotocol/sdk/shared/auth.js";
import {
  InvalidGrantError,
  InvalidTokenError,
  InvalidRequestError,
} from "@modelcontextprotocol/sdk/server/auth/errors.js";
import {
  mcpAuthRouter,
  createOAuthMetadata,
} from "@modelcontextprotocol/sdk/server/auth/router.js";
import { hash, token, tx } from "./db.js";
import { csrf, escape, page, session } from "./web.js";
import { metadata, validRedirect } from "./cimd.js";
import type { Config } from "./config.js";
export function oauth(app: Express, pool: pg.Pool, config: Config) {
  const resource = new URL(config.PUBLIC_URL + "/mcp");
  const cache = new Map<
    string,
    { expires: number; client: OAuthClientInformationFull }
  >();
  const name = (c: OAuthClientInformationFull) =>
    c.client_name ||
    (c.client_id.startsWith("https:")
      ? new URL(c.client_id).host
      : c.client_id);
  const checkResource = (r?: URL) => {
    if (r && r.href !== resource.href)
      throw new InvalidRequestError("Invalid resource");
  };
  async function issue(
    db: pg.PoolClient,
    row: { workspace_id: string; bot_id: string },
  ) {
    const access = token(),
      refresh = token();
    await db.query(
      "INSERT INTO oauth_tokens VALUES($1,$3,$4,'access',$5,now()+interval '1 hour'),($2,$3,$4,'refresh',$5,now()+interval '30 days')",
      [
        hash(access),
        hash(refresh),
        row.workspace_id,
        row.bot_id,
        resource.href,
      ],
    );
    return {
      access_token: access,
      refresh_token: refresh,
      token_type: "Bearer",
      expires_in: 3600,
    };
  }
  const provider: OAuthServerProvider = {
    clientsStore: {
      async getClient(id) {
        const row = (
          await pool.query(
            "SELECT metadata FROM oauth_clients WHERE client_id=$1",
            [id],
          )
        ).rows[0];
        if (row) return row.metadata;
        if (!id.startsWith("https://")) return;
        const old = cache.get(id);
        if (old && old.expires > Date.now()) return old.client;
        const client = await metadata(id);
        if (client) {
          if (cache.size >= 256) cache.clear();
          cache.set(id, { client, expires: Date.now() + 300000 });
        }
        return client;
      },
      async registerClient(c) {
        if (
          !c.redirect_uris.length ||
          !c.redirect_uris.every(validRedirect) ||
          !["none", "client_secret_post"].includes(
            c.token_endpoint_auth_method ?? "client_secret_post",
          )
        )
          throw new InvalidRequestError(
            "Unsupported authentication method or redirect URI",
          );
        const client = {
          ...c,
          token_endpoint_auth_method:
            c.token_endpoint_auth_method ?? "client_secret_post",
          client_id: token(),
          client_id_issued_at: Math.floor(Date.now() / 1000),
        };
        await pool.query("INSERT INTO oauth_clients VALUES($1,$2)", [
          client.client_id,
          JSON.stringify(client),
        ]);
        return client;
      },
    },
    async authorize(client, params, res) {
      if (
        !client.redirect_uris.includes(params.redirectUri) ||
        !/^[A-Za-z0-9_-]{43}$/.test(params.codeChallenge)
      )
        throw new InvalidRequestError("Invalid redirect or PKCE challenge");
      checkResource(params.resource);
      const s = await session(pool, res.req);
      if (!s) {
        const query = new URLSearchParams({
          client_id: client.client_id,
          redirect_uri: params.redirectUri,
          response_type: "code",
          code_challenge: params.codeChallenge,
          code_challenge_method: "S256",
          ...(params.state === undefined ? {} : { state: params.state }),
          ...(params.resource ? { resource: params.resource.href } : {}),
          ...(params.scopes?.length ? { scope: params.scopes.join(" ") } : {}),
        });
        res.redirect(
          "/login?return=" + encodeURIComponent("/authorize?" + query),
        );
        return;
      }
      const id = token();
      await pool.query(
        "INSERT INTO consents VALUES($1,$2,$3,$4,now()+interval '10 minutes')",
        [hash(id), s.workspace_id, client.client_id, JSON.stringify(params)],
      );
      res.set(
        "Content-Security-Policy",
        "default-src 'none'; style-src 'self'; script-src 'self'; form-action 'self' " +
          new URL(params.redirectUri).origin +
          "; frame-ancestors 'none'; base-uri 'none'",
      );
      res.send(
        page(
          "<h1>Allow " +
            escape(name(client)) +
            ' to read and update your SIMA board?</h1><form method="post" action="/consent"><input type="hidden" name="csrf" value="' +
            escape(s.csrf) +
            '"><input type="hidden" name="id" value="' +
            id +
            '"><button name="decision" value="approve">Approve</button><button name="decision" value="deny">Deny</button></form>',
        ),
      );
    },
    async challengeForAuthorizationCode(client, code) {
      const row = (
        await pool.query(
          "SELECT c.challenge FROM oauth_codes c JOIN bots b ON b.id=c.bot_id AND b.workspace_id=c.workspace_id WHERE c.hash=$1 AND b.client_id=$2 AND NOT b.removed AND c.expires_at>now()",
          [hash(code), client.client_id],
        )
      ).rows[0];
      if (!row) throw new InvalidGrantError("Invalid code");
      return row.challenge;
    },
    async exchangeAuthorizationCode(client, code, _verifier, redirect, r) {
      checkResource(r);
      return tx(pool, async (db) => {
        await db.query(
          "SELECT b.id FROM bots b JOIN oauth_codes c ON c.workspace_id=b.workspace_id AND c.bot_id=b.id WHERE c.hash=$1 AND b.client_id=$2 FOR UPDATE OF b",
          [hash(code), client.client_id],
        );
        const row = (
          await db.query(
            "DELETE FROM oauth_codes c USING bots b WHERE c.hash=$1 AND b.id=c.bot_id AND b.workspace_id=c.workspace_id AND b.client_id=$2 AND NOT b.removed AND c.expires_at>now() AND c.redirect_uri=$3 RETURNING c.*",
            [hash(code), client.client_id, redirect],
          )
        ).rows[0];
        if (!row) throw new InvalidGrantError("Invalid code");
        if (row.resource && r && row.resource !== r.href)
          throw new InvalidGrantError("Invalid resource");
        return issue(db, row);
      });
    },
    async exchangeRefreshToken(client, refresh, _scopes, r) {
      checkResource(r);
      return tx(pool, async (db) => {
        await db.query(
          "SELECT b.id FROM bots b JOIN oauth_tokens t ON t.workspace_id=b.workspace_id AND t.bot_id=b.id WHERE t.hash=$1 AND b.client_id=$2 FOR UPDATE OF b",
          [hash(refresh), client.client_id],
        );
        const row = (
          await db.query(
            "DELETE FROM oauth_tokens t USING bots b WHERE t.hash=$1 AND t.kind='refresh' AND t.expires_at>now() AND b.id=t.bot_id AND b.workspace_id=t.workspace_id AND b.client_id=$2 AND NOT b.removed RETURNING t.*",
            [hash(refresh), client.client_id],
          )
        ).rows[0];
        if (!row) throw new InvalidGrantError("Invalid refresh token");
        return issue(db, row);
      });
    },
    async verifyAccessToken(raw) {
      const row = (
        await pool.query(
          "SELECT t.*,b.client_id,b.name FROM oauth_tokens t JOIN bots b ON b.id=t.bot_id AND b.workspace_id=t.workspace_id WHERE t.hash=$1 AND t.kind='access' AND t.expires_at>now() AND NOT b.removed",
          [hash(raw)],
        )
      ).rows[0];
      if (!row) throw new InvalidTokenError("Invalid token");
      return {
        token: raw,
        clientId: row.client_id,
        scopes: [],
        expiresAt: Math.floor(row.expires_at.getTime() / 1000),
        resource: new URL(row.resource),
        extra: {
          workspace_id: row.workspace_id,
          bot_id: row.bot_id,
          name: row.name,
        },
      };
    },
    async revokeToken(client, request) {
      await pool.query(
        "DELETE FROM oauth_tokens t USING bots b WHERE t.hash=$1 AND b.id=t.bot_id AND b.workspace_id=t.workspace_id AND b.client_id=$2",
        [hash(request.token), client.client_id],
      );
    },
  };
  app.post("/consent", async (req, res) => {
    const s = await session(pool, req);
    if (!s || !csrf(req, s, config)) {
      res.sendStatus(403);
      return;
    }
    if (
      typeof req.body.id !== "string" ||
      !["approve", "deny"].includes(req.body.decision)
    ) {
      res.sendStatus(400);
      return;
    }
    const row = (
      await pool.query(
        "DELETE FROM consents WHERE hash=$1 AND workspace_id=$2 AND expires_at>now() RETURNING *",
        [hash(req.body.id), s.workspace_id],
      )
    ).rows[0];
    if (!row) {
      res.sendStatus(400);
      return;
    }
    const params = row.params as AuthorizationParams;
    const client = await provider.clientsStore.getClient(row.client_id);
    if (!client || !client.redirect_uris.includes(params.redirectUri)) {
      res.sendStatus(400);
      return;
    }
    const url = new URL(params.redirectUri);
    if (params.state) url.searchParams.set("state", params.state);
    if (req.body.decision === "deny")
      url.searchParams.set("error", "access_denied");
    else {
      const code = token();
      await tx(pool, async (db) => {
        const bot = (
          await db.query(
            "INSERT INTO bots(workspace_id,client_id,name) VALUES($1,$2,$3) ON CONFLICT(workspace_id,client_id) DO UPDATE SET removed=false,name=excluded.name RETURNING id",
            [s.workspace_id, client.client_id, name(client)],
          )
        ).rows[0];
        await db.query(
          "INSERT INTO oauth_codes VALUES($1,$2,$3,$4,$5,$6,now()+interval '10 minutes')",
          [
            hash(code),
            s.workspace_id,
            bot.id,
            params.codeChallenge,
            params.redirectUri,
            params.resource ?? null,
          ],
        );
      });
      url.searchParams.set("code", code);
    }
    res.redirect(303, url.href);
  });
  const opts = {
    provider,
    issuerUrl: new URL(config.PUBLIC_URL),
    resourceServerUrl: resource,
  };
  app.get("/.well-known/oauth-authorization-server", (_req, res) =>
    res.set("Access-Control-Allow-Origin", "*").json({
      ...createOAuthMetadata(opts),
      revocation_endpoint_auth_methods_supported: [
        "none",
        "client_secret_post",
      ],
      client_id_metadata_document_supported: true,
    }),
  );
  // The SDK permits variable loopback ports; SIMA requires exact registered URIs.
  app.all("/authorize", async (req, res, next) => {
    const params = req.method === "POST" ? req.body : req.query;
    if (typeof params.client_id !== "string") {
      next();
      return;
    }
    const client = await provider.clientsStore.getClient(params.client_id);
    if (
      client &&
      params.redirect_uri !== undefined &&
      !client.redirect_uris.includes(params.redirect_uri)
    ) {
      res.status(400).json({ error: "invalid_request" });
      return;
    }
    next();
  });
  app.use(mcpAuthRouter(opts));
  return provider;
}
