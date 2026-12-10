import express from "express";
import cookieParser from "cookie-parser";
import type pg from "pg";
import type { Config } from "./config.js";
import { github, loginRoutes } from "./web.js";
import { oauth } from "./oauth.js";
import { mountMcp } from "./mcp.js";
import { mountBoard } from "./board.js";
export function createApp(pool: pg.Pool, config: Config, gh = github(config)) {
  const app = express();
  app.disable("x-powered-by");
  app.use((_req, res, next) => {
    res.set({
      "Content-Security-Policy":
        "default-src 'none'; style-src 'self'; script-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
      "X-Frame-Options": "DENY",
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
    });
    next();
  });
  app.use(
    cookieParser(),
    express.json({ limit: "64kb" }),
    express.urlencoded({ extended: false, limit: "64kb" }),
  );
  app.get("/healthz", (_req, res) => res.send("ok"));
  loginRoutes(app, pool, config, gh);
  const provider = oauth(app, pool, config);
  mountMcp(app, pool, provider, config.PUBLIC_URL);
  mountBoard(app, pool, config);
  app.use(
    (
      err: unknown,
      _req: express.Request,
      res: express.Response,
      _next: express.NextFunction,
    ) => {
      console.error(
        "Request failed",
        err instanceof Error ? err.name : "unknown",
      );
      if (!res.headersSent) res.status(500).json({ error: "internal error" });
    },
  );
  return app;
}
