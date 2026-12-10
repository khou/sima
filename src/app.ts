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
  app.set("trust proxy", 1);
  app.use((_req, res, next) => {
    if (config.PUBLIC_URL.startsWith("https:"))
      res.set("Strict-Transport-Security", "max-age=31536000");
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
      res.status(400).json({ error: "bad request" });
      return;
    }
    next();
  });
  app.get("/healthz", async (_req, res) => {
    try {
      await pool.query("SELECT 1");
      res.send("ok");
    } catch {
      res.sendStatus(503);
    }
  });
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
      const status = (err as { status?: number })?.status;
      if (status === 400 || status === 413) {
        res.status(status).json({
          error: status === 400 ? "bad request" : "payload too large",
        });
        return;
      }
      console.error(
        "Request failed",
        err instanceof Error ? err.name : "unknown",
      );
      if (!res.headersSent) res.status(500).json({ error: "internal error" });
    },
  );
  return app;
}
