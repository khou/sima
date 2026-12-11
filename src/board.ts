import type { Express } from "express";
import type pg from "pg";
import { z } from "zod";
import { csrf, escape as e, page, session } from "./web.js";
import { setup, required } from "./mcp.js";
import type { BoardEvents } from "./events.js";
import { tx, notifyBoard } from "./db.js";
import type { Config } from "./config.js";
import { avatarHash, avatarColor } from "./avatar.js";
import { icons } from "./assets.js";
import { logFailure } from "./log.js";

export function relativeAge(at: Date, now = Date.now()): string {
  const minutes = Math.max(0, Math.floor((now - at.getTime()) / 60000));
  if (minutes < 1) return "just now";
  if (minutes < 60) return minutes + "m ago";
  if (minutes < 1440) return Math.floor(minutes / 60) + "h ago";
  return Math.floor(minutes / 1440) + "d ago";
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

const logo = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="32" height="32" role="img" aria-label="sima"><defs><radialGradient id="sima-face" cx="38%" cy="28%" r="75%"><stop offset="0" stop-color="#ff9a3c"/><stop offset=".6" stop-color="#f77512"/><stop offset="1" stop-color="#d95b05"/></radialGradient><linearGradient id="sima-tile" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#262734"/><stop offset="1" stop-color="#121219"/></linearGradient><linearGradient id="sima-plate" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#4a4d62" stop-opacity=".92"/><stop offset="1" stop-color="#2c2e3d" stop-opacity=".95"/></linearGradient></defs><rect width="64" height="64" rx="14" fill="url(#sima-tile)"/><circle cx="33" cy="25" r="17" fill="url(#sima-face)"/><path d="M26.5 17.5l3.2 8.2" stroke="#15151b" stroke-width="5" stroke-linecap="round"/><path d="M38.2 15.2l3 7.6" stroke="#15151b" stroke-width="5" stroke-linecap="round"/><rect x="8" y="30" width="48" height="26" rx="5" fill="url(#sima-plate)" stroke="#8a8fb0" stroke-opacity=".55" stroke-width=".8" transform="rotate(2 32 43)"/><g transform="rotate(2 32 43)"><rect x="11.5" y="33.5" width="11" height="12" rx="2" fill="#8f9ff0"/><rect x="13" y="48" width="9" height="5" rx="1.6" fill="#6674c7"/><rect x="26.5" y="33.5" width="11" height="6.5" rx="1.8" fill="#7f84c9"/><rect x="26.5" y="42" width="11" height="6" rx="1.8" fill="#e0953f"/><rect x="26.5" y="50" width="6" height="3.5" rx="1.2" fill="#8f86d6"/><rect x="41.5" y="33.5" width="11" height="8" rx="2" fill="#8b9bc9"/><rect x="41.5" y="44" width="11" height="9" rx="2" fill="#6f7bd0"/><path d="M24.5 33v21M39.5 33v21" stroke="#9aa0c4" stroke-opacity=".5" stroke-width=".7"/></g></svg>`;


async function board(pool: pg.Pool, w: string) {
  const cards = (
    await pool.query(
      "SELECT c.*,COALESCE(c.bot_name, b.name) AS bot_name,a.sha256 AS avatar_hash,a.color AS avatar_color,q.id AS question_id,q.question,q.options,q.context,q.asked_at FROM cards c LEFT JOIN bots b ON b.workspace_id=c.workspace_id AND b.id=c.bot_id LEFT JOIN bot_avatars a ON a.workspace_id=c.workspace_id AND a.bot_name=COALESCE(c.bot_name,b.name) LEFT JOIN questions q ON q.workspace_id=c.workspace_id AND q.card_id=c.id AND q.answered_at IS NULL WHERE c.workspace_id=$1 AND c.status<>'todo' AND (c.status='done' OR b.removed IS NOT TRUE) AND (c.status<>'done' OR c.id IN (SELECT id FROM cards WHERE workspace_id=$1 AND status='done' ORDER BY updated_at DESC,id LIMIT 100)) ORDER BY GREATEST(c.updated_at,q.asked_at) DESC,c.id",
      [w],
    )
  ).rows;
  const bots = (
    await pool.query(
      "SELECT b.id,b.name,a.sha256 AS avatar_hash,a.color AS avatar_color FROM bots b LEFT JOIN bot_avatars a ON a.workspace_id=b.workspace_id AND a.bot_name=b.name WHERE b.workspace_id=$1 AND NOT b.removed ORDER BY b.name",
      [w],
    )
  ).rows;
  return { cards: cards.map(c => ({ ...c, kind: "workstream" })), bots };
}
export function mountBoard(app: Express, pool: pg.Pool, config: Config, events: BoardEvents, options: { keepaliveMs?: number } = {}) {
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
  app.get("/", async (req, res) => {
    const s = await session(pool, req, config);
    if (!s) {
      res.send(page(`
        <header class="landing-header">sima</header>
        <main class="landing-main">
          <div class="landing-hero">
            <h1>One board for every agent you run</h1>
            <p>Your agents keep the board current. See what's in progress and what needs you.</p>
            <a class="landing-signin" href="/login">Sign in with GitHub</a>
          </div>
          <div class="landing-cards">
            <div class="landing-card">
              <span aria-hidden="true">01</span>
              <h2>Agents post status.</h2>
              <p>Each agent keeps its own work cards current.</p>
            </div>
            <div class="landing-card">
              <span aria-hidden="true">02</span>
              <h2>Agents ask you questions.</h2>
              <p>Questions appear in Needs your input.</p>
            </div>
            <div class="landing-card">
              <span aria-hidden="true">03</span>
              <h2>You answer in one place.</h2>
              <p>Your agent picks up your answer from sima.</p>
            </div>
          </div>
        </main>
        <footer class="landing-footer">sima · one board for your agents</footer>
      `, true));
      return;
    }
    const { cards, bots } = await board(pool, s.workspace_id);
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
      ["review", "In review", "Nothing in review"],
      ["done", "Done", "Nothing finished yet"],
    ];
    res.send(
      page(
        '<header><div class="brand">' + logo + "<h1>sima</h1></div>" +
          form("/logout", "<button>Sign out</button>") +
          "</header>" +
          '<main class="board-columns" aria-label="Work board">' +
          columns
            .map(
              ([key, label, empty]) => {
                const stageCards = cards.filter((c) => c.status === key);
                return '<section class="board-column column-' + key + '"><h2><span class="status-dot" aria-hidden="true"></span>' +
                label +
                ' <span class="count' + (stageCards.length ? ' count-active' : '') + '">' + stageCards.length + "</span></h2>" +
                (stageCards.length ? stageCards.map(
                    (c) =>
                      (avatarColor.test(c.avatar_color ?? "") ? '<article class="avatar-c-' + c.avatar_color.slice(1) + '">' : "<article>") +
                      (c.project ? '<p class="card-project">' + e(c.project) + "</p>" : "") +
                      "<h3>" +
                      e(c.subject) +
                      "</h3>" +
                      (c.live_line ? '<p class="live-line">' + e(c.live_line) + "</p>" : "") +
                      (c.question_id
                        ? '<p class="question">' +
                          e(c.question) +
                          '</p><p class="question-context">' +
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
                            '<input aria-label="Your answer" name="answer" required maxlength="2000" placeholder="Your answer"><button>Answer</button>',
                          )
                        : "") +
                      '<div class="card-footer">' + botBadge(c.bot_name, c.avatar_hash) +
                      '<small class="age">' + relativeAge(c.live_line_at ?? c.updated_at) + '</small></div>' +
                      (c.creator_name !== c.bot_name ? '<small class="creator">Creator: ' + e(c.creator_name) + '</small>' : '') +
                      "</article>",
                  ).join("") : '<p class="column-empty empty-' + key + '">' + empty + '</p>') +
                "</section>";
              },
            )
            .join("") +
          '</main><div class="board-details"><div class="board-panel"><h2>Connected apps</h2>' +
          (bots.length ? "" : "<p>No apps connected yet.</p>") +
          bots
            .map((b) =>
              form("/api/bots/" + b.id, botBadge(b.name, b.avatar_hash) + " <button>Remove</button>"),
            )
            .join("") +
          `</div><div class="board-panel"><h2>Bot setup</h2>
          <p>Paste this to your bot(s).</p>
          <div class="setup-block"><pre><code id="setup-text">${setupText}</code></pre>
          <button class="copy-button" type="button" aria-label="Copy setup text">
            <svg class="copy-icon" aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="8" y="8" width="12" height="13" rx="2"/><path d="M16 8V5a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h2"/></svg>
            <svg class="check-icon" aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12 4 4L19 6"/></svg>
          </button><span class="sr-only" role="status" aria-live="polite"></span></div>
          <p>Either the bot adds sima itself, or you add ${e(config.PUBLIC_URL)}/mcp to the bot's MCP settings and sign in.</p>
          </div></div><script src="/refresh.js"></script>`,
        "board",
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
        const blocked = () => document.querySelector('input:focus,button:focus-visible,.copy-button.copied') ||
          window.getSelection()?.toString() ||
          Array.from(document.querySelectorAll('input:not([type=hidden])')).some(i=>i.value);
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
            const bots = doc.querySelector('.board-panel');
            if (blocked()) {
              pending = true;
              return;
            }
            if (!response.ok || (response.redirected && new URL(response.url).pathname === '/login') || !columns || !bots) {
              location.reload();
              return;
            }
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
            document.querySelector('main.board-columns').replaceChildren(...columns.childNodes);
            document.querySelector('.board-panel').replaceChildren(...bots.childNodes);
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
  app.get("/style.css", (_req, res) =>
    res
      .type("css")
      .send(
        "body{font:16px system-ui;margin:24px;background:#f5f5f4;color:#222}header{display:flex;align-items:center;justify-content:space-between}main{display:grid;grid-template-columns:repeat(4,minmax(220px,1fr));gap:12px;overflow:auto;margin-top:20px}section{background:#e7e7e5;padding:12px;border-radius:8px}section:first-child{background:#fce5b7}article{background:white;padding:12px;margin:8px 0;border-radius:6px;overflow-wrap:anywhere}h3{margin:0 0 8px}button,input{padding:8px;margin:3px}pre{white-space:pre-wrap}" + `
        .landing, .board {
          box-sizing: border-box;
          min-height: 100vh;
          margin: 0;
          padding: 0 clamp(20px, 5vw, 72px);
          display: flex;
          flex-direction: column;
          background: radial-gradient(ellipse at 50% 25%, #181a1f 0%, #0b0b0c 64%);
          color: #f4f4f5;
          color-scheme: dark;
          font: 16px/1.5 system-ui, -apple-system, "Segoe UI", Inter, Roboto, sans-serif;
        }
        .landing-header, .landing-footer {
          width: 100%;
          max-width: 1100px;
          margin: 0 auto;
          padding: 24px 0;
        }
        .landing-header {
          font-size: 18px;
          font-weight: 750;
          letter-spacing: -.03em;
          border-bottom: 1px solid rgba(255,255,255,.08);
        }
        .landing .landing-main {
          display: flex;
          flex: 1;
          flex-direction: column;
          justify-content: center;
          gap: clamp(32px, 6vw, 76px);
          width: 100%;
          max-width: 1100px;
          margin: 0 auto;
          padding: clamp(36px, 7vw, 96px) 0;
          overflow: visible;
        }
        .landing-hero { text-align: center; }
        .landing-hero h1 {
          margin: 0 auto 16px;
          max-width: 1000px;
          font-size: clamp(36px, 4.2vw, 58px);
          line-height: 1.08;
          font-weight: 650;
          letter-spacing: -.03em;
          text-wrap: balance;
        }
        .landing-hero p {
          max-width: 480px;
          margin: 0 auto 28px;
          color: #b8bbc4;
          font-size: 16px;
          text-wrap: pretty;
        }
        .landing-signin {
          display: inline-flex;
          align-items: center;
          justify-content: center;
          min-height: 48px;
          box-sizing: border-box;
          padding: 12px 28px;
          background: #e5eaff;
          color: #131725;
          border-radius: 999px;
          font-weight: 650;
          text-decoration: none;
        }
        .landing-signin:hover { background: #ffffff; }
        .landing-signin:focus-visible {
          outline: 3px solid #e5eaff;
          outline-offset: 5px;
        }
        .landing-cards {
          display: grid;
          grid-template-columns: 1fr;
          gap: 10px;
        }
        .landing-card {
          padding: 16px 20px;
          border: 1px solid rgba(255,255,255,.08);
          border-radius: 14px;
          background: #121316;
        }
        .landing-card span {
          color: #b8c4e7;
          font-size: 12px;
          font-weight: 650;
          letter-spacing: .08em;
        }
        .landing-card h2 {
          margin: 6px 0 4px;
          font-size: 17px;
          line-height: 1.3;
          letter-spacing: -.02em;
        }
        .landing-card p { margin: 0; color: #b8bbc4; font-size: 14px; }
        .landing-footer {
          border-top: 1px solid rgba(255,255,255,.08);
          color: #b8bbc4;
          font-size: 13px;
          text-align: center;
        }
        .board { padding: 0 clamp(16px, 3vw, 44px) 40px; --muted: #a9afbd; --divider: #666d7b; }
        .board *, .board *::before, .board *::after { box-sizing: border-box; }
        .board header { padding: 16px 0; border-bottom: 1px solid #30333b; }
        .board .brand { display: flex; align-items: center; gap: 8px; }
        .board header h1 { font-size: 18px; font-weight: 750; letter-spacing: .06em; margin: 0; }
        .board button, .board input {
          font: inherit; margin: 0; min-width: 0; border: 1px solid #858997;
          color: #f4f4f5; background: #17191e; padding: 8px 12px; border-radius: 8px;
        }
        .board button { cursor: pointer; font-size: 13px; font-weight: 600; }
        .board button:hover { background: #30333d; }
        .board button:focus-visible, .board input:focus-visible { outline: 2px solid #e5eaff; outline-offset: 3px; }
        .board header button { border-radius: 999px; }
        .board input::placeholder { color: var(--muted); opacity: 1; }
        .board .board-columns { min-width: 0; grid-template-columns: repeat(4, minmax(230px, 1fr)); gap: 0; margin: 24px 0 0; background: #101114; border: 1px solid var(--divider); border-radius: 16px; scroll-snap-type: x proximity; }
        .board .board-column { min-width: 0; min-height: 320px; padding: 12px; background: #101114; border-radius: 0; scroll-snap-align: start; }
        .board .board-column + .board-column { border-left: 1px solid var(--divider); }
        .board .column-input { --stage: #ff8a2b; }
        .board .column-progress { --stage: #8f9ff0; }
        .board .column-review { --stage: #b69cf5; }
        .board .column-done { --stage: #5fb98a; }
        .board .board-column h2 { display: flex; align-items: center; gap: 8px; margin: 0 0 12px; padding: 4px 0 12px; border-bottom: 1px solid var(--stage); font-size: 13px; font-weight: 650; }
        .board .status-dot { width: 8px; height: 8px; flex: 0 0 8px; border-radius: 50%; background: var(--stage); }
        .board .count { margin-left: auto; font-size: 12px; font-weight: 650; color: var(--muted); background: #252832; border-radius: 999px; padding: 0 8px; }
        .board .column-input .count-active { background: var(--stage); color: #251408; }
        .board .column-empty { margin: 0; padding: 24px 12px; border: 1px dashed #3c414b; border-radius: 12px; color: var(--muted); text-align: center; font-size: 13px; }
        .board :where(article) { background: #1b1d23; border: 1px solid #353941; border-left: 3px solid var(--stage); border-radius: 12px; padding: 12px; margin: 0 0 8px; font-size: 14px; }
        .board article:last-child { margin-bottom: 0; }
        .board article:hover { background: #242730; }
        .board .card-project { margin: 0 0 4px; color: var(--muted); font-size: 12px; }
        .board article h3 { font-size: 15px; line-height: 1.35; letter-spacing: -.015em; margin: 0; font-weight: 650; }
        .board article .live-line { margin: 4px 0 0; color: var(--muted); font-size: 13px; line-height: 1.5; }
        .board .card-footer { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-top: 12px; }
        .board .bot-badge { display: flex; align-items: center; gap: 8px; min-width: 0; }
        .board .bot-name { min-width: 0; overflow-wrap: anywhere; }
        .board .card-footer, .board .creator { font-size: 12px; color: var(--muted); }
        .board .age { font-size: inherit; white-space: nowrap; }
        .board .creator { display: block; margin-top: 4px; }
        .board .avatar { display: grid; place-items: center; flex: 0 0 24px; width: 24px; height: 24px; border-radius: 50%; color: #fafafa; font-size: 12px; font-weight: 700; }
        .board .avatar-img { flex: 0 0 24px; width: 24px; height: 24px; border-radius: 50%; object-fit: cover; }
        .board .avatar-0 { background: #48577b; }
        .board .avatar-1 { background: #79506a; }
        .board .avatar-2 { background: #36665e; }
        .board .avatar-3 { background: #785238; }
        .board .avatar-4 { background: #5e527e; }
        .board .avatar-5 { background: #426778; }
        .board .avatar-6 { background: #65613d; }
        .board .avatar-7 { background: #794b4d; }
        .board article .question { margin: 12px 0 0; padding: 8px; border: 1px solid #a76232; border-radius: 8px; background: #36251b; color: #ffd1a9; font-weight: 600; }
        .board article .question-context { margin: 8px 0 0; color: var(--muted); font-size: 13px; }
        .board article form { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 8px; }
        .board article form:has(input:not([type=hidden])) { flex-wrap: nowrap; }
        .board article input { flex: 1; width: 0; font-size: 13px; padding: 8px; }
        .board article button { max-width: 100%; overflow-wrap: anywhere; }
        .board article button[name=answer] { border-radius: 999px; }
        .board article form:has(input:not([type=hidden])) button { background: #ff8a2b; border-color: #ff8a2b; color: #251408; }
        .board article form:has(input:not([type=hidden])) button:hover { background: #ffab63; }
        .board .board-details { display: grid; grid-template-columns: minmax(210px, 1fr) minmax(0, 2fr); gap: 16px; margin-top: 20px; }
        .board .board-panel { min-width: 0; padding: 20px; background: #121316; border: 1px solid #30333b; border-radius: 16px; overflow-wrap: anywhere; }
        .board .board-panel h2 { margin: 0 0 12px; font-size: 16px; font-weight: 650; letter-spacing: -.02em; padding-bottom: 12px; border-bottom: 1px solid #30333b; }
        .board .board-panel p { color: var(--muted); font-size: 14px; margin: 12px 0 0; }
        .board .board-panel form { display: flex; justify-content: space-between; align-items: center; gap: 12px; padding: 12px 0; border-bottom: 1px solid #30333b; }
        .board .board-panel form:last-child { border-bottom: 0; }
        .board .board-panel :is(.avatar, .avatar-img) { flex-basis: 32px; width: 32px; height: 32px; font-size: 14px; }
        .board .setup-block { position: relative; margin-top: 12px; }
        .board .setup-block pre { margin: 0; padding: 12px 48px 12px 12px; border: 1px solid #3c414b; border-radius: 12px; background: #0b0b0c; font: 13px/1.65 ui-monospace, SFMono-Regular, Consolas, monospace; white-space: pre-wrap; overflow-wrap: anywhere; word-break: normal; overflow-x: auto; }
        .board .setup-url { white-space: normal; overflow-wrap: anywhere; }
        .board .copy-button { position: absolute; top: 8px; right: 8px; display: grid; place-items: center; width: 32px; height: 32px; padding: 0; }
        .board .check-icon, .board .copied .copy-icon { display: none; }
        .board .copied .check-icon { display: block; color: #e5eaff; }
        .board .sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
        @media (max-width: 759px) {
          .board .board-columns { grid-template-columns: repeat(4, minmax(252px, 82%)); }
          .board .board-details { grid-template-columns: minmax(0, 1fr); }
          .board .board-panel { padding: 16px; }
        }
        @media (min-width: 760px) {
          .landing .landing-main { gap: 60px; padding: 48px 0; }
          .landing-hero h1 { max-width: 820px; font-size: clamp(48px, 5vw, 68px); }
          .landing-cards { grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 16px; }
          .landing-card { padding: 26px; }
          .landing-card h2 { margin-top: 24px; font-size: 20px; }
        }
        `,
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
  app.get("/api/board/events", (req, res) => {
    if (res.destroyed) return;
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
    const cleanup = () => {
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
      await notifyBoard(db, w);
      return true;
    });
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
      await notifyBoard(db, w);
      return true;
    });
    finish(req, res, ok);
  };
  app.post("/api/bots/:id", remove);
}
