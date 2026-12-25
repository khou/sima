import express from "express";
import { randomUUID } from "node:crypto";
import { rateLimit } from "express-rate-limit";
import { consentCss, consentError } from "./consent-page.js";
import { logFailure } from "./log.js";
import cookieParser from "cookie-parser";
import type pg from "pg";
import type { Config } from "./config.js";
import { github, loginRoutes } from "./web.js";
import { oauth, tokenLogging } from "./oauth.js";
import { mountMcp } from "./mcp.js";
import { BoardEvents } from "./events.js";
import { mountBoard } from "./board.js";
import { defaultLimits, type Limits } from "./limits.js";
export function createApp(pool: pg.Pool, config: Config, gh = github(config), options: { keepaliveMs?: number; limits?: Partial<Limits> } = {}) {
  const limits = { ...defaultLimits(), ...options.limits };
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", 1);
  app.use((_req, res, next) => {
    res.locals.request_id = randomUUID();
    if (config.PUBLIC_URL.startsWith("https:"))
      res.set("Strict-Transport-Security", "max-age=31536000");
    res.set({
      "Content-Security-Policy":
        "default-src 'none'; style-src 'self'; script-src 'self'; img-src 'self'; media-src 'self'; font-src 'self'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
      "X-Frame-Options": "DENY",
      "Permissions-Policy": "microphone=(self)",
      "Cache-Control": "no-store",
      "Referrer-Policy": "same-origin",
      "X-Content-Type-Options": "nosniff",
    });
    next();
  });
  // Render direct OAuth route failures consistently, including parser and SDK errors.
  // Preserve protocol redirects (including OAuth errors sent to validated callbacks).
  app.all(["/consent", "/authorize"], (req, res, next) => {
    const route = req.path.toLowerCase().replace(/\/$/, "");
    res.locals.oauth_route = route;
    const send = res.send.bind(res);
    res.send = (body?: unknown) => {
      if (res.statusCode >= 400) {
        const status = res.statusCode;
        const reason = res.locals.oauth_reason ?? ({
          400: "invalid_request", 403: "forbidden", 404: "not_found",
          405: "method_not_allowed", 413: "payload_too_large", 429: "rate_limited",
        } as Record<number, string>)[status] ?? "internal_error";
        logFailure(res.locals.oauth_error ?? new Error(), status, req, res, route, reason);
        res.type("html");
        return send(consentError());
      }
      return send(body);
    };
    next();
  });
  app.get("/consent.css", (_req, res) => res.type("css").send(consentCss));
  app.use(["/token", "/revoke"], (req, res, next) => {
    if (req.method === "POST") tokenLogging(req, res, next);
    else next();
  });
  const json = express.json({ limit: "64kb" });
  app.use(
    cookieParser(),
    (req, res, next) => (req.path === "/mcp" ? next() : json(req, res, next)),
    express.urlencoded({ extended: false, limit: "64kb" }),
  );
  app.use((req, res, next) => {
    const nul = (value: unknown) => {
      const stack = [value];
      while (stack.length) {
        const v = stack.pop();
        if (typeof v === "string" && v.includes("\0")) return true;
        if (v && typeof v === "object")
          for (const [key, item] of Object.entries(v)) {
            if (key.includes("\0")) return true;
            stack.push(item);
          }
      }
      return false;
    };
    if ((req.path !== "/mcp" && nul(req.body)) || nul(req.query)) {
      res.locals.oauth_reason = "invalid_input";
      res.status(400).json({ error: "bad request" });
      return;
    }
    next();
  });
  app.get("/healthz", async (req, res) => {
    try {
      await pool.query("SELECT 1");
      res.send("ok");
    } catch (err) {
      logFailure(err, 503, req, res);
      res.sendStatus(503);
    }
  });
  // Must run before oauth() mounts its CIMD lookup pre-check.
  app.use(
    ["/login", "/authorize", "/auth/github/callback"],
    rateLimit({ windowMs: 15 * 60 * 1000, limit: 100 }),
  );
  loginRoutes(app, pool, config, gh);
  const provider = oauth(app, pool, config);
  app.all(["/consent", "/authorize"], (_req, res) => res.sendStatus(404));
  const boardEvents = new BoardEvents(config.DATABASE_URL, config.DATABASE_SSL);
  mountMcp(app, pool, provider, config.PUBLIC_URL, limits, boardEvents);
  mountBoard(app, pool, config, boardEvents, { keepaliveMs: options.keepaliveMs, limits });
  app.use(
    (
      err: unknown,
      req: express.Request,
      res: express.Response,
      _next: express.NextFunction,
    ) => {
      const status = (err as { status?: number })?.status;
      const responseStatus = status === 400 || status === 413 ? status : 500;
      if (res.locals.oauth_route && !res.headersSent) {
        res.locals.oauth_error = err;
        if (status === 400) res.locals.oauth_reason = "invalid_body";
        res.sendStatus(responseStatus);
        return;
      }
      const request_id = logFailure(err, responseStatus, req, res, "unmatched");
      if (status === 400 || status === 413) {
        res.status(status).json({
          error: status === 400 ? "bad request" : "payload too large",
        });
        return;
      }
      if (!res.headersSent) res.status(500).json({ error: "internal error", request_id });
    },
  );
  return Object.assign(app, { boardEvents });
}
