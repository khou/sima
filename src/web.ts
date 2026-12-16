import { rateLimit } from "express-rate-limit";
import { pushAnswer, registerPush } from "./push.js";
import { logo, themeHead, settingsButtonHtml, settingsPanelHtml } from "./theme.js";
import { createHmac, timingSafeEqual } from "node:crypto";
import { logFailure } from "./log.js";
import type { Request } from "express";
import type pg from "pg";
import { hash, token, tx } from "./db.js";
import type { Config } from "./config.js";
export const escape = (s: unknown) =>
  String(s ?? "").replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ]!,
  );
export const page = (body: string, landing: boolean | "board" = false, theme?: { themeVersion: string; mode: string }) =>
  '<!doctype html><html lang="en"' + (landing === "board" ? "" : ' data-theme-fixed="glass"') +
  (theme ? ' data-board-mode="' + escape(theme.mode) + '"' : "") +
  '><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>sima</title>' + themeHead + '<link rel="stylesheet" href="/style.css">' +
  (landing === "board" ? '<link rel="stylesheet" href="/avatar-colors.css">' : "") +
  (theme ? '<link rel="stylesheet" href="/board-theme.css?v=' + escape(theme.themeVersion) + '">' : "") +
  "</head><body" +
  (landing === "board" ? ' class="board"' : landing ? ' class="landing"' : "") +
  ">" +
  (landing ? "" : '<header><div class="brand">' + logo + '<span>sima</span></div>' + settingsButtonHtml + "</header>") +
  body +
  (landing === "board" ? "" : settingsPanelHtml()) +
  "</body></html>";
const cookieName = (config: Config, name: string) =>
  (config.PUBLIC_URL.startsWith("https:") ? "__Host-" : "") + name;
