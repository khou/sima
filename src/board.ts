import type { Express } from "express";
import type pg from "pg";
import { z } from "zod";
import { csrf, escape as e, page, session } from "./web.js";
import { setup, subject, required } from "./mcp.js";
import { tx, cardLimit } from "./db.js";
import type { Config } from "./config.js";
async function board(pool: pg.Pool, w: string) {
  const cards = (
    await pool.query(
      "SELECT c.*,b.name AS bot_name,q.id AS question_id,q.question,q.options,q.context,q.asked_at FROM cards c LEFT JOIN bots b ON b.workspace_id=c.workspace_id AND b.id=c.bot_id LEFT JOIN questions q ON q.workspace_id=c.workspace_id AND q.card_id=c.id AND q.answered_at IS NULL WHERE c.workspace_id=$1 AND (c.status<>'done' OR c.id IN (SELECT id FROM cards WHERE workspace_id=$1 AND status='done' ORDER BY updated_at DESC,id LIMIT 100)) ORDER BY q.asked_at NULLS LAST,c.created_at",
      [w],
    )
  ).rows;
  const bots = (
    await pool.query(
      "SELECT id,name FROM bots WHERE workspace_id=$1 AND NOT removed ORDER BY name",
      [w],
    )
  ).rows;
  return { cards, bots };
}
export function mountBoard(app: Express, pool: pg.Pool, config: Config) {
  app.get("/", async (req, res) => {
    const s = await session(pool, req, config);
    if (!s) {
      res.send(page('<h1>SIMA</h1><a href="/login">Sign in with GitHub</a>'));
      return;
    }
    const { cards, bots } = await board(pool, s.workspace_id);
    const hidden =
      '<input type="hidden" name="csrf" value="' + e(s.csrf) + '">';
    const form = (action: string, body: string) =>
      '<form method="post" action="' +
      action +
      '">' +
      hidden +
      body +
      "</form>";
    const columns = [
      ["input", "Needs your input"],
      ["todo", "To do"],
      ["progress", "In progress"],
      ["review", "In review"],
      ["done", "Done"],
    ];
    res.send(
      page(
        "<header><h1>SIMA</h1>" +
          form("/logout", "<button>Sign out</button>") +
          "</header>" +
          form(
            "/api/todos",
            '<input name="subject" maxlength="200" required placeholder="New to-do"><button>Add</button>',
          ) +
          "<main>" +
          columns
            .map(
              ([key, label]) =>
                "<section><h2>" +
                label +
                "</h2>" +
                cards
                  .filter((c) => c.status === key)
                  .map(
                    (c) =>
                      "<article><h3>" +
                      e(c.subject) +
                      "</h3><small>Bot: " +
                      e(c.bot_name ?? "Unclaimed") +
                      " · Creator: " +
                      e(c.creator_name) +
                      "</small>" +
                      (c.live_line
                        ? "<p>" +
                          e(c.live_line) +
                          (c.live_line_at
                            ? " <small>updated " +
                              Math.max(
                                0,
                                Math.floor(
                                  (Date.now() - c.live_line_at.getTime()) /
                                    60000,
                                ),
                              ) +
                              "m ago</small>"
                            : "") +
                          "</p>"
                        : "") +
                      (c.question_id
                        ? "<p>" +
                          e(c.question) +
                          "</p><p>" +
                          e(c.context) +
                          "</p>" +
                          form(
                            "/api/questions/" + c.question_id + "/answer",
                            c.options
                              .map(
                                (o: string) =>
                                  '<button name="answer" value="' +
                                  e(o) +
                                  '">' +
                                  e(o) +
                                  "</button>",
                              )
                              .join(""),
                          ) +
                          form(
                            "/api/questions/" + c.question_id + "/answer",
                            '<input name="answer" required maxlength="2000" placeholder="Your answer"><button>Answer</button>',
                          )
                        : "") +
                      (c.question_id
                        ? ""
                        : form(
                            "/api/cards/" + c.id + "/park",
                            "<button>Park</button>",
                          )) +
                      "</article>",
                  )
                  .join("") +
                "</section>",
            )
            .join("") +
          "</main><h2>Connected bots</h2>" +
          bots
            .map((b) =>
              form("/api/bots/" + b.id, e(b.name) + " <button>Remove</button>"),
            )
            .join("") +
          "<h2>Bot setup</h2><pre>" +
          e(setup(config.PUBLIC_URL)) +
          '</pre><script src="/refresh.js"></script>',
      ),
    );
  });
  app.get("/refresh.js", (_req, res) =>
    res
      .type("js")
      .send(
        "setInterval(()=>{if(!document.querySelector('input:focus')&&!Array.from(document.querySelectorAll('input:not([type=hidden])')).some(i=>i.value))location.reload()},15000)",
      ),
  );
  app.get("/style.css", (_req, res) =>
    res
      .type("css")
      .send(
        "body{font:16px system-ui;margin:24px;background:#f5f5f4;color:#222}header{display:flex;align-items:center;justify-content:space-between}main{display:grid;grid-template-columns:repeat(5,minmax(220px,1fr));gap:12px;overflow:auto;margin-top:20px}section{background:#e7e7e5;padding:12px;border-radius:8px}section:first-child{background:#fce5b7}article{background:white;padding:12px;margin:8px 0;border-radius:6px;overflow-wrap:anywhere}h3{margin:0 0 8px}button,input{padding:8px;margin:3px}pre{white-space:pre-wrap}",
      ),
  );
  app.use("/api", async (req, res, next) => {
    const s = await session(pool, req, config);
    if (!s) {
      res.sendStatus(401);
      return;
    }
    if (req.method !== "GET" && !csrf(req, s, config)) {
      res.sendStatus(403);
      return;
    }
    res.locals.s = s;
    next();
  });
  app.get("/api/board", async (_req, res) =>
    res.json({
      ...(await board(pool, res.locals.s.workspace_id)),
      csrf_token: res.locals.s.csrf,
    }),
  );
  const finish = (
    req: import("express").Request,
    res: import("express").Response,
    ok: boolean,
  ) => {
    if (!ok) res.status(404).json({ error: "not found" });
    else if (req.is("application/x-www-form-urlencoded"))
      res.redirect(303, "/");
    else res.json({ ok: true });
  };
  app.post("/api/todos", async (req, res) => {
    const a = subject.safeParse(req.body?.subject);
    if (!a.success) {
      res.sendStatus(400);
      return;
    }
    const s = res.locals.s;
    const ok = await tx(pool, async (db) => {
      await db.query("SELECT id FROM workspaces WHERE id=$1 FOR UPDATE", [
        s.workspace_id,
      ]);
      if (await cardLimit(db, s.workspace_id)) return false;
      await db.query(
        "INSERT INTO cards(workspace_id,kind,subject,status,creator_kind,creator_name) VALUES($1,'todo',$2,'todo','human',$3)",
        [s.workspace_id, a.data, s.login],
      );
      return true;
    });
    if (!ok) {
      res.status(400).json({ error: "card limit reached" });
      return;
    }
    finish(req, res, true);
  });
  app.post("/api/questions/:id/answer", async (req, res) => {
    const a = required(2000).safeParse(req.body?.answer);
    if (!a.success || !z.uuid().safeParse(req.params.id).success) {
      res.sendStatus(400);
      return;
    }
    const w = res.locals.s.workspace_id;
    const ok = await tx(pool, async (db) => {
      await db.query("SELECT id FROM workspaces WHERE id=$1 FOR UPDATE", [w]);
      const q = (
        await db.query(
          "UPDATE questions SET answer=$3,answered_at=now() WHERE workspace_id=$1 AND id=$2 AND answered_at IS NULL RETURNING card_id",
          [w, req.params.id, a.data],
        )
      ).rows[0];
      if (!q) return false;
      await db.query(
        "UPDATE cards SET status='progress',updated_at=now() WHERE workspace_id=$1 AND id=$2 AND status='input'",
        [w, q.card_id],
      );
      return true;
    });
    finish(req, res, ok);
  });
  app.post("/api/cards/:id/park", async (req, res) => {
    if (!z.uuid().safeParse(req.params.id).success) {
      finish(req, res, false);
      return;
    }
    const w = res.locals.s.workspace_id;
    const r = await tx(pool, async (db) => {
      await db.query("SELECT id FROM workspaces WHERE id=$1 FOR UPDATE", [w]);
      if (
        (await cardLimit(db, w)) &&
        (
          await db.query(
            "SELECT id FROM cards WHERE workspace_id=$1 AND id=$2 AND status='done'",
            [w, req.params.id],
          )
        ).rowCount
      )
        return { rowCount: 0 };
      return db.query(
        "UPDATE cards SET status='todo',updated_at=now() WHERE workspace_id=$1 AND id=$2 AND NOT EXISTS (SELECT 1 FROM questions WHERE workspace_id=$1 AND card_id=$2 AND answered_at IS NULL)",
        [w, req.params.id],
      );
    });
    finish(req, res, !!r.rowCount);
  });
  const remove: import("express").RequestHandler = async (req, res) => {
    if (!z.uuid().safeParse(req.params.id).success) {
      finish(req, res, false);
      return;
    }
    const w = res.locals.s.workspace_id;
    const ok = await tx(pool, async (db) => {
      await db.query("SELECT id FROM workspaces WHERE id=$1 FOR UPDATE", [w]);
      const r = await db.query(
        "UPDATE bots SET removed=true WHERE workspace_id=$1 AND id=$2 AND NOT removed",
        [w, req.params.id],
      );
      if (!r.rowCount) return false;
      await db.query(
        "DELETE FROM oauth_tokens WHERE workspace_id=$1 AND bot_id=$2",
        [w, req.params.id],
      );
      await db.query(
        "DELETE FROM oauth_codes WHERE workspace_id=$1 AND bot_id=$2",
        [w, req.params.id],
      );
      await db.query(
        "DELETE FROM questions WHERE workspace_id=$1 AND bot_id=$2 AND answered_at IS NULL",
        [w, req.params.id],
      );
      await db.query(
        "UPDATE cards SET status='todo',updated_at=now() WHERE workspace_id=$1 AND bot_id=$2 AND status='input'",
        [w, req.params.id],
      );
      return true;
    });
    finish(req, res, ok);
  };
  app.delete("/api/bots/:id", remove);
  app.post("/api/bots/:id", remove);
}
