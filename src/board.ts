import type { Express } from "express";
import type pg from "pg";
import { z } from "zod";
import { csrf, escape as e, page, session } from "./web.js";
import { setup, clean, required } from "./mcp.js";
import type { BoardEvents } from "./events.js";
import { tx, expireItems, notifyBoard } from "./db.js";
import type { Config } from "./config.js";
import { logo, themeCss, themeInitJs, settingsButtonHtml, settingsPanelHtml } from "./theme.js";
import { renderMarkdown } from "./markdown.js";
import { boardCss } from "./board-style.js";
import { boardThemeCss, boardThemeSettings, boardThemeVersion, readBoardTheme } from "./board-theme.js";
import { icons } from "./assets.js";
import { interFont, interFontUrl, interLicense } from "./font.js";
import { demoVideo, demoPoster, mountDemoVideo } from "./demo-video.js";
import { avatarHash, avatarColor } from "./avatar.js";
import { logFailure } from "./log.js";
import { STALE_AFTER_MS } from "./stale.js";
import type { Limits } from "./limits.js";

export function relativeAge(at: Date, now = Date.now()): string {
  const minutes = Math.max(0, Math.floor((now - at.getTime()) / 60000));
  if (minutes < 1) return "just now";
  if (minutes < 60) return minutes + "m ago";
  if (minutes < 1440) return Math.floor(minutes / 60) + "h ago";
  return Math.floor(minutes / 1440) + "d ago";
}

function staleTitle(minutes: number): string {
  return "No update for " + minutes + (minutes === 1 ? " minute" : " minutes");
}

function staleMark(at: Date, now: number): string {
  return '<small class="stale-mark" title="' + staleTitle(Math.max(0, Math.floor((now - at.getTime()) / 60000))) + '">Stale · ' +
    e(relativeAge(at, now).replace(" ago", "")) + "</small>";
}

export function avatarClass(name: string): string {
  let hash = 0;
  for (const char of name) hash = (Math.imul(hash, 31) + char.codePointAt(0)!) >>> 0;
  return "avatar-" + (hash % 8);
}

function botBadge(name: string | null, hash?: string | null): string {
  return '<span class="bot-badge">' +
    (name && hash && avatarHash.test(hash) ? '<img class="avatar-img" src="/avatars/' + hash + '.png" alt="' + e(name) + '">' : name ? '<span class="avatar ' + avatarClass(name) + '" aria-hidden="true">' +
      e(Array.from(name)[0].toUpperCase()) + '</span>' : '') +
    '<span class="bot-name">' + e(name ?? "Unclaimed") + '</span></span>';
}

const contextIcon = '<svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M12 11v5"/><circle cx="12" cy="8" r=".5"/></svg>';