const cookieValue = (req: Request, config: Config, name: string) => {
  const value = req.cookies?.[cookieName(config, name)];
  return typeof value === "string" && !value.includes("\0") ? value : "";
};
export async function session(pool: pg.Pool, req: Request, config: Config) {
  return (
    await pool.query(
      "SELECT w.id AS workspace_id,u.login,s.csrf FROM web_sessions s JOIN users u ON u.id=s.user_id JOIN workspaces w ON w.user_id=u.id WHERE s.token_hash=$1 AND s.expires_at>now()",
      [hash(cookieValue(req, config, "session"))],
    )
  ).rows[0];
}
export function csrf(req: Request, s: { csrf: string }, config: Config) {
  return (
    req.get("origin") === new URL(config.PUBLIC_URL).origin &&
    (req.get("x-csrf-token") ??
      (req.is("application/x-www-form-urlencoded")
        ? req.body?.csrf
        : undefined)) === s.csrf
  );
}
export function github(
  config: Config,
  fetcher = fetch,
  base = "https://github.com",
  api = "https://api.github.com",
) {
  async function json(r: globalThis.Response) {
    if (!r.ok || !r.body) throw new Error("GitHub sign-in failed");
    const reader = r.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > 65536) {
        await reader.cancel();
        throw new Error("GitHub response too large");
      }
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString());
  }
  const callback = config.PUBLIC_URL + "/auth/github/callback";
  return {
    url(state: string) {
      const url = new URL("/login/oauth/authorize", base);
      url.search = new URLSearchParams({
        client_id: config.GITHUB_CLIENT_ID,
        redirect_uri: callback,
        scope: "read:user",
        state,
      }).toString();
      return url.href;
    },
    async user(code: string) {
      const r = await fetcher(base + "/login/oauth/access_token", {
        method: "POST",
        signal: AbortSignal.timeout(10000),
        redirect: "error",
        headers: {
          accept: "application/json",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          client_id: config.GITHUB_CLIENT_ID,
          client_secret: config.GITHUB_CLIENT_SECRET,
          code,
          redirect_uri: callback,
        }),
      });
      const data = await json(r);
      if (!r.ok || typeof data?.access_token !== "string")
        throw new Error("GitHub sign-in failed");
      const u = await fetcher(api + "/user", {
        signal: AbortSignal.timeout(10000),
        redirect: "error",
        headers: {
          authorization: "Bearer " + data.access_token,
          accept: "application/json",
        },
      });
      const user = await json(u);
      if (
        !u.ok ||
        !Number.isSafeInteger(user?.id) ||
        typeof user.login !== "string" ||
        !user.login.trim() ||
        user.login.includes("\0")
      )
        throw new Error("GitHub sign-in failed");
      return { id: user.id as number, login: user.login.trim() as string };
    },
  };
}
export function loginRoutes(
  app: import("express").Express,
  pool: pg.Pool,
  config: Config,
  gh = github(config),
) {
  app.post("/push/register", rateLimit({ windowMs: 60_000, limit: 30 }), async (req, res) => {
    if (!req.is("application/json") || !await registerPush(pool, req.body?.code, req.body?.secret)) {
      res.sendStatus(400);
      return;
    }
    res.status(204).end();
  });
  app.post("/api/questions/:id/answer", (req, res, next) => {
    const question = req.params.id;
    res.once("finish", () => {
      // The board returns JSON or redirects to / only after a successful commit.
      if (res.statusCode === 200 || (res.statusCode === 303 && res.getHeader("location") === "/")) {
        void pushAnswer(pool, res.locals.s.workspace_id, question);
      }
    });
    next();
  });
  const cookie = {
    httpOnly: true,
    path: "/",
    secure: config.PUBLIC_URL.startsWith("https:"),
    sameSite: "lax" as const,
  };
  const sign = (payload: string) => createHmac("sha256", config.SIMA_COOKIE_KEY).update(payload).digest();
  app.get("/login", (req, res) => {
    const path =
      typeof req.query.return === "string" &&
      req.query.return.length <= 1500 &&
      (req.query.return === "/" ||
        req.query.return.startsWith("/authorize?")) &&
      !/[\\\r\n\0]/.test(req.query.return)
        ? req.query.return
        : "/";
    const state = token();
    const payload = Buffer.from(JSON.stringify({ state, return_path: path, expires: Date.now() + 600000 })).toString("base64url");
    res.cookie(cookieName(config, "login_state"), payload + "." + sign(payload).toString("base64url"), {
      ...cookie,
      maxAge: 600000,
    });
    res.redirect(gh.url(state));
  });
  app.get("/auth/github/callback", async (req, res) => {
    const { state, code } = req.query;
    if (
      typeof state !== "string" ||
      typeof code !== "string" ||
      !state.trim() ||
      !code.trim() ||
      /\0/.test(code)
    ) {
      res.status(400).send(page('<main class="error-page"><h1>Bad Request</h1></main>'));
      return;
    }
    const [payload, signature, extra] = cookieValue(req, config, "login_state").split(".");
    let row: { state: string; return_path: string; expires: number } | undefined;
    if (payload && signature && extra === undefined) {
      const actual = Buffer.from(signature, "base64url");
      const expected = sign(payload);
      if (actual.length === expected.length && timingSafeEqual(actual, expected)) {
        try { row = JSON.parse(Buffer.from(payload, "base64url").toString()); } catch {}
      }
    }
    if (!row || row.state !== state || row.expires <= Date.now()) {
      res.status(400).send(page('<main class="error-page"><h1>Bad Request</h1></main>'));
      return;
    }
    res.clearCookie(cookieName(config, "login_state"), cookie);
    const user = await gh.user(code).catch((err: unknown) => {
      logFailure(err, 401, req, res);
      return undefined;
    });
    if (!user) {
      res.status(401).send(page('<main class="error-page"><h1>Unauthorized</h1></main>'));
      return;
    }
    const raw = token();
    await tx(pool, async (db) => {
      const id = (
        await db.query(
          "INSERT INTO users(github_id,login) VALUES($1,$2) ON CONFLICT(github_id) DO UPDATE SET login=excluded.login RETURNING id",
          [String(user.id), user.login],
        )
      ).rows[0].id;
      await db.query(
        "INSERT INTO workspaces(user_id) VALUES($1) ON CONFLICT(user_id) DO NOTHING",
        [id],
      );
      await db.query("DELETE FROM web_sessions WHERE token_hash=$1", [
        hash(cookieValue(req, config, "session")),
      ]);
      await db.query(
        "INSERT INTO web_sessions VALUES($1,$2,$3,now()+interval '7 days')",
        [hash(raw), id, token()],
      );
    });
    res.cookie(cookieName(config, "session"), raw, {
      ...cookie,
      maxAge: 604800000,
    });
    res.redirect(row.return_path);
  });
  app.post("/logout", async (req, res) => {
    const s = await session(pool, req, config);
    if (!s || !csrf(req, s, config)) {
      res.sendStatus(403);
      return;
    }
    await pool.query("DELETE FROM web_sessions WHERE token_hash=$1", [
      hash(cookieValue(req, config, "session")),
    ]);
    res.clearCookie(cookieName(config, "session"), cookie);
    res.redirect(303, "/");
  });
}
