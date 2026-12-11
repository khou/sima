import { createHmac, randomUUID } from "node:crypto";
import type pg from "pg";
import { AsyncLocalStorage } from "node:async_hooks";
import { logInfo } from "./log.js";
import { rateLimit } from "express-rate-limit";
import type { Express, Request, Response, NextFunction } from "express";
import {
  OAuthServerProvider,
  AuthorizationParams,
} from "@modelcontextprotocol/sdk/server/auth/provider.js";
import { OAuthClientInformationFull } from "@modelcontextprotocol/sdk/shared/auth.js";
import {
  InvalidGrantError,
  InvalidTokenError,
  InvalidRequestError,
  TooManyRequestsError,
} from "@modelcontextprotocol/sdk/server/auth/errors.js";
import {
  mcpAuthRouter,
  createOAuthMetadata,
} from "@modelcontextprotocol/sdk/server/auth/router.js";
import { hash, token, tx, notifyBoard } from "./db.js";
import { csrf, escape, session } from "./web.js";
import { metadata, validRedirect } from "./cimd.js";
import { AssertionError, clientAssertions, signingAlgorithms } from "./client-assertion.js";
import { consentPage } from "./consent-page.js";
import type { Config } from "./config.js";
let activeMetadata = 0;
const tokenContext = new AsyncLocalStorage<{ req: Request; res: Response }>();
export function oauth(app: Express, pool: pg.Pool, config: Config) {
  const issued = (grant_type: string, client_id: string, bot_id: string) => {
    const ctx = tokenContext.getStore();
    logInfo("token_issued", { route: "/token", grant_type, client_id: client_id.slice(0, 6), bot_id }, ctx?.req, ctx?.res);
  };
  const reason = (value: string) => {
    const ctx = tokenContext.getStore();
    if (ctx) ctx.res.locals.token_reason = value;
  };
  const resource = new URL(config.PUBLIC_URL + "/mcp");
  const inflight = new Map<string, ReturnType<typeof metadata>>();
  const cache = new Map<
    string,
    { expires: number; client: Awaited<ReturnType<typeof metadata>> }
  >();
  const name = (c: OAuthClientInformationFull) =>
    c.client_name ||
    (c.client_id.startsWith("https:")
      ? new URL(c.client_id).host
      : c.client_id);
  const checkResource = (r?: URL) => {
    if (r && r.href !== resource.href) {
      reason("resource_mismatch");
      throw new InvalidRequestError("Invalid resource");
    }
  };
  async function issue(
    db: pg.PoolClient,
    row: {
      workspace_id: string;
      bot_id: string;
      grant_id?: string;
      grant_expires_at?: Date;
    },
  ) {
    const grantExpiry =
      row.grant_expires_at ?? new Date(Date.now() + 90 * 86400000);
    const access = token(),
      refresh = token();
    await db.query(
      "INSERT INTO oauth_tokens(hash,workspace_id,bot_id,kind,resource,expires_at,grant_id,grant_expires_at) VALUES($1,$3,$4,'access',$5,least(now()+interval '1 hour',$7),$6,$7),($2,$3,$4,'refresh',$5,least(now()+interval '30 days',$7),$6,$7)",
      [
        hash(access),
        hash(refresh),
        row.workspace_id,
        row.bot_id,
        resource.href,
        row.grant_id ?? randomUUID(),
        grantExpiry,
      ],
    );
    return {
      access_token: access,
      refresh_token: refresh,
      token_type: "Bearer",
      expires_in: Math.max(
        0,
        Math.min(3600, Math.floor((grantExpiry.getTime() - Date.now()) / 1000)),
      ),
    };
  }
  // Pin the client lookup for the SDK, including a failed lookup. A cache refresh
  // must not change the authentication method after the assertion check.
  const requestClient = new AsyncLocalStorage<{ id: string; client: OAuthClientInformationFull | undefined }>();
  const provider: OAuthServerProvider = {
    clientsStore: {
      async getClient(id) {
        const selected = requestClient.getStore();
        if (selected?.id === id) return selected.client;
        if (id.length > 512) return;
        const row = (
          await pool.query(
            "SELECT metadata FROM oauth_clients WHERE client_id=$1",
            [id],
          )
        ).rows[0];
        if (row) return row.metadata;
        if (!id.startsWith("https://")) return;
        const old = cache.get(id);
        if (old && old.expires > Date.now()) {
          cache.delete(id);
          cache.set(id, old);
          return old.client;
        }
        const running = inflight.get(id);
        if (running) return running;
        if (activeMetadata >= 16) return;
        activeMetadata++;
        const pending = metadata(id);
        inflight.set(id, pending);
        cache.delete(id);
        const client = await pending.finally(() => {
          activeMetadata--;
          inflight.delete(id);
        });
        cache.set(id, {
          client,
          expires: Date.now() + (client ? 300000 : 60000),
        });
        while (cache.size > 256) cache.delete(cache.keys().next().value!);
        return client;
      },
      async registerClient(c) {
        if (
          !c.redirect_uris.length ||
          c.redirect_uris.length > 5 ||
          (c.client_name !== undefined &&
            (!c.client_name.trim() ||
              c.client_name.length > 100 ||
              c.client_name.includes("\0"))) ||
          !c.redirect_uris.every(validRedirect) ||
          !["none", "client_secret_post"].includes(
            c.token_endpoint_auth_method ?? "client_secret_post",
          )
        )
          throw new InvalidRequestError(
            "Unsupported authentication method or redirect URI",
          );
        const client = {
          client_name: c.client_name?.trim(),
          redirect_uris: c.redirect_uris,
          grant_types: c.grant_types,
          response_types: c.response_types,
          client_secret: c.client_secret,
          client_secret_expires_at: c.client_secret_expires_at,
          token_endpoint_auth_method:
            c.token_endpoint_auth_method ?? "client_secret_post",
          client_id: token(),
          client_id_issued_at: Math.floor(Date.now() / 1000),
        };
        await pool.query(
          "INSERT INTO oauth_clients(client_id,metadata) VALUES($1,$2)",
          [
            client.client_id,
            JSON.stringify({
              ...client,
              client_secret: client.client_secret && hash(client.client_secret),
            }),
          ],
        );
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
      const s = await session(pool, res.req, config);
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
      await tx(pool, async (db) => {
        await db.query("SELECT id FROM workspaces WHERE id=$1 FOR UPDATE", [s.workspace_id]);
        await db.query("DELETE FROM consents WHERE workspace_id=$1 AND expires_at<=now()", [s.workspace_id]);
        await db.query("DELETE FROM consents WHERE workspace_id=$1 AND hash IN (SELECT hash FROM consents WHERE workspace_id=$1 ORDER BY expires_at DESC,hash DESC OFFSET 19)", [s.workspace_id]);
        await db.query(
          "INSERT INTO consents VALUES($1,$2,$3,$4,now()+interval '10 minutes')",
          [hash(id), s.workspace_id, client.client_id, JSON.stringify(params)],
        );
      });
      logInfo("authorize_consent_shown", {
        route: "/authorize", client_host: client.client_id.startsWith("https:") ? new URL(client.client_id).host : "dcr",
        redirect_origin: new URL(params.redirectUri).origin,
      }, res.req, res);
      res.send(
        consentPage(
          '<p class="eyebrow">sima · Bot connection</p><h1>Connect ' +
            escape(name(client)) +
            ' to your sima board?</h1><p>It can read and update your board cards.</p><p class="note">Client id: ' +
            escape(
              client.client_id.startsWith("https:")
                ? new URL(client.client_id).host
                : "registered dynamically, unverified",
            ) +
            '</p><p class="note">Redirect origin: ' +
            escape(new URL(params.redirectUri).origin) +
            '</p><form method="post" action="/consent"><input type="hidden" name="csrf" value="' +
            escape(s.csrf) +
            '"><input type="hidden" name="id" value="' +
            id +
            '"><button class="primary" name="decision" value="approve">Approve</button><button class="secondary" name="decision" value="deny">Deny</button></form>',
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
      if (!row) { reason("code_not_found"); throw new InvalidGrantError("Invalid code"); }
      return row.challenge;
    },
    async exchangeAuthorizationCode(client, code, _verifier, redirect, r) {
      checkResource(r);
      const result = await tx(pool, async (db) => {
        const locked = await db.query(
          "SELECT b.id,c.redirect_uri FROM bots b JOIN oauth_codes c ON c.workspace_id=b.workspace_id AND c.bot_id=b.id WHERE c.hash=$1 AND b.client_id=$2 FOR UPDATE OF b",
          [hash(code), client.client_id],
        );
        const row = (
          await db.query(
            "DELETE FROM oauth_codes c USING bots b WHERE c.hash=$1 AND b.id=c.bot_id AND b.workspace_id=c.workspace_id AND b.client_id=$2 AND NOT b.removed AND c.expires_at>now() AND c.redirect_uri=$3 RETURNING c.*",
            [hash(code), client.client_id, redirect],
          )
        ).rows[0];
        if (!row) { reason(locked.rows[0] && locked.rows[0].redirect_uri !== redirect ? "redirect_mismatch" : "code_not_found"); throw new InvalidGrantError("Invalid code"); }
        if (row.resource && r && row.resource !== r.href) {
          reason("resource_mismatch");
          throw new InvalidGrantError("Invalid resource");
        }
        return { tokens: await issue(db, row), bot_id: row.bot_id };
      });
      issued("authorization_code", client.client_id, result.bot_id);
      return result.tokens;
    },
    async exchangeRefreshToken(client, refresh, _scopes, r) {
      checkResource(r);
      const result = await tx(pool, async (db) => {
        await db.query(
          "SELECT b.id FROM bots b JOIN oauth_tokens t ON t.workspace_id=b.workspace_id AND t.bot_id=b.id WHERE t.hash=$1 AND b.client_id=$2 FOR UPDATE OF b",
          [hash(refresh), client.client_id],
        );
        const row = (
          await db.query(
            "SELECT t.* FROM oauth_tokens t JOIN bots b ON b.id=t.bot_id AND b.workspace_id=t.workspace_id WHERE t.hash=$1 AND t.kind='refresh' AND t.grant_expires_at>clock_timestamp() AND b.client_id=$2 AND NOT b.removed",
            [hash(refresh), client.client_id],
          )
        ).rows[0];
        if (!row) return;
        if (row.used) {
          await db.query("DELETE FROM oauth_tokens WHERE grant_id=$1", [
            row.grant_id,
          ]);
          return;
        }
        if (row.expires_at <= new Date()) return;
        await db.query("UPDATE oauth_tokens SET used=true WHERE hash=$1", [
          hash(refresh),
        ]);
        return { tokens: await issue(db, row), bot_id: row.bot_id };
      });
      if (!result) { reason("invalid_refresh_token"); throw new InvalidGrantError("Invalid refresh token"); }
      issued("refresh_token", client.client_id, result.bot_id);
      return result.tokens;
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
      await tx(pool, async (db) => {
        await db.query(
          "SELECT b.id FROM bots b JOIN oauth_tokens t ON t.bot_id=b.id AND t.workspace_id=b.workspace_id WHERE t.hash=$1 AND b.client_id=$2 FOR UPDATE OF b",
          [hash(request.token), client.client_id],
        );
        await db.query(
          "DELETE FROM oauth_tokens WHERE grant_id IN (SELECT t.grant_id FROM oauth_tokens t JOIN bots b ON b.id=t.bot_id AND b.workspace_id=t.workspace_id WHERE t.hash=$1 AND b.client_id=$2)",
          [hash(request.token), client.client_id],
        );
      });
    },
  };
  const opts = {
    provider,
    issuerUrl: new URL(config.PUBLIC_URL),
    resourceServerUrl: resource,
    // Keep the SDK's limits, but apply them before metadata/JWKS lookup and
    // signature verification rather than after those operations.
    tokenOptions: { rateLimit: false as const },
    revocationOptions: { rateLimit: false as const },
  };
  const asMetadata = createOAuthMetadata(opts);
  const issuer = asMetadata.issuer;
  const withIssuer = (url: URL) => {
    url.searchParams.set("iss", issuer);
    return url.href;
  };
  app.post("/consent", async (req, res) => {
    const s = await session(pool, req, config);
    const fail = (status: number, reason: string) => {
      res.locals.oauth_reason = reason;
      res.sendStatus(status);
    };
    if (!s) return fail(403, "no_session");
    if (!csrf(req, s, config)) return fail(403, "csrf_failed");
    if (typeof req.body?.id !== "string") return fail(400, "bad_consent_id");
    if (!["approve", "deny"].includes(req.body?.decision))
      return fail(400, "bad_decision");

    const code = createHmac("sha256", config.SIMA_COOKIE_KEY).update("consent-code:" + req.body.id).digest("base64url");
    const key = [hash(req.body.id), s.workspace_id];
    const sql = "SELECT * FROM consents WHERE hash=$1 AND workspace_id=$2 AND expires_at>now()";
    const initial = (await pool.query(sql, key)).rows[0];
    if (!initial) return fail(400, "consent_not_found");
    const client = initial.params.approved === true
      ? undefined
      : await provider.clientsStore.getClient(initial.client_id);
    const result = await tx(pool, async (db) => {
      await db.query("SELECT id FROM workspaces WHERE id=$1 FOR UPDATE", [s.workspace_id]);
      const row = (await db.query(sql + " FOR UPDATE", key)).rows[0];
      if (!row) return { reason: "consent_not_found" };
      if (row.params.approved === true) {
        if (req.body.decision !== "approve") return { reason: "consent_already_approved" };
        const existing = (await db.query(
          "SELECT c.redirect_uri,b.id,b.name FROM oauth_codes c JOIN bots b ON b.id=c.bot_id AND b.workspace_id=c.workspace_id WHERE c.hash=$1 AND c.workspace_id=$2 AND b.client_id=$3 AND NOT b.removed AND c.expires_at>now()",
          [hash(code), s.workspace_id, row.client_id],
        )).rows[0];
        if (!existing) return { approved: true };
        const url = new URL(existing.redirect_uri);
        if (row.params.state !== undefined) url.searchParams.set("state", row.params.state);
        url.searchParams.set("code", code);
        return { location: withIssuer(url), name: existing.name, event: "consent_approved_repeat", client_id: row.client_id, bot_id: existing.id };
      }
      const params = row.params as AuthorizationParams;
      if (!client) return { reason: "client_not_found" };
      if (!client.redirect_uris.includes(params.redirectUri))
        return { reason: "redirect_not_registered" };
      const url = new URL(params.redirectUri);
      if (params.state !== undefined) url.searchParams.set("state", params.state);
      if (req.body.decision === "deny") {
        await db.query("DELETE FROM consents WHERE hash=$1 AND workspace_id=$2", key);
        url.searchParams.set("error", "access_denied");
        return { location: withIssuer(url), name: name(client), event: "consent_denied", client_id: client.client_id, bot_id: null };
      } else {
        const bot = (
          await db.query(
            "INSERT INTO bots(workspace_id,client_id,name) VALUES($1,$2,$3) ON CONFLICT(workspace_id,client_id) DO UPDATE SET removed=false,name=excluded.name RETURNING id",
            [s.workspace_id, client.client_id, name(client)],
          )
        ).rows[0];
        await notifyBoard(db, s.workspace_id);
        await db.query(
          "INSERT INTO oauth_codes VALUES($1,$2,$3,$4,$5,$6,now()+interval '10 minutes')",
          [hash(code), s.workspace_id, bot.id, params.codeChallenge, params.redirectUri, params.resource ?? null],
        );
        // Keep a bounded receipt for the code lifetime, without storing the raw code.
        await db.query(
          "UPDATE consents SET params=$3,expires_at=now()+interval '10 minutes' WHERE hash=$1 AND workspace_id=$2",
          [...key, JSON.stringify({ approved: true, state: params.state })],
        );
        url.searchParams.set("code", code);
        return { location: withIssuer(url), name: name(client), event: "consent_approved", client_id: client.client_id, bot_id: bot.id };
      }
    });
    if (result.reason) return fail(400, result.reason);
    if (result.approved) {
      res.send(consentPage('<p class="eyebrow">sima · Bot connection</p><h1>Connection already approved</h1><p>Return to your bot to continue. If it did not connect, try connecting again from your bot.</p>'));
      return;
    }
    const location = escape(result.location!);
    const title = "Returning to " + escape(result.name) + "…";
    logInfo(result.event!, {
      client_id: result.client_id!.slice(0, 6), bot_id: result.bot_id,
      redirect_origin: new URL(result.location!).origin,
    }, req, res);
    res.send(consentPage(
      '<p class="eyebrow">sima · Bot connection</p><h1>' + title + '</h1><p>' +
      (result.event === "consent_denied" ? "Connection denied" : "Connection approved") +
      '.</p><a class="primary" href="' + location + '">Continue</a>',
      '<meta http-equiv="refresh" content="0;url=' + location + '">', title,
    ));
  });

  app.get("/.well-known/oauth-authorization-server", (_req, res) =>
    res.set("Access-Control-Allow-Origin", "*").json({
      ...asMetadata,
      token_endpoint_auth_methods_supported: [
        "client_secret_post", "none", "private_key_jwt",
      ],
      token_endpoint_auth_signing_alg_values_supported: signingAlgorithms,
      authorization_response_iss_parameter_supported: true,
      revocation_endpoint_auth_methods_supported: [
        "none",
        "client_secret_post",
        "private_key_jwt",
      ],
      client_id_metadata_document_supported: true,
    }),
  );
  // The SDK permits variable loopback ports; SIMA requires exact registered URIs.
  app.all("/authorize", async (req, res, next) => {
    const params = (req.method === "POST" ? req.body : req.query) ?? {};
    if (typeof params.client_id !== "string") {
      res.locals.oauth_reason = "bad_client_id";
      next();
      return;
    }
    const client = await provider.clientsStore.getClient(params.client_id);
    if (!client) res.locals.oauth_reason = "client_not_found";
    if (
      client &&
      params.redirect_uri !== undefined &&
      !client.redirect_uris.includes(params.redirect_uri)
    ) {
      res.locals.oauth_reason = "redirect_not_registered";
      res.status(400).json({ error: "invalid_request" });
      return;
    }
    if (client) {
      const redirect = res.redirect.bind(res);
      const registered = typeof params.redirect_uri === "string"
        ? params.redirect_uri : client.redirect_uris.length === 1 ? client.redirect_uris[0] : undefined;
      const callback = (target: string) => {
        if (!registered || !URL.canParse(target)) return target;
        const url = new URL(target);
        const expected = new URL(registered);
        // SDK error redirects set these response parameters; all other query
        // parameters must be identical to the registered callback.
        const responseParams = ["error", "error_description", "error_uri", "state", "code", "iss"];
        for (const field of responseParams) {
          expected.searchParams.delete(field);
        }
        const base = new URL(url);
        for (const field of responseParams) base.searchParams.delete(field);
        return base.href === expected.href ? withIssuer(url) : target;
      };
      res.redirect = ((statusOrUrl: number | string, url?: string) =>
        typeof statusOrUrl === "number"
          ? redirect(statusOrUrl, callback(url!))
          : redirect(callback(statusOrUrl))) as typeof res.redirect;
    }
    requestClient.run({ id: params.client_id, client }, next);
  });
  const authenticate = clientAssertions(pool);
  for (const path of ["/token", "/revoke"]) {
    const limit = rateLimit({
      windowMs: 15 * 60 * 1000, max: 50,
      standardHeaders: true, legacyHeaders: false,
      message: new TooManyRequestsError(
        path === "/token"
          ? "You have exceeded the rate limit for token requests"
          : "You have exceeded the rate limit for token revocation requests",
      ).toResponseObject(),
    });
    app.use(path, (req, res, next) => {
      if (req.method !== "POST") return next();
      res.set("Access-Control-Allow-Origin", "*");
      return limit(req, res, next);
    });
  }
  // Match the SDK's router mount paths as well as the canonical endpoint paths.
  app.use(["/token", "/revoke"], async (req, res, next) => {
    if (req.method !== "POST") return next();
    try {
      const body = req.body ?? {};
      const client = await authenticate(body, async id => provider.clientsStore.getClient(id),
        req.baseUrl.toLowerCase() === "/revoke"
          ? asMetadata.revocation_endpoint! : asMetadata.token_endpoint, issuer);
      if (typeof body.client_id === "string") {
        requestClient.run({ id: body.client_id, client }, next);
      } else next();
    } catch (err) {
      if (!(err instanceof AssertionError)) return next(err);
      reason(err.message);
      res.locals.token_reason = err.message;
      res.status(401).json({ error: "invalid_client", error_description: "Client authentication failed" });
    }
  });
  // The SDK compares secrets directly; compare their digests instead.
  app.use(["/token", "/revoke"], (req, _res, next) => {
    if (req.method === "POST" && typeof req.body?.client_secret === "string")
      req.body.client_secret = hash(req.body.client_secret);
    next();
  });
  app.use(mcpAuthRouter(opts));
  return provider;
}

const oauthErrors = new Set([
  "invalid_request", "invalid_client", "invalid_grant", "unauthorized_client",
  "unsupported_grant_type", "invalid_scope", "server_error", "temporarily_unavailable",
  "too_many_requests", "invalid_token", "access_denied", "method_not_allowed",
  "unsupported_response_type", "unsupported_token_type", "invalid_client_metadata",
  "insufficient_scope", "invalid_target",
]);

export function tokenLogging(req: Request, res: Response, next: NextFunction) {
  const route = (req.baseUrl || req.path).toLowerCase().replace(/\/$/, "");
  const send = res.send.bind(res);
  res.send = (body?: unknown) => {
    if (res.statusCode >= 400) {
      let payload: { error?: string; error_description?: string } = {};
      try { if (typeof body === "string") payload = JSON.parse(body); } catch {}
      const error = payload?.error;
      logInfo("token_error", {
        route,
        error: typeof error === "string" && oauthErrors.has(error)
          ? error : res.statusCode === 400 || res.statusCode === 413 ? "invalid_request" : "server_error",
        reason: res.locals.token_reason ?? (payload?.error_description === "code_verifier does not match the challenge" ? "pkce_mismatch" : undefined),
      }, req, res);
    }
    return send(body);
  };
  tokenContext.run({ req, res }, next);
}