async function board(pool: pg.Pool, w: string) {
  await expireItems(pool, w);
  const cards = (
    await pool.query(
      "SELECT c.*,COALESCE(c.bot_name, b.name) AS bot_name,b.removed AS bot_removed,a.sha256 AS avatar_hash,a.color AS avatar_color,CASE WHEN q.answered_at IS NULL THEN q.id END AS question_id,q.answer,q.question,q.options,q.context,q.asked_at FROM cards c LEFT JOIN bots b ON b.workspace_id=c.workspace_id AND b.id=c.bot_id LEFT JOIN bot_avatars a ON a.workspace_id=c.workspace_id AND a.bot_name=COALESCE(c.bot_name,b.name) LEFT JOIN questions q ON q.workspace_id=c.workspace_id AND q.card_id=c.id AND (q.answered_at IS NULL OR c.kind='item') WHERE c.workspace_id=$1 AND c.status<>'todo' AND (c.status='done' OR b.removed IS NOT TRUE) AND (c.status<>'done' OR c.id IN (SELECT id FROM cards WHERE workspace_id=$1 AND status='done' ORDER BY updated_at DESC,id LIMIT 100)) ORDER BY GREATEST(c.updated_at,q.asked_at) DESC,c.id",
      [w],
    )
  ).rows;
  const bots = (
    await pool.query(
      "SELECT b.id,b.name,a.sha256 AS avatar_hash,a.color AS avatar_color FROM bots b LEFT JOIN bot_avatars a ON a.workspace_id=b.workspace_id AND a.bot_name=b.name WHERE b.workspace_id=$1 AND NOT b.removed ORDER BY b.name",
      [w],
    )
  ).rows;
  return { cards: cards.map(c => ({ ...c, kind: c.kind === "item" ? "item" : "workstream" })), bots };
}
export function mountBoard(app: Express, pool: pg.Pool, config: Config, events: BoardEvents, options: { keepaliveMs?: number; limits: Limits }) {
  mountDemoVideo(app);
  for (const [name, bytes] of Object.entries({
    ...icons,
    "apple-touch-icon-precomposed.png": icons["apple-touch-icon.png"],
  })) {
    app.get("/" + name, (_req, res) =>
      res.set("Cache-Control", "public, max-age=86400")
        .type(name.endsWith(".ico") ? "image/x-icon" : "image/png")
        .send(bytes),
    );
  }
  app.get(interFontUrl, (_req, res) =>
    res.set("Cache-Control", "public, max-age=31536000, immutable")
      .type("font/woff2").send(interFont),
  );
  app.get("/fonts/inter-OFL.txt", (_req, res) =>
    res.type("text/plain").send(interLicense),
  );
  app.get("/theme.css", (_req, res) => res.type("css").send(themeCss));
  app.get("/theme.js", (_req, res) => res.type("js").send(themeInitJs));
  app.get("/logo.svg", (_req, res) => res.type("image/svg+xml").send(logo));
  app.get("/avatars/:hash.png", async (req, res) => {
    if (!avatarHash.test(req.params.hash)) { res.sendStatus(404); return; }
    const s = await session(pool, req, config);
    if (!s) { res.sendStatus(401); return; }
    const row = (await pool.query(
      "SELECT png FROM bot_avatars WHERE workspace_id=$1 AND sha256=$2 LIMIT 1",
      [s.workspace_id, req.params.hash],
    )).rows[0];
    if (!row) { res.sendStatus(404); return; }
    res.set("Cache-Control", "private, max-age=31536000, immutable").type("png").send(row.png);
  });
  app.get("/avatar-colors.css", async (req, res) => {
    const s = await session(pool, req, config);
    if (!s) { res.sendStatus(401); return; }
    const { rows } = await pool.query(
      "SELECT DISTINCT color FROM bot_avatars WHERE workspace_id=$1 ORDER BY color",
      [s.workspace_id],
    );
    // The live board requests this no-store stylesheet again with each refresh.
    res.type("css").send(rows.filter(r => avatarColor.test(r.color)).map(r =>
      ".avatar-c-" + r.color.slice(1) + "{border-left-color:" + r.color + "}"
    ).join("\n"));
  });
  app.get("/board-theme.css", async (req, res) => {
    const s = await session(pool, req, config);
    if (!s) {
      res.sendStatus(401);
      return;
    }
    const row = await readBoardTheme(pool, s.workspace_id);
    const css = boardThemeCss(row);
    const version = boardThemeVersion(row);
    res.vary("Cookie").set("Cache-Control", req.query.v === version ? "private, max-age=31536000, immutable" : "no-store")
      .type("css").send(css);
  });
  app.get("/", async (req, res) => {
    const s = await session(pool, req, config);
    if (!s) {
      res.send(page(`
        <header class="landing-header"><div class="brand">${logo}<span>sima</span></div>${settingsButtonHtml}</header>
        <main class="landing-main">
          <div class="landing-hero">
            <h1>Your bots handle many tasks at once. sima keeps you organized and up to date.</h1>
            <p>sima is a simple interface for multitasking bots. It helps you stay organized and updated while your bots do the work.</p>
            <a class="landing-signin" href="/login">Sign in with GitHub</a>
            <video class="landing-demo" src="${demoVideo.url}" poster="${demoPoster.url}" width="1280" height="720" aria-label="Demo: bots work on many tasks at once, and the board shows what is in flight and what needs you." data-autoplay muted loop playsinline preload="metadata"></video>
            <button type="button" class="landing-demo-toggle primary" aria-label="Pause video" hidden><svg class="pause-icon" aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><path d="M7 5h3v14H7zM14 5h3v14h-3z"/></svg><svg class="play-icon" aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg></button>
            <script src="/demo-video.js" defer></script>
          </div>
          <div class="landing-cards">
            <div class="landing-card">
              <span aria-hidden="true">01</span>
              <h2>See every task.</h2>
              <p>Each task gets its own card. You see all your bots' work in one place, without scrolling through chat.</p>
            </div>
            <div class="landing-card">
              <span aria-hidden="true">02</span>
              <h2>Answer when it suits you.</h2>
              <p>When a bot needs a decision, its question and options wait on that task's card. Answer when you have a moment, and the task moves back to In progress.</p>
            </div>
            <div class="landing-card">
              <span aria-hidden="true">03</span>
              <h2>Keep answers with their tasks.</h2>
              <p>Each answer stays on the card it belongs to. You can see what you decided for each task, and your bot picks it up for the right task.</p>
            </div>
            <div class="landing-card">
              <span aria-hidden="true">04</span>
              <h2>Spot stalled tasks.</h2>
              <p>After 30 minutes with no update, a task in progress is marked stale. You can see which work stopped moving, and your bot updates it or marks what it is waiting on.</p>
            </div>
          </div>
        </main>
        <footer class="landing-footer"><span class="brand-mini"><span>sima</span></span> · for bots that handle many tasks</footer>
      `, true));
      return;
    }
    const { cards, bots } = await board(pool, s.workspace_id);
    const theme = await readBoardTheme(pool, s.workspace_id);
    const setupUrl = e(config.PUBLIC_URL + "/mcp.");
    const setupText = e(setup(config.PUBLIC_URL)).replace(
      setupUrl,
      () => '<span class="setup-url">' + setupUrl + "</span>",
    );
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
      ["input", "Needs your input", cards.length ? "Nothing needs you" : "Cards appear here when a bot asks you something."],
      ["progress", "In progress", "No active work"],
      ["review", "In review / Blocked", "Nothing in review or blocked"],
      ["done", "Done", "Nothing finished yet"],
    ];
    const now = Date.now();
    res.send(
      page(
        '<header><div class="brand">' + logo + "<h1>sima</h1></div>" +
          '<div class="header-actions">' + settingsButtonHtml + form("/logout", "<button>Sign out</button>") + "</div>" +
          "</header>" +
          '<div id="answer-banner" class="answer-banner" role="alert" hidden><span class="answer-banner-text"></span><button type="button" class="answer-banner-dismiss" aria-label="Dismiss">&times;</button></div>' +
          '<main class="board-columns" aria-label="Work board" data-now="' + e(String(now)) + '">' +
          columns
            .map(
              ([key, label, empty]) => {
                const stageCards = cards.filter((c) => c.status === key);
                return '<section class="board-column column-' + key + '"><h2><span class="status-dot" aria-hidden="true"></span>' +
                label +
                ' <span class="count">' + stageCards.length + "</span></h2>" +
                '<div class="column-cards" tabindex="0" role="region" aria-label="' + e(label) + ' cards">' +
                (stageCards.length ? stageCards.map(
                    (c) => {
                      const pendingContext = c.context_requested_at !== null;
                      const item = c.kind === "item";
                      const canRequestContext = !item && c.bot_id !== null && !c.bot_removed;
                      return (avatarColor.test(c.avatar_color ?? "") ? '<article class="avatar-c-' + c.avatar_color.slice(1) + '">' : "<article>") +
                      (c.project ? '<p class="card-project">' + e(c.project) +
                        (item && c.artifact_type ? ' <span class="artifact-type">' + e(c.artifact_type) + '</span>' : '') + "</p>" : "") +
                      '<div class="card-heading"><h3>' +
                      e(c.subject) +
                      "</h3>" +
                      (!canRequestContext ? '' : pendingContext
                        ? '<button class="context-button" type="button" disabled aria-disabled="true" aria-label="Context requested" title="Context requested">' + contextIcon + '</button>'
                        : form("/api/cards/" + c.id + "/context-request",
                          '<button class="context-button" aria-label="Request context" title="Request context">' + contextIcon + '</button>')) +
                      '</div>' +
                      (canRequestContext && pendingContext ? '<span class="context-requested">Context requested</span>' : '') +
                      (c.live_line ? '<div class="live-line">' + renderMarkdown(c.live_line) + "</div>" : "") +
                      (c.question_id && !item ? '<div class="question">' + renderMarkdown(c.question) + '</div>' : '') +
                      (c.question_id || item ? '<div class="question-context">' + renderMarkdown(c.context ?? "") + "</div>" : "") +
                      (item && c.answer && !c.live_line ? '<div class="live-line">' + e(c.answer) + '</div>' : '') +
                      (c.question_id
                        ? form(
                            "/api/questions/" + c.question_id + "/answer",
                            (item ? '<input type="submit" hidden disabled><input name="note" aria-label="Optional note" maxlength="2000" placeholder="Optional note">' : '') +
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
                          (item ? "" : form(
                            "/api/questions/" + c.question_id + "/answer",
                            '<input aria-label="Your answer" name="answer" required maxlength="2000" placeholder="Your answer"><button>Answer</button>',
                          ))
                        : "") +
                      (c.context_text !== null
                        ? '<details class="context"><summary>Context</summary><p>' + e(c.context_text) + '</p></details>'
                        : '') +
                      (c.status === "progress" && now - c.updated_at.getTime() >= STALE_AFTER_MS
                        ? staleMark(c.updated_at, now) : '') +
                      '<div class="card-footer"' + (c.status === "progress" ? ' data-updated="' + e(String(c.updated_at.getTime())) + '"' : '') + '>' + botBadge(c.bot_name, c.avatar_hash) +
                      '<small class="age">' + relativeAge(c.live_line_at ?? c.updated_at) + '</small></div>' +
                      (c.creator_name !== c.bot_name ? '<small class="creator">Creator: ' + e(c.creator_name) + '</small>' : '') +
                      "</article>";
                    },
                  ).join("") : '<p class="column-empty empty-' + key + '">' + empty + '</p>') +
                "</div></section>";
              },
            )
            .join("") +
          '</main><details class="board-details"><summary>Connected apps (' + bots.length + ')</summary><div class="board-panel">' +
          (bots.length ? "" : "<p>No apps connected yet.</p>") +
          bots
            .map((b) =>
              form("/api/bots/" + b.id, botBadge(b.name, b.avatar_hash) + " <button>Remove</button>"),
            )
            .join("") +
          '</div></details>' + settingsPanelHtml(`<div class="board-panel"><h2>Bot setup</h2>
          <p>Paste this to your bot(s).</p>
          <div class="setup-block"><pre><code id="setup-text">${setupText}</code></pre>
          <button class="copy-button" type="button" aria-label="Copy setup text">
            <svg class="copy-icon" aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="8" y="8" width="12" height="13" rx="2"/><path d="M16 8V5a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h2"/></svg>
            <svg class="check-icon" aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12 4 4L19 6"/></svg>
          </button><span class="sr-only" role="status" aria-live="polite"></span></div>
          <p>Either the bot adds sima itself, or you add ${e(config.PUBLIC_URL)}/mcp to the bot's MCP settings and sign in.</p>
          </div>`) + '<script src="/refresh.js"></script>',
        "board",
        { themeVersion: boardThemeVersion(theme), mode: boardThemeSettings(theme).mode },
      ),
    );
  });
  app.get("/refresh.js", (_req, res) =>
    res
      .type("js")
      .send(
        `const copy = document.querySelector('.copy-button');
        let reset;
        copy?.addEventListener('click', async () => {
          const code = document.querySelector('#setup-text');
          const status = document.querySelector('.setup-block [role=status]');
          clearTimeout(reset);
          try {
            await navigator.clipboard.writeText(code.textContent);
            copy.classList.add('copied');
            status.textContent = 'Copied';
            reset = setTimeout(() => {
              copy.classList.remove('copied');
              status.textContent = '';
            }, 1500);
          } catch {
            copy.classList.remove('copied');
            const range = document.createRange();
            range.selectNodeContents(code);
            const selection = window.getSelection();
            selection.removeAllRanges();
            selection.addRange(range);
            status.textContent = 'Setup text selected. Copy it manually.';
          }
        });
        const blocked = () => document.querySelector('input:focus,button:focus-visible:not(.settings-button),.copy-button.copied,dialog[open],details[open]') ||
          window.getSelection()?.toString() ||
          Array.from(document.querySelectorAll('input:not([type=hidden])')).some(i=>i.value);
        let clockOffset = Number(document.querySelector('main.board-columns').dataset.now) - Date.now();
        const updateStaleMarks = () => {
          const now = Date.now() + clockOffset;
          document.querySelectorAll('.card-footer[data-updated]').forEach(footer => {
            const elapsed = now - Number(footer.dataset.updated);
            let mark = footer.parentElement.querySelector('.stale-mark');
            if (elapsed < ${STALE_AFTER_MS}) {
              mark?.remove();
              return;
            }
            if (!mark) {
              mark = document.createElement('small');
              mark.className = 'stale-mark';
              footer.before(mark);
            }
            const minutes = Math.floor(elapsed / 60000);
            const age = minutes < 60 ? minutes + 'm' : minutes < 1440 ? Math.floor(minutes / 60) + 'h' : Math.floor(minutes / 1440) + 'd';
            mark.textContent = 'Stale · ' + age;
            mark.title = 'No update for ' + minutes + (minutes === 1 ? ' minute' : ' minutes');
          });
        };
        updateStaleMarks();
        setInterval(updateStaleMarks, 30000);
        let pending = false;
        let running = false;
        const refresh = async () => {
          if (!pending || running || blocked()) return;
          pending = false;
          running = true;
          try {
            const response = await fetch('/', {credentials: 'same-origin', headers: {accept: 'text/html'}});
            const doc = new DOMParser().parseFromString(await response.text(), 'text/html');
            const columns = doc.querySelector('main.board-columns');
            const bots = doc.querySelector('.board-details .board-panel');
            const summary = doc.querySelector('.board-details summary');
            if (blocked()) {
              pending = true;
              return;
            }
            if (!response.ok || (response.redirected && new URL(response.url).pathname === '/login') || !columns || !bots || !summary) {
              location.reload();
              return;
            }
            const themeLink = root => root.querySelector('link[href^="/board-theme.css"]')?.getAttribute('href');
            if (doc.documentElement.dataset.boardMode !== document.documentElement.dataset.boardMode ||
                themeLink(doc) !== themeLink(document)) {
              location.reload();
              return;
            }
            const nextOffset = Number(columns.dataset.now) - Date.now();
            const colors = document.querySelector('link[href^="/avatar-colors.css"]');
            if (colors) await new Promise(resolve => {
              const done = () => {
                clearTimeout(timeout);
                colors.removeEventListener('load', done);
                colors.removeEventListener('error', done);
                resolve();
              };
              const timeout = setTimeout(done, 3000);
              colors.addEventListener('load', done);
              colors.addEventListener('error', done);
              colors.href = '/avatar-colors.css?v=' + Date.now();
            });
            if (blocked()) {
              pending = true;
              return;
            }
            const main = document.querySelector('main.board-columns');
            const focusedLabel = document.activeElement?.classList.contains('column-cards') ? document.activeElement.getAttribute('aria-label') : null;
            const scrollTops = new Map(Array.from(main.querySelectorAll('.column-cards'),
              column => [column.getAttribute('aria-label'), column.scrollTop]));
            main.replaceChildren(...columns.childNodes);
            clockOffset = nextOffset;
            updateStaleMarks();
            document.querySelector('.board-details .board-panel').replaceChildren(...bots.childNodes);
            document.querySelector('.board-details summary').textContent = summary.textContent;
            main.querySelectorAll('.column-cards').forEach(column => {
              const label = column.getAttribute('aria-label');
              if (focusedLabel !== null && label === focusedLabel) column.focus({ preventScroll: true });
              column.scrollTop = scrollTops.get(label) || 0;
            });
          } catch {
            pending = true;
            return;
          } finally {
            running = false;
          }
          if (pending) void refresh();
        };
        const signal = () => {
          pending = true;
          void refresh();
        };
        const banner = document.querySelector('#answer-banner');
        const answerMessages = {
          closed: 'This question is closed. The bot moved on or asked a newer question.',
          answered: 'You already answered this question.',
          missing: 'We cannot find this question. It may have been removed.',
        };
        const showAnswerBanner = reason => {
          banner.querySelector('.answer-banner-text').textContent = answerMessages[reason];
          banner.hidden = false;
        };
        banner.querySelector('.answer-banner-dismiss').addEventListener('click', () => {
          banner.hidden = true;
        });
        const url = new URL(location.href);
        const reason = url.searchParams.get('answer');
        if (Object.hasOwn(answerMessages, reason)) {
          showAnswerBanner(reason);
          url.searchParams.delete('answer');
          history.replaceState(history.state, '', url);
        }
        const stream = new EventSource('/api/board/events');
        stream.addEventListener('changed', signal);
        // Refresh on initial connection and after EventSource reconnects.
        stream.addEventListener('open', signal);
        setInterval(refresh, 500);
        setInterval(() => {
          if (stream.readyState !== EventSource.OPEN && !blocked()) location.reload();
        }, 60000);
        setInterval(signal, 300000);`,
      ),
  );
  app.get("/style.css", (_req, res) => res.type("css").send(boardCss));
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
  const streamsByWorkspace = new Map<string, number>();
  let streamsTotal = 0;
  app.get("/api/board/events", (req, res) => {
    if (res.destroyed) return;
    const workspaceId = res.locals.s.workspace_id;
    const workspaceStreams = streamsByWorkspace.get(workspaceId) ?? 0;
    if (workspaceStreams >= options.limits.streamsPerWorkspace || streamsTotal >= options.limits.streamsTotal) {
      res.set("Retry-After", "5").sendStatus(429);
      return;
    }
    streamsByWorkspace.set(workspaceId, workspaceStreams + 1);
    streamsTotal++;
    res.set({
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      "Connection": "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.flushHeaders();
    res.write("retry: 3000\n\n: connected\n\n");
    let changed: NodeJS.Timeout | undefined;
    const keepaliveMs = options.keepaliveMs ?? 25000;
    let checking = false;
    const ended = () => res.destroyed || res.writableEnded;
    const keepalive = setInterval(async () => {
      if (ended()) return;
      res.write(": keepalive\n\n");
      if (checking) return;
      checking = true;
      try {
        const s = await session(pool, req, config);
        if (!ended() && (!s || s.workspace_id !== res.locals.s.workspace_id)) res.end();
      } catch (err) {
        logFailure(err, 500, req, res);
      } finally {
        checking = false;
      }
    }, keepaliveMs).unref();
    const unsubscribe = events.subscribe(res.locals.s.workspace_id, () => {
      if (changed || ended()) return;
      changed = setTimeout(() => {
        changed = undefined;
        if (!ended()) res.write("event: changed\ndata: {}\n\n");
      }, 100).unref();
    }, () => { if (!ended()) res.end(); });
    let cleanedUp = false;
    const cleanup = () => {
      if (cleanedUp) return;
      cleanedUp = true;
      streamsTotal--;
      const remaining = streamsByWorkspace.get(workspaceId)! - 1;
      if (remaining === 0) streamsByWorkspace.delete(workspaceId);
      else streamsByWorkspace.set(workspaceId, remaining);
      clearTimeout(changed);
      clearInterval(keepalive);
      unsubscribe();
    };
    req.on("close", cleanup);
    res.on("close", cleanup);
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
  app.post("/api/cards/:id/context-request", async (req, res) => {
    if (!z.uuid().safeParse(req.params.id).success) {
      res.sendStatus(400);
      return;
    }
    const w = res.locals.s.workspace_id;
    const ok = await tx(pool, async (db) => {
      await db.query("SELECT id FROM workspaces WHERE id=$1 FOR UPDATE", [w]);
      const r = await db.query(
        "UPDATE cards SET context_requested_at=COALESCE(context_requested_at, now()) WHERE workspace_id=$1 AND id=$2 AND kind='thread' AND EXISTS (SELECT 1 FROM bots b WHERE b.workspace_id=cards.workspace_id AND b.id=cards.bot_id AND NOT b.removed)",
        [w, req.params.id],
      );
      if (!r.rowCount) return false;
      await notifyBoard(db, w);
      return true;
    });
    finish(req, res, ok);
  });
  const questionState = async (workspaceId: string, id: string) => {
    const q = (await pool.query<{ answer: string | null; answered_at: Date | null; expired: boolean }>(
      "SELECT q.answer,q.answered_at,c.kind='item' AND (q.answer='expired' OR (q.answered_at IS NULL AND c.expires_at<=now())) AS expired FROM questions q JOIN cards c ON c.id=q.card_id WHERE q.workspace_id=$1 AND q.id=$2",
      [workspaceId, id],
    )).rows[0];
    if (!q) return "missing";
    if (q.expired) return "closed";
    if (q.answered_at === null) return "open";
    return q.answer === "answered in chat" || q.answer === "bot removed" ? "closed" : "answered";
  };
  app.get("/api/questions/:id/answer", async (req, res, next) => {
    if (req.accepts(["json", "html"]) !== "html") return next();
    const state = z.uuid().safeParse(req.params.id).success
      ? await questionState(res.locals.s.workspace_id, req.params.id)
      : "missing";
    res.redirect(303, state === "open" ? "/" : "/?answer=" + state);
  });
  app.post("/api/questions/:id/answer", async (req, res) => {
    const a = required(2000).safeParse(req.body?.answer);
    const browserForm = req.is("application/x-www-form-urlencoded") && req.accepts(["json", "html"]) === "html";
    const validId = z.uuid().safeParse(req.params.id).success;
    if (!a.success || (!validId && !browserForm)) {
      res.sendStatus(400);
      return;
    }
    if (!validId) {
      res.redirect(303, "/?answer=missing");
      return;
    }
    const w = res.locals.s.workspace_id;
    const ok = await tx(pool, async (db) => {
      await db.query("SELECT id FROM workspaces WHERE id=$1 FOR UPDATE", [w]);
      const card = (await db.query(
        "SELECT c.id,c.kind FROM questions q JOIN cards c ON c.id=q.card_id WHERE q.workspace_id=$1 AND q.id=$2 AND q.answered_at IS NULL FOR UPDATE OF q",
        [w, req.params.id],
      )).rows[0];
      if (!card) return false;
      const item = card.kind === "item";
      let answer = a.data;
      if (item) {
        const note = clean.pipe(z.string().max(2000)).optional().safeParse(req.body.note);
        if (!note.success || (answer !== "Okay" && answer !== "Dismiss")) return "invalid";
        if (note.data) answer += "\n\n" + note.data;
      }
      const result = await db.query(
        `UPDATE questions q SET answer=$3,answered_at=statement_timestamp()
         FROM cards c WHERE q.workspace_id=$1 AND q.id=$2 AND q.card_id=c.id
         AND (c.expires_at IS NULL OR c.expires_at>statement_timestamp())`,
        [w, req.params.id, answer],
      );
      if (!result.rowCount) return false;
      await db.query(
        "UPDATE cards SET status=$3,done_at=CASE WHEN $3='done' THEN statement_timestamp() END,updated_at=statement_timestamp() WHERE workspace_id=$1 AND id=$2 AND status='input'",
        [w, card.id, item ? "done" : "progress"],
      );
      await notifyBoard(db, w);
      return true;
    });
    if (ok === "invalid") {
      res.sendStatus(400);
      return;
    }
    if (!ok && browserForm) {
      const state = await questionState(w, req.params.id);
      const reason = state === "open" ? "missing" : state;
      res.redirect(303, "/?answer=" + reason);
      return;
    }
    finish(req, res, ok);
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
        "UPDATE questions SET answer='bot removed',answered_at=now(),delivered_at=now() WHERE workspace_id=$1 AND bot_id=$2 AND answered_at IS NULL",
        [w, req.params.id],
      );
      await db.query(
        "UPDATE cards SET status='done',done_at=now(),live_line='bot removed',live_line_at=now(),updated_at=now() WHERE workspace_id=$1 AND bot_id=$2 AND status IN ('progress','input','review')",
        [w, req.params.id],
      );
      await db.query(
        "UPDATE cards SET context_requested_at=NULL WHERE workspace_id=$1 AND bot_id=$2",
        [w, req.params.id],
      );
      await notifyBoard(db, w);
      return true;
    });
    finish(req, res, ok);
  };
  app.post("/api/bots/:id", remove);
}
