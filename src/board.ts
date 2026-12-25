import type { Express } from "express";
import { rateLimit } from "express-rate-limit";
import type pg from "pg";
import { z } from "zod";
import { csrf, escape as e, page, session } from "./web.js";
import { setup, clean, required, subject } from "./mcp.js";
import type { BoardEvents } from "./events.js";
import { tx, expireItems, notifyBoard, recordHistory } from "./db.js";
import type { Config } from "./config.js";
import { logo, themeCss, themeInitJs, settingsButtonHtml, settingsPanelHtml } from "./theme.js";
import { renderMarkdown } from "./markdown.js";
import { mic, mountTranscription, voiceJs } from "./voice.js";
import { boardCss } from "./board-style.js";
import { boardThemeCss, boardThemeSettings, boardThemeVersion, readBoardTheme } from "./board-theme.js";
import { icons } from "./assets.js";
import { interFont, interFontUrl, interLicense } from "./font.js";
import { demoVideo, demoPoster, mountDemoVideo } from "./demo-video.js";
import { avatarHash, avatarColor } from "./avatar.js";
import { logFailure } from "./log.js";
import { getWebhook, pushKey, pushAnswer, pushCard, requestStatus, STATUS_COOLDOWN_SECONDS, STATUS_PENDING_SECONDS } from "./push.js";
import { activeSubscription } from "./event-webhooks.js";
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

function staleLabel(at: Date, now: number): string {
  return "Stale · " + relativeAge(at, now).replace(" ago", "");
}

function staleMark(at: Date, now: number): string {
  return '<small class="stale-mark" title="' + staleTitle(Math.max(0, Math.floor((now - at.getTime()) / 60000))) + '">' +
    e(staleLabel(at, now)) + "</small>";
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

// The lines and their travelling highlights share the same curve in refresh.js.
const streamScene = `<div class="stream-scene" aria-hidden="true">
  <svg fill="none" stroke="currentColor">${'<path/>'.repeat(48)}</svg>
  ${'<i></i>'.repeat(64)}
</div>`;

const streamCss = `
.stream-toggle { width: 100%; min-height: 44px; padding: 0 10px; border: 0; background: transparent; }
.stream-toggle-nested { padding-inline-start: 26px; }
.stream-toggle-nested:disabled { color: var(--text-muted); background: transparent; cursor: default; }
.stream-toggle::after { content: ""; width: 40px; height: 24px; border-radius: 16px;
  background: radial-gradient(circle at 12px center, var(--bg) 8px, transparent 9px), var(--border-strong); }
.stream-toggle[aria-checked=true]::after {
  background: radial-gradient(circle at 28px center, var(--accent-contrast) 8px, transparent 9px), var(--accent); }
.stream-toggle:disabled::after { --knob: 12px; box-shadow: inset 0 0 0 1px var(--border);
  background: radial-gradient(circle at var(--knob) center, var(--text-muted) 7px, transparent 8px), var(--surface); }
.stream-toggle:disabled[aria-checked=true]::after { --knob: 28px; }
:root[data-theme=dark] .stream-toggle:not(:disabled)::after {
  background: radial-gradient(circle at 12px center, #1e293b 8px, transparent 9px), white; }
:root[data-theme=dark] .stream-toggle:not(:disabled)[aria-checked=true]::after {
  background: radial-gradient(circle at 28px center, white 8px, transparent 9px), #2563eb; }



/* Glass has the strongest daylight color. The solid surface also backs
   text, controls and dialogs so they stay legible over the moving water. */
:root body.board:has(.stream-view) {
  --surface: #ccf7ff; --water: #98dfff; --shallows: #64eddf; --deep: #70baff;
  --ink: #042b50; --quiet: #074d68; --thought: #00436a;
  --current: #0066ad; --crest: #008e9f; --foam: #f5ffff; --glow: #00f5ff;
  --input: #a32d15; --coral: #e84b2b; --stale: #794600; --amber: #e99b13;
  --border: #69bed6; --border-strong: #277797;
  --text: var(--ink); --text-muted: var(--quiet); --bg: var(--surface); --panel: var(--surface);
  --focus: var(--ink); --shadow: none;
  background: radial-gradient(ellipse 70% 62% at 18% 52%, var(--shallows), transparent),
    radial-gradient(ellipse 75% 70% at 96% 68%, var(--deep), transparent),
    linear-gradient(160deg, var(--surface), var(--water) 52%, var(--surface));
}
/* Light is matte; only Glass keeps the luminous daylight gradient. */
:root[data-theme=light] body.board:has(.stream-view) {
  --surface: #f4f6f8;
  --ink: #132538; --quiet: #3e5367; --thought: #234159;
  --current: #3a658a; --crest: #527a98; --foam: #9fb5c7; --glow: #aabeca;
  --input: #a32d15; --stale: #754700; --border: #a8b8c7; --border-strong: #647d92;
  background: var(--surface);
}
:root:is([data-theme=dark], :where([data-board-mode]):not([data-theme])) body.board:has(.stream-view) {
  --surface: #102033; --water: #0a1425; --shallows: #14394a; --deep: #152c50;
  --ink: #f3f7ff; --quiet: #bbcfdf; --thought: #e1eeff;
  --current: #689acf; --crest: #65b6b7; --foam: #b6d3e8; --glow: #67a5d6;
  --input: #ff997b; --coral: #ff815e; --stale: #ffcc65; --amber: #ffc14c;
  --border: #175272; --border-strong: #448ba2;
}
:root[data-theme] body.board:has(.stream-view) header {
  background: none; border: none; box-shadow: none; backdrop-filter: none; padding-inline: 0;
}
body.board:has(.stream-view) .brand { border: 0; padding-inline: 0; background: none; }
body.board:has(.stream-view) .brand::before { display: none; }
body.board:has(.stream-view) .brand h1 { animation: none; color: var(--ink); background: none; }
body.board:has(.stream-view) .board-details { margin-right: 54px; }
.stream-view { flex: 1; min-height: 0; margin-inline: calc(-1 * clamp(16px, 3vw, 44px));
  overflow: hidden auto; scrollbar-width: thin; scrollbar-color: var(--border-strong) transparent; }
.stream-space { position: relative; min-height: 100%; overflow: clip; isolation: isolate; }
.stream-space:not(.placed) .stream-float { position: relative; margin-inline: auto; }
.stream-scene { position: absolute; inset: 0; pointer-events: none; color: var(--current); }
.stream-scene svg { width: 100%; height: 100%; stroke-width: .85; }
.stream-scene path { opacity: .26; }
.stream-scene path:nth-child(3n) { stroke: var(--crest); opacity: .42; }
.stream-scene path:nth-child(4n) { stroke: var(--foam); opacity: .8; }
.stream-scene path:nth-child(7n) { stroke: var(--glow); stroke-width: 2; opacity: .38; }
.stream-scene path:nth-child(11n) { stroke-dasharray: 1 7; stroke-linecap: round; stroke-width: 1.5; opacity: .72; }
.stream-scene i { position: absolute; left: 0; top: 0; width: 4px; height: 4px; margin: -2px;
  border-radius: 50%; background: var(--foam);
  box-shadow: 0 0 0 1px var(--crest), 0 0 6px 2px var(--glow), 0 0 14px var(--glow); }
.stream-scene i::before { content: ""; position: absolute; right: 0; top: 1px; width: 36px; height: 2px;
  background: linear-gradient(to right, transparent, var(--glow) 65%, var(--foam)); border-radius: 100%; }
.stream-scene i:nth-of-type(3n)::before { width: 68px; }
.stream-scene i:nth-of-type(2n)::before { width: 12px; }
.stream-empty { display: none; position: absolute; inset: 18% 20px auto; text-align: center; text-wrap: balance;
  font-weight: 550; font-size: calc(18px * var(--font-scale, 1)); text-shadow: 0 0 4px var(--surface), 0 0 12px var(--surface); }
.stream-attention:empty + .stream-layer:empty + .stream-stale:empty + .stream-empty { display: block; }
.stream-pause { position: fixed; z-index: 3; bottom: 12px; right: max(12px, 3vw); display: grid; place-items: center;
  border-radius: 50%; padding: 0; width: 40px; height: 40px; background: var(--panel); border-color: var(--border); }
.stream-pause:hover { background: var(--card); }
.stream-pause path + path, .paused .stream-pause path:first-child { display: none; }
.paused .stream-pause path + path { display: block; }

/* The wrapper follows the current. The button can rise in depth independently. */
.stream-float { --stage: var(--quiet); position: absolute; top: 0; left: 0;
  width: max-content; max-width: min(264px, 100% - 40px); }
.stream-foreground .stream-float { --stage: var(--stale); --marker: var(--amber); z-index: 1;
  max-width: min(clamp(320px, 30vw, 448px), 100% - 40px); }
.stream-foreground [data-status=input] { --stage: var(--input); --marker: var(--coral); }
.stream-item { position: relative; display: flex; align-items: center; gap: 12px; text-align: left; width: 100%;
  padding: 8px; min-height: 52px; background: transparent; border: none; border-radius: 18px; transition: none;
  font-size: calc(16px * var(--font-scale, 1)); font-weight: 560; line-height: 1.3; letter-spacing: -.02em;
  text-shadow: 0 0 4px var(--surface), 0 0 8px var(--surface), 0 0 12px var(--surface); }
.stream-item::before { content: ""; position: absolute; z-index: -1; inset: -32% -14%; pointer-events: none;
  background: radial-gradient(ellipse, var(--surface) 30%, transparent 72%); }
.stream-item:hover { background: transparent; }
.stream-foreground .stream-item { gap: 18px; padding: 12px; font-weight: 640; letter-spacing: -.035em;
  font-size: calc(clamp(21px, 1.7vw, 29px) * var(--font-scale, 1)); line-height: 1.18; }
.stream-copy { display: flex; flex-direction: column; min-width: 0; gap: 3px; }
.stream-subject { overflow: hidden; display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2;
  overflow-wrap: anywhere; text-wrap: balance; }
.stream-foreground .stream-subject { -webkit-line-clamp: 3; }
.stream-status { font-size: calc(12px * var(--font-scale, 1)); color: var(--stage); letter-spacing: 0; }
.stream-foreground .stream-status { order: -1; margin-bottom: 3px; font-size: calc(11px * var(--font-scale, 1));
  font-weight: 720; letter-spacing: .11em; text-transform: uppercase; line-height: 1.3; }
.stream-mark { position: relative; display: grid; place-items: center; border-radius: 50%; flex: none;
  width: 8px; aspect-ratio: 1; color: var(--surface); background: var(--stage);
  box-shadow: 0 0 0 3px var(--surface), 0 0 0 4px color-mix(in srgb, var(--stage) 35%, transparent); }
.stream-foreground .stream-mark { width: 32px; background: var(--marker); color: #042b50;
  box-shadow: 0 0 0 5px var(--surface), 0 0 0 6px color-mix(in srgb, var(--stage) 34%, transparent),
    0 0 0 11px var(--surface), 0 0 0 12px color-mix(in srgb, var(--stage) 12%, transparent); }
.stream-mark svg { display: none; width: 60%; }
.stream-foreground .stream-mark svg { display: block; }
.stream-avatar { display: inline-flex; flex: none; border-radius: 50%;
  box-shadow: 0 0 0 2px var(--surface), 0 0 0 3px var(--bot-color, var(--stage)); }
.stream-avatar .bot-name { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
.stream-avatar .avatar, .stream-avatar .avatar-img { width: 23px; height: 23px; font-size: 12px; }
.stream-foreground .stream-avatar .avatar, .stream-foreground .stream-avatar .avatar-img { width: 32px; height: 32px; }
.stream-layer .stream-mark { background: var(--crest); }
.stream-layer .stream-item { color: var(--thought); opacity: .9; transform: perspective(800px) translateZ(-32px); }
.stream-layer [data-depth="1"] .stream-item { opacity: .8; transform: perspective(800px) translateZ(-84px); }
.stream-layer [data-depth="2"] .stream-item { opacity: .7; filter: blur(.55px); transform: perspective(800px) translateZ(-144px); }
.stream-layer [data-status="done"] .stream-item { opacity: .7; filter: none; transform: perspective(800px) translateZ(-172px); }
.stream-float:is(:hover,:focus-within) { z-index: 2; }
.stream-layer .stream-item:is(:hover,:focus) { opacity: 1; filter: none; transform: none; background: var(--surface); }
.stream-foreground .stream-item:is(:hover,:focus) .stream-subject { text-decoration: underline; text-underline-offset: .15em; }
.stream-dialog { color: var(--text); width: min(75vw, 1000px); max-height: 80dvh; overflow: auto; border: 1px solid var(--border);
  border-radius: var(--radius-column); padding: 12px; background: var(--bg); box-shadow: var(--shadow); }
.stream-dialog::backdrop { background: #00264c80; backdrop-filter: blur(5px); }
.stream-dialog > form { display: flex; align-items: center; gap: 8px; font-weight: 600; margin: 0 0 10px; }
.stream-dialog > form button { margin-left: auto; width: 36px; height: 36px; font-size: 20px; padding: 0; }

@media (prefers-reduced-motion: no-preference) {
  .stream-foreground .stream-item { animation: surface .8s ease-out, float 6s .8s ease-in-out infinite; }
  .stream-foreground :nth-child(even) .stream-item { animation-duration: .8s, 7.5s; }
  [data-status="done"] .stream-item { animation: sink 3.6s ease-out; }
  .stream-view.paused .stream-item, .stream-float:is(:hover,:focus-within) .stream-item { animation-play-state: paused; }
  .stream-layer .stream-item:is(:hover,:focus) { transform: none !important; opacity: 1 !important; }
}
@keyframes surface {
  from { opacity: .3; transform: translateY(40px) scale(.85); }
  to { opacity: 1; transform: none; }
}
@keyframes float { 50% { transform: translateY(-4px); } }
@keyframes sink {
  from { opacity: 1; transform: perspective(800px) translate3d(0,-32px,0); }
  72% { opacity: .12; transform: perspective(800px) translate3d(0,26px,-280px); }
}
@media (prefers-reduced-motion: reduce) {
  .stream-pause { display: none; }
  .stream-layer .stream-float .stream-item { filter: none; opacity: 1; transform: none; }
}
@media (max-width: 740px) {
  .stream-scene { mask-image: linear-gradient(transparent, black 8%, black 92%, transparent); }
  .stream-pause, .stream-dialog > form button { width: 44px; height: 44px; }
  .stream-dialog { box-sizing: border-box; width: calc(100vw - 24px); max-width: none; }
  .stream-foreground .stream-item { padding: 8px; gap: 16px; font-size: calc(18px * var(--font-scale, 1)); }
  .stream-foreground .stream-status { font-size: calc(10px * var(--font-scale, 1)); }
  .stream-foreground .stream-mark { width: 28px; }
  .stream-layer .stream-float .stream-item { filter: none; min-height: 56px; }
}
/* Stale work is a quiet reminder, below work that needs attention. */
.stream-stale .stream-item { gap: 12px; padding: 8px; font-size: calc(16px * var(--font-scale, 1));
  font-weight: 560; line-height: 1.3; letter-spacing: -.02em; }
.stream-stale .stream-status { font-size: calc(10px * var(--font-scale, 1)); }
.stream-stale .stream-mark,
.stream-stale .stream-avatar .avatar, .stream-stale .stream-avatar .avatar-img { width: 23px; }
.stream-stale .stream-avatar .avatar, .stream-stale .stream-avatar .avatar-img { height: 23px; }
@media (max-width: 640px) {
  .stream-view { margin-inline: -12px; }
}
`;

type HistoryEntry = {
  author: string;
  created_at: string;
  status: string;
  stage: string | null;
  line: string | null;
  goal: string | null;
  summary: string | null;
  next_step: string | null;
};

async function board(pool: pg.Pool, w: string, historyScope?: "active" | "all", linkedItem?: string) {
  await expireItems(pool, w);
  const history = historyScope ? `ARRAY(
    SELECT row_to_json(entry) FROM (
      SELECT author,created_at,status,stage,line,goal,summary,next_step
      FROM card_history WHERE workspace_id=c.workspace_id AND card_id=c.id
      ${historyScope === "active" ? "AND c.status<>'done'" : ""}
      ORDER BY created_at DESC,id DESC LIMIT 100
    ) entry
  ) AS history,` : "";
  const cards = (
    await pool.query(
      `SELECT c.*,${history}COALESCE(c.bot_name, b.name) AS bot_name,b.removed AS bot_removed,a.sha256 AS avatar_hash,a.color AS avatar_color,CASE WHEN q.answered_at IS NULL THEN q.id END AS question_id,q.answer,q.decision,q.edited_text,q.question,q.options,q.context,q.asked_at FROM cards c LEFT JOIN bots b ON b.workspace_id=c.workspace_id AND b.id=c.bot_id LEFT JOIN bot_avatars a ON a.workspace_id=c.workspace_id AND a.bot_name=COALESCE(c.bot_name,b.name) LEFT JOIN questions q ON q.workspace_id=c.workspace_id AND q.card_id=c.id AND (q.answered_at IS NULL OR c.kind='item') WHERE c.workspace_id=$1 AND c.status<>'todo' AND (c.status='done' OR b.removed IS NOT TRUE) AND (c.status<>'done' OR (c.id=$2 AND c.kind='item') OR c.id IN (SELECT id FROM cards WHERE workspace_id=$1 AND status='done' ORDER BY updated_at DESC,id LIMIT 100)) ORDER BY GREATEST(c.updated_at,q.asked_at) DESC,c.id`,
      [w, linkedItem],
    )
  ).rows;
  // Keep the board labels and show the full edit only in Approved text.
  for (const card of cards) {
    if (card.decision === "approve") card.answer = "Approved";
    if (card.decision === "approve_edited") card.answer = "Approved with edits";
    if (card.decision === "reject") card.answer = card.answer.replace(/^Dismiss/, "Rejected");
  }
  const bots = (
    await pool.query(
      "SELECT b.id,b.name,a.sha256 AS avatar_hash,a.color AS avatar_color FROM bots b LEFT JOIN bot_avatars a ON a.workspace_id=b.workspace_id AND a.bot_name=b.name WHERE b.workspace_id=$1 AND NOT b.removed ORDER BY b.name",
      [w],
    )
  ).rows;
  return { cards, bots };
}
async function taskOwners(pool: pg.Pool, workspace: string, url: string) {
  const push = await getWebhook(pool, workspace);
  const { rows } = await pool.query(
    `WITH owners AS (
       SELECT id,NULL::text AS bot_name FROM bots WHERE workspace_id=$1 AND NOT removed
       UNION
       SELECT bot_id,bot_name FROM cards WHERE workspace_id=$1 AND bot_name IS NOT NULL
     )
     SELECT b.id,b.name AS client,o.bot_name,COALESCE(o.bot_name,b.name) AS owner,a.sha256,
       COALESCE(o.bot_name,b.name)=ANY($2::text[]) OR EXISTS (
         SELECT 1 FROM mcp_subscriptions s WHERE s.workspace_id=b.workspace_id AND s.bot_id=b.id
           AND s.name='card.task_assigned' AND s.resource=$3 AND NOT s.arguments ? 'workstream_id'
           AND (s.arguments->>'owner'=COALESCE(o.bot_name,b.name)
             OR (o.bot_name IS NULL AND NOT s.arguments ? 'owner')) AND ${activeSubscription}
       ) AS connected
     FROM owners o JOIN bots b ON b.id=o.id AND b.workspace_id=$1 AND NOT b.removed
     LEFT JOIN bot_avatars a ON a.workspace_id=b.workspace_id AND a.bot_name=COALESCE(o.bot_name,b.name)
     ORDER BY b.name,b.id,o.bot_name NULLS FIRST`,
    [workspace, push.active ? push.owners : [], pushKey() ? url + "/mcp" : null],
  );
  return rows;
}
export function mountBoard(app: Express, pool: pg.Pool, config: Config, events: BoardEvents, options: { keepaliveMs?: number; limits: Limits }) {
  const key = process.env.SIMA_TRANSCRIBE_API_KEY?.trim();
  const endpoint = process.env.SIMA_TRANSCRIBE_URL?.trim();
  if (!key || !endpoint) app.all("/api/transcribe", (_req, res) => res.sendStatus(404));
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
      ".avatar-c-" + r.color.slice(1) + "{border-left-color:" + r.color + ";--bot-color:" + r.color + "}"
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
    // Open a linked revision even when Stream hides Done or the item is past the first 100.
    const linkedItem = z.uuid().safeParse(req.query.item).data;
    const streamView = !linkedItem && req.cookies.sima_stream !== "0";
    const showDoneInStream = req.cookies.sima_stream_done === "1";
    const { cards, bots } = await board(pool, s.workspace_id, streamView && !showDoneInStream ? "active" : "all", linkedItem);
    const owners = await taskOwners(pool, s.workspace_id, config.PUBLIC_URL);
    const idsByName = new Map<string, string[]>();
    for (const { name, id } of bots) {
      const ids = idsByName.get(name);
      if (ids) ids.push(id);
      else idsByName.set(name, [id]);
    }
    const suffixes = new Map<string, string>();
    for (const ids of idsByName.values()) {
      if (ids.length < 2) continue;
      const unique = new Set(ids.map(id => id.slice(-8))).size === ids.length;
      for (const id of ids) suffixes.set(id, unique ? id.slice(-8) : id);
    }
    const connectionLabel = (id: string, client?: string) => {
      const label = [client, suffixes.get(id)].filter(Boolean).join(" · ");
      return label ? '<small>' + e(label) + '</small>' : '';
    };
    const notes = await pool.query(
      `SELECT DISTINCT ON (card_id) card_id,body,sent_call IS NOT NULL AS read
       FROM owner_messages WHERE workspace_id=$1 AND kind='follow_up' AND card_id=ANY($2::uuid[])
       ORDER BY card_id,created_at DESC,id DESC`,
      [s.workspace_id, cards.map(card => card.id)],
    );
    const latestNote = new Map(notes.rows.map(note => [note.card_id, note]));
    const theme = await readBoardTheme(pool, s.workspace_id);
    const setupUrl = e(config.PUBLIC_URL + "/mcp.");
    const setupText = e(setup(config.PUBLIC_URL)).replace(
      setupUrl,
      () => '<span class="setup-url">' + setupUrl + "</span>",
    );
    const botSetup = (location: "settings" | "welcome") => `
      <div class="setup-block">
        <ol>
          <li>Copy the bot instructions. Paste them into your bot. If you use several Grok Bots, tell only one of them.</li>
          <li>Approve access when your bot connects to sima.</li>
          <li>Setup is complete. Your bot's cards appear on this board.</li>
        </ol>
        <p class="setup-note">If your bot cannot add connectors, add <code class="setup-url">${e(config.PUBLIC_URL)}/mcp</code> in its settings. Then tell it "Set up sima".</p>
        <button class="copy-button" type="button">
            <svg class="copy-icon" aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="8" y="8" width="12" height="13" rx="2"/><path d="M16 8V5a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h2"/></svg>
            <svg class="check-icon" aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12 4 4L19 6"/></svg>
            Copy bot instructions
        </button>
        <span class="sr-only" role="status" aria-live="polite"></span>
        <details><summary>Bot instructions</summary>
          <pre><code${location === "settings" ? ' id="setup-text"' : ' data-setup-text'}>${setupText}</code></pre>
        </details>
      </div>`;
    const hidden =
      '<input type="hidden" name="csrf" value="' + e(s.csrf) + '">';
    const form = (action: string, body: string) =>
      '<form method="post" action="' +
      action +
      '">' +
      hidden +
      body +
      "</form>";
    const composer = `<dialog class="task-dialog settings-panel" aria-labelledby="task-heading">
      <form method="post" action="/api/tasks">${hidden}
        <div class="settings-heading"><h2 id="task-heading">New task</h2>
          <button type="button" class="settings-close" aria-label="Close new task">&times;</button>
        </div>
        ${owners.length ? `<fieldset><legend>Bot</legend><div class="task-bots">${owners.map((bot, index) =>
          '<label><input type="radio" name="bot_id" value="' + e(bot.id) + '"' +
          (bot.bot_name ? ' data-name="' + e(bot.bot_name) + '"' : '') +
          ' data-hint="' + (bot.connected ? '' : e(bot.owner) + ' reads new tasks on its next check.') + '"' +
          (index ? '' : ' checked') + ' required>' + botBadge(bot.owner, bot.sha256) +
          connectionLabel(bot.id, bot.bot_name ? bot.client : undefined) + '</label>'
        ).join("")}</div></fieldset>
        <small class="task-hint" role="status"></small>
        <div><label for="task-title">Title</label>
          <div class="voice-input"><input id="task-title" name="title" required maxlength="200">${mic}</div></div>
        <div><label for="task-goal">Goal <small>(optional)</small></label>
          <div class="voice-input"><input id="task-goal" name="goal" maxlength="200">${mic}</div></div>
        <button class="primary">Create task</button>`
        : '<p>Connect a bot in Settings to create a task.</p>'}
        <small role="alert"></small>
      </form>
    </dialog>`;
    const emptyBoard = "Cards appear here when a bot asks you something.";
    const columns = [
      ["input", "Needs your input", cards.length ? "Nothing needs you" : emptyBoard],
      ["progress", "In progress", "No active work"],
      ["review", "In review / Blocked", "Nothing in review or blocked"],
      ["done", "Done", "Nothing finished yet"],
    ];
    const now = Date.now();
    type Card = (typeof cards)[number];
    const isStale = (c: Card) => c.status === "progress" && now - c.updated_at.getTime() >= STALE_AFTER_MS;
    const renderStages = (c: Card) => {
      if (!c.stages?.length) return "";
      const steps = c.stages.map((name: string, i: number) => {
        const state = i === c.stage_index ? ' aria-current="step"' : i < c.stage_index ? ' class="complete"' : '';
        return '<li' + state + '>' + e(name) + '</li>';
      });
      const age = relativeAge(c.stage_updated_at, now).replace(" ago", "").replace("just now", "<1m");
      return '<div class="stages"><ol aria-label="Stages">' + steps.join("") + '</ol>' +
        '<small data-stage-at="' + c.stage_updated_at.getTime() + '">in stage ' + e(age) + '</small></div>';
    };
    const renderHistory = (id: string, entries: HistoryEntry[]) => {
      if (!entries.length) return "";
      const timeline = entries.map((entry, index) => {
        const previous = entries[index + 1];
        const time = new Date(entry.created_at).toISOString();
        const status = columns.find(([key]) => key === entry.status)?.[1];
        return '<li><small><b>' + e(entry.author) + '</b> · <time datetime="' + time + '">' +
          time.slice(0, 16).replace("T", " ") + ' UTC</time></small>' +
          '<small>' + e(status) + (entry.stage ? ' · ' + e(entry.stage) : '') + '</small>' +
          (entry.line ? '<div>' + renderMarkdown(entry.line, "web") + '</div>' : '') +
          (entry.goal && entry.goal !== previous?.goal ? '<div><b>Goal</b> ' + e(entry.goal) + '</div>' : '') +
          (entry.summary && entry.summary !== previous?.summary ? '<div><b>Done</b> ' + renderMarkdown(entry.summary, "web") + '</div>' : '') +
          (entry.next_step && entry.next_step !== previous?.next_step ? '<div><b>Next</b> ' + e(entry.next_step) + '</div>' : '') +
          '</li>';
      });
      return '<details class="history" id="history-' + e(id) + '"><summary>History</summary><ol>' + timeline.join("") + '</ol></details>';
    };
    const byId = new Map(cards.map(card => [card.id, card]));
    const renderApproval = (c: Card) => {
      const previous = byId.get(c.revision_of);
      const link = c.revision_of && (streamView || !previous ? '/?item=' + c.revision_of : '') + '#item-' + c.revision_of;
      return (link ? '<a class="revision" href="' + e(link) + '"' + (link.startsWith('/') ? ' target="_blank" rel="noopener"' : '') +
        '>Revision of ' + e(previous?.subject ?? c.revision_of) + '</a>' : '') +
        '<div class="proposal question-context" id="proposal-' + e(c.id) + '" role="region" aria-label="Proposal" tabindex="0">' +
        renderMarkdown(c.context, "web") + '</div>' +
        (c.question_id ? form("/api/items/" + c.id + "/decision", `
          <fieldset data-mode="choose">
            <button class="primary" name="decision" value="approve">Approve</button>
            <button type="button" data-show="edit">Edit</button>
            <button type="button" data-show="reject">Reject</button>
          </fieldset>
          <fieldset data-mode="edit" hidden disabled>
            <textarea name="edited_text" aria-label="Edit proposal" maxlength="8000" required>
${e(c.artifact)}</textarea>
            <button class="primary" name="decision" value="approve_edited">Approve with edits</button>
            <button type="button" data-show="choose">Cancel</button>
          </fieldset>
          <fieldset data-mode="reject" hidden disabled>
            <textarea name="reason" aria-label="Reason (optional)" placeholder="Reason (optional)" maxlength="2000"></textarea>
            <button name="decision" value="reject">Confirm rejection</button>
            <button type="button" data-show="choose">Cancel</button>
          </fieldset>
          <small role="alert"></small>`) : '') +
        (c.edited_text ? '<details class="result" id="result-' + e(c.id) + '"><summary>Approved text</summary><div>' +
          renderMarkdown(c.edited_text, "web") + '</div></details>' : '');
    };
    const renderCard = (c: Card) => {
      const note = latestNote.get(c.id);
      const noteLabel = "Send a note to " + e(c.bot_name);
      const pendingContext = c.context_requested_at !== null;
      const item = c.kind === "item";
      const canRequestContext = c.bot_id !== null && !c.bot_removed;
      const canRequestStatus = canRequestContext && c.kind === "thread" && (c.status === "progress" || c.status === "review");
      const pendingAt = c.status_request_pending_at;
      const requestedAt = pendingAt && now - pendingAt.getTime() >= STATUS_PENDING_SECONDS * 1000 ? pendingAt : c.status_requested_at;
      const retryMs = requestedAt ? requestedAt.getTime() + STATUS_COOLDOWN_SECONDS * 1000 - now : 0;
      const color = avatarColor.test(c.avatar_color ?? "") ? ' class="avatar-c-' + c.avatar_color.slice(1) + '"' : '';
      const structured = c.goal || c.summary || c.next_step || c.deliverable !== null;
      const summary = c.bot_removed && c.live_line === "bot removed" ? null : c.summary;
      const doneHtml = summary ? renderMarkdown(summary, "web") : c.live_line && renderMarkdown(c.live_line);
      return '<article' + color + (item ? ' id="item-' + e(c.id) + '"' : '') + '>' +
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
      (c.goal ? '<div class="card-goal" title="' + e(c.goal) + '"><b>Goal</b> ' + e(c.goal) + '</div>' : '') +
      (c.assigned_at && !c.assigned_seen_at && c.status !== "done"
        ? '<div class="waiting">Waiting for ' + e(c.bot_name) + ' to pick up</div>' : '') +
      (doneHtml ? '<div class="live-line">' + (structured ? '<b>Done</b> ' : '') + doneHtml + '</div>' : '') +
      renderStages(c) +
      (c.question_id && !item ? '<div class="question">' + renderMarkdown(c.question) + '</div>' : '') +
      (c.decision_kind ? renderApproval(c) : c.question_id || item ? '<div class="question-context">' + renderMarkdown(c.context ?? "") + "</div>" : "") +
      (item && c.answer && !c.live_line ? '<div class="live-line">' + e(c.answer) + '</div>' : '') +
      (c.question_id && !c.decision_kind
        ? form(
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
            '<input type="hidden" name="freeText" value="1"><div class="voice-input"><input aria-label="Your answer" name="answer" required maxlength="2000" placeholder="Your answer">' + mic + '</div><button>Answer</button>',
          )
        : "") +
      (c.next_step ? '<div class="card-next" title="' + e(c.next_step) + '"><b>Next</b> ' + e(c.next_step) + '</div>' : '') +
      (c.deliverable !== null ? '<details class="result" id="result-' + e(c.id) + '"><summary>Result</summary><div>' +
        renderMarkdown(c.deliverable, "web") + '</div></details>' : '') +
      renderHistory(c.id, c.history) +
      (c.context_text !== null
        ? '<details class="context"><summary>Context</summary><p>' + e(c.context_text) + '</p></details>'
        : '') +
      (note ? '<div class="owner-note">' + e(note.body) + ' <small>' + (note.read ? 'Read' : 'Sent') + '</small></div>' : '') +
      (canRequestContext && c.kind === "thread" && c.status !== "done" ?
        form("/api/cards/" + c.id + "/messages",
          '<div class="voice-input"><input aria-label="' + noteLabel + '" name="body" required maxlength="2000" placeholder="' + noteLabel + '">' + mic + '</div>' +
          '<button>Send</button><small role="alert"></small>') : '') +
      (isStale(c)
        ? staleMark(c.updated_at, now) : '') +
      '<div class="card-footer"' + (c.status === "progress" ? ' data-updated="' + e(String(c.updated_at.getTime())) + '"' : '') + '>' + botBadge(c.bot_name, c.avatar_hash) +
      '<small class="age">' + relativeAge(c.live_line_at ?? c.updated_at) + '</small>' +
      (canRequestStatus ? form("/api/cards/" + c.id + "/status-request",
        '<button class="status-request" aria-live="polite"' +
        (retryMs > 0 ? ' disabled data-retry-ms="' + retryMs + '">Requested recently' : '>Request update') + '</button>') : '') + '</div>' +
      (c.creator_name !== c.bot_name ? '<small class="creator">Creator: ' + e(c.creator_name) + '</small>' : '') +
      "</article>";
    };
    const renderColumn = ([key, label, empty]: string[]) => {
      const stageCards = cards.filter(c => c.status === key);
      return '<section class="board-column column-' + key + '"><h2><span class="status-dot" aria-hidden="true"></span>' +
        label + ' <span class="count">' + stageCards.length + "</span></h2>" +
        '<div class="column-cards" tabindex="0" role="region" aria-label="' + e(label) + ' cards">' +
        (stageCards.length ? stageCards.map(renderCard).join("") : '<p class="column-empty empty-' + key + '">' + empty + '</p>') +
        "</div></section>";
    };
    const renderThought = (c: Card, index: number) => {
      const label = columns.find(([key]) => key === c.status)![1];
      const status = isStale(c) ? staleLabel(c.updated_at, now) : label;
      const symbol = c.status === "input"
        ? '<path d="M7 8a5 5 0 1 1 7 4.6Q12 13.5 12 16m0 4v.1"/>'
        : '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>';
      const color = avatarColor.test(c.avatar_color ?? "") ? " avatar-c-" + c.avatar_color.slice(1) : "";
      return '<div class="stream-float' + color + '" data-card-id="' + e(c.id) + '" data-status="' + e(c.status) +
        '" data-depth="' + index % 3 + '">' +
        '<button type="button" class="stream-item" aria-haspopup="dialog" title="' + e(c.subject) + '">' +
        (c.bot_name ? '<span class="stream-avatar" title="' + e(c.bot_name) + '">' + botBadge(c.bot_name, c.avatar_hash) + '</span>' : '<span class="stream-mark" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">' +
        symbol + '</svg></span>') + '<span class="stream-copy"><span class="stream-subject">' + e(c.subject) + '</span>' +
        '<span class="stream-status">' + status + '</span></span></button>' +
        '<dialog class="stream-dialog" closedby="any" aria-label="' + e(c.subject) + '">' +
        '<form method="dialog"><span class="status-dot" aria-hidden="true"></span>' + label +
        '<button aria-label="Close card">&times;</button></form>' + renderCard(c) + '</dialog></div>';
    };
    const renderStream = () => {
      const attention: Card[] = [], stale: Card[] = [], flowing: Card[] = [], done: Card[] = [];
      for (const c of cards) {
        if (c.status === "input") attention.push(c);
        else if (isStale(c)) stale.push(c);
        else if (c.status === "done") { if (showDoneInStream) done.push(c); }
        else flowing.push(c);
      }
      return '<button type="button" class="stream-pause" aria-label="Pause stream" title="Pause stream">' +
        '<svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="currentColor">' +
        '<path d="M4 2h3v12H4zM9 2h3v12H9z"/><path d="M4 2l10 6-10 6z"/></svg></button>' +
        '<div class="stream-space">' + streamScene + '<section class="stream-attention stream-foreground" aria-label="Needs attention">' +
        attention.map(renderThought).join("") + '</section><section class="stream-layer" aria-label="Stream">' +
        flowing.concat(done).map(renderThought).join("") + '</section><section class="stream-stale stream-foreground" aria-label="Stale">' +
        stale.map(renderThought).join("") + '</section><p class="stream-empty">' + emptyBoard + '</p></div>';
    };
    res.send(
      page(
        '<header><div class="brand">' + logo + "<h1>sima</h1></div>" +
          '<div class="header-actions"><button type="button" class="new-task primary" aria-haspopup="dialog">New task</button>' + settingsButtonHtml + form("/logout", "<button>Sign out</button>") + "</div>" +
          "</header>" +
          '<div id="answer-banner" class="answer-banner" role="alert" hidden><span class="answer-banner-text"></span><button type="button" class="answer-banner-dismiss" aria-label="Dismiss">&times;</button></div>' +
          (streamView ? '<main class="stream-view" aria-label="Stream"' : '<main class="board-columns" aria-label="Work board"') +
          (key && endpoint ? ' data-transcribe="/api/transcribe"' : '') + ' data-now="' + e(String(now)) + '">' +
          (streamView ? renderStream() : columns.map(renderColumn).join("")) +
          '</main><details class="board-details"><summary>Connected apps (' + bots.length + ')</summary><div class="board-panel">' +
          (bots.length ? "" : "<p>No apps connected yet.</p>") +
          bots
            .map((b) =>
              form("/api/bots/" + b.id, botBadge(b.name, b.avatar_hash) + connectionLabel(b.id) + " <button>Remove</button>"),
            )
            .join("") +
          '</div></details>' + settingsPanelHtml(
            '<button type="button" class="settings-row stream-toggle" data-cookie="sima_stream" role="switch" aria-checked="' + streamView + '">Stream view</button>' +
            '<button type="button" class="settings-row stream-toggle stream-toggle-nested" data-cookie="sima_stream_done" role="switch" aria-checked="' + showDoneInStream + '"' + (streamView ? '' : ' disabled') + '>Show Done in Stream</button>' +
            `<div class="board-panel"><h2>Bot setup</h2>${botSetup("settings")}</div>`,
          ) + (bots.length === 0 && cards.length === 0 ?
            `<dialog class="get-started-dialog settings-panel" closedby="any" aria-label="Get started">
              <form method="dialog">
                <div class="settings-heading"><h2>Get started</h2>
                  <button class="settings-close" aria-label="Close Get started">&times;</button>
                </div>
                ${botSetup("welcome")}
                <button class="primary">Got it</button>
              </form>
            </dialog>` : "") + composer + '<script src="/refresh.js"></script>',
        "board",
        { themeVersion: boardThemeVersion(theme), mode: boardThemeSettings(theme).mode },
      ),
    );
  });
  app.get("/refresh.js", (_req, res) =>
    res
      .type("js")
      .send(
        `${voiceJs}
        document.querySelector('.get-started-dialog')?.showModal();
        document.querySelectorAll('.setup-block').forEach(block => {
          const copy = block.querySelector('.copy-button');
          const code = block.querySelector('pre code');
          const status = block.querySelector('[role=status]');
          let reset;
          copy.addEventListener('click', async () => {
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
              code.closest('details').open = true;
              const range = document.createRange();
              range.selectNodeContents(code);
              const selection = window.getSelection();
              selection.removeAllRanges();
              selection.addRange(range);
              status.textContent = 'Setup text selected. Copy it manually.';
            }
          });
        });
        const main = document.querySelector('main[data-now]');
        const composer = document.querySelector('.task-dialog');
        const taskHint = () => {
          const choice = composer.querySelector('input:checked');
          if (choice) composer.querySelector('.task-hint').textContent = choice.dataset.hint;
        };
        document.querySelector('.new-task').addEventListener('click', () => {
          taskHint();
          composer.showModal();
        });
        composer.addEventListener('change', taskHint);
        composer.addEventListener('click', event => {
          if (event.target.closest('.settings-close')) composer.close();
        });
        composer.addEventListener('close', () => {
          composer.querySelector('form').reset();
          composer.querySelector('[role=alert]').textContent = '';
        });
        main.addEventListener('click', event => {
          const button = event.target.closest('[data-show]');
          if (!button) return;
          const form = button.form;
          const mode = button.dataset.show;
          form.reset();
          form.querySelector('[role=alert]').textContent = '';
          for (const group of form.querySelectorAll('fieldset')) {
            group.hidden = group.disabled = group.dataset.mode !== mode;
          }
          form.closest('article').querySelector('.proposal').hidden = mode === 'edit';
          form.querySelector('fieldset:enabled :is(textarea,button)').focus();
        });
        const postedForms = new Set();
        let newTaskForm;
        document.addEventListener('submit', async event => {
          const form = event.target;
          const task = composer.contains(form);
          const approval = form.matches('form[action$="/decision"]');
          const contextDraft = form.matches('form[action$="/context-request"]') && form.closest('article').querySelector(approvalDraft);
          if (!task && !approval && !contextDraft && !form.matches('form[action$="/messages"]')) return;
          event.preventDefault();
          if (form.ariaBusy === 'true') return;
          const { csrf, ...fields } = Object.fromEntries(new FormData(form, event.submitter));
          if (form.querySelector('input[data-voice]')) fields.source = 'voice';
          if (task) {
            const name = form.querySelector('input:checked').dataset.name;
            if (name) fields.bot_name = name;
            if (!fields.goal) delete fields.goal;
          }
          const error = (contextDraft ? contextDraft.form : form).querySelector('[role=alert]');
          error.textContent = '';
          form.ariaBusy = 'true';
          const controls = Array.from(form.elements).filter(control => !control.disabled);
          for (const control of controls) control.disabled = true;
          try {
            const response = await fetch(form.action, {
              method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
              body: JSON.stringify(fields), signal: AbortSignal.timeout(15000)
            });
            if (!response.ok) {
              error.textContent = response.status === 429 ? 'Too many posts. Try again in a minute.'
                : response.status === 400 ? 'Enter text in the required fields.'
                : response.status === 404 ? 'This card or bot is no longer available.'
                : 'Could not save. Check your session and try again.';
              return;
            }
            const result = await response.json();
            form.reset();
            if (task) {
              newTaskForm = 'form[action="/api/cards/' + result.workstream_id + '/messages"]';
              composer.close();
            }
            if (contextDraft) {
              const badge = document.createElement('span');
              badge.className = 'context-requested';
              badge.textContent = 'Context requested';
              form.closest('.card-heading').after(badge);
              form.remove();
            } else if (approval) {
              const article = form.closest('article');
              article.querySelector('.proposal').hidden = false;
              form.replaceWith('Decision recorded');
              article.closest('dialog')?.close();
              if (main.matches('.board-columns')) postedForms.add('#' + article.id);
            } else if (main.matches('.board-columns')) {
              postedForms.add(task ? newTaskForm : 'form[action="' + form.getAttribute('action') + '"]');
            }
          } catch {
            error.textContent = 'Could not confirm delivery. Check the board before sending again.';
            return;
          } finally {
            form.removeAttribute('aria-busy');
            for (const control of controls) control.disabled = false;
          }
          signal();
        });
        // Live refreshes replace the forms. Keep feedback by card action until it expires.
        const requests = new Map();
        const showRequest = (action, button = main.querySelector('form[action="' + action + '"] .status-request')) => {
          const label = requests.get(action)?.label;
          if (!button || (!label && !button.disabled)) return;
          button.disabled = !!label;
          button.textContent = label || 'Request update';
        };
        const setRequest = (action, label, ms = 0, button) => {
          const previous = requests.get(action);
          const until = Date.now() + ms;
          if (!previous || until > previous.until) {
            clearTimeout(previous?.timer);
            const timer = ms && setTimeout(() => {
              requests.delete(action);
              showRequest(action);
            }, ms);
            requests.set(action, { label, until, timer });
          }
          showRequest(action, button);
        };
        const restoreRequest = button => {
          const action = button.form.getAttribute('action');
          if (button.dataset.retryMs) setRequest(action, 'Requested recently', Number(button.dataset.retryMs), button);
          else showRequest(action, button);
        };
        main.querySelectorAll('.status-request').forEach(restoreRequest);
        main.addEventListener('submit', async event => {
          const form = event.target;
          const button = form.querySelector('.status-request');
          if (!button) return;
          event.preventDefault();
          if (button.disabled) return;
          const action = form.getAttribute('action');
          setRequest(action, 'Requesting…');
          try {
            const response = await fetch(form.action, {
              method: 'POST', headers: { Accept: 'application/json' },
              body: new URLSearchParams(new FormData(form)), signal: AbortSignal.timeout(35000)
            });
            if (!response.ok) throw new Error();
            const { ok, result, retry_after_seconds } = await response.json();
            if (ok && (result === 'sent' || result === 'cooldown')) {
              const seconds = result === 'sent' ? ${STATUS_COOLDOWN_SECONDS} : retry_after_seconds;
              setRequest(action, result === 'sent' ? 'Requested' : 'Requested recently', seconds * 1000);
            } else {
              setRequest(action, ok ? 'No push webhook for this bot' : 'Push failed. Try again.', 3000);
            }
          } catch {
            setRequest(action, 'Request failed. Try again.', 3000);
          }
        });
        const streamToggle = document.querySelector('[data-cookie=sima_stream]');
        const doneToggle = document.querySelector('[data-cookie=sima_stream_done]');
        let renderedDone = doneToggle.getAttribute('aria-checked');
        const streamPreference = () => streamToggle.getAttribute('aria-checked') + doneToggle.getAttribute('aria-checked');
        document.querySelectorAll('.stream-toggle').forEach(toggle => toggle.addEventListener('click', () => {
          const on = toggle.getAttribute('aria-checked') !== 'true';
          document.cookie = toggle.dataset.cookie + '=' + (on ? '1' : '0') +
            '; Path=/; SameSite=Lax; Max-Age=31536000' +
            (location.protocol === 'https:' ? '; Secure' : '');
          toggle.setAttribute('aria-checked', String(on));
          if (toggle === streamToggle) {
            doneToggle.disabled = !on;
            if (url.searchParams.has('item')) {
              url.searchParams.delete('item');
              history.replaceState(history.state, '', url);
            }
          }
          toggle.closest('dialog').close();
          signal();
        }));
        main.addEventListener('click', event => {
          const item = event.target.closest('.stream-item');
          if (item) item.nextElementSibling.showModal();
          const pause = event.target.closest('.stream-pause');
          if (pause) {
            const paused = main.classList.toggle('paused');
            pause.title = paused ? 'Play stream' : 'Pause stream';
            pause.setAttribute('aria-label', pause.title);
            playStream();
          }
        });
        const reduced = matchMedia('(prefers-reduced-motion: reduce)');
        const places = new WeakMap();
        let paint, current, frame, lastTime, elapsed = 0;
        const tick = now => {
          const dt = clamp((now - lastTime) / 1000, 0, .1);
          elapsed += dt;
          lastTime = now;
          paint(dt);
          frame = requestAnimationFrame(tick);
        };
        const playStream = () => {
          cancelAnimationFrame(frame);
          if (!paint || reduced.matches || main.classList.contains('paused') || document.hidden) return;
          lastTime = performance.now();
          frame = requestAnimationFrame(tick);
        };
        document.addEventListener('visibilitychange', playStream);

        // Cache both geometry and travel on the keyed wrappers. The animation
        // loop reads only these numbers, never layout or computed styles.
        const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
        const translate = (x,y) => 'translate3d(' + x.toFixed(2) + 'px,' + y.toFixed(2) + 'px,0)';
        const sampleCurrent = (space, width, sheet, mobile, middle, step, offsets) => {
          // A bundle of filaments fans out and folds back on itself. Sample
          // each line once at layout time, including the particle trajectories.
          const extent = mobile ? sheet : width;
          const paths = [...space.querySelectorAll('.stream-scene path')].map((path, i, all) => {
            const f = (i - 3) / (all.length - 4) * 2 - 1;
            const samples = [];
            let d = '';
            for (let k = 0; k <= 100; k++) {
              const u = k / 100, s = u * extent;
              const across = middle(u) + (i < 3 ? mobile ? 0 : offsets[i] :
                (mobile ? width * .26 : step) * (f * (.82 + .4 * Math.cos(u * 9 + .7)) +
                .56 * Math.sin(u * 7 + f * 3.6) + .14 * Math.cos(u * 12 - f * 5)));
              samples.push(across);
              d += (k ? 'L' : 'M') + (mobile ? [across.toFixed(1),s.toFixed(1)] : [s.toFixed(1),across.toFixed(1)]);
            }
            path.setAttribute('d', d);
            return samples;
          });
          const particles = Array.from(space.querySelectorAll('.stream-scene i'), (node, i) => ({
            node, line: paths[i * 17 % paths.length], phase: i * .618034 % 1,
            speed: (mobile ? 48 : 70) + i % 7 * 13, size: .48 + (i % 5) * .2
          }));

          const draw = () => {
            for (const {node,line,phase,speed,size} of particles) {
              const u = (phase + elapsed * speed / extent) % 1;
              const k = Math.floor(u * 100), slope = line[k+1] - line[k];
              const cross = line[k] + slope * (u * 100 - k);
              const angle = Math.atan2(slope, extent / 100);
              node.style.transform = (mobile ? translate(cross, u * extent) : translate(u * extent, cross)) +
                ' rotate(' + (mobile ? Math.PI / 2 - angle : angle) + 'rad) scale(' + size + ')';
              node.style.opacity = Math.min(.75 * size, u * 20, (1-u) * 20);
            }
          };
          return {space, width, sheet, step, draw};
        };
        const layoutStream = (animate = false, resetTracks = false) => {
          const space = main.querySelector('.stream-space');
          if (!space) {
            current = paint = null;
            playStream();
            return;
          }
          space.classList.add('placed');
          const width = space.clientWidth, height = main.clientHeight;
          const mobile = width <= 740, still = reduced.matches;
          const focus = document.activeElement;
          const measure = layer => Array.from(space.querySelector(layer).children, node => {
            const prev = places.get(node);
            return {node, w: node.offsetWidth, h: node.offsetHeight, prev, hover: prev?.hover,
              focus: focus === node.firstElementChild};
          });
          const attention = measure('.stream-attention'), stale = measure('.stream-stale'), back = measure('.stream-layer');
          const front = [...attention, ...stale];
          const widest = Math.max(1, ...front.map(t => t.w));
          const tallest = Math.max(60, ...front.map(t => t.h));
          const span = Math.max(160, ...back.map(t => t.w));
          const depth = Math.max(56, ...back.map(t => t.h));
          const capacity = mobile ? 1 : Math.max(1, Math.floor((width - 32) / (widest + 32)));
          const above = Math.ceil(attention.length / capacity);
          const below = Math.ceil(stale.length / capacity);
          const row = tallest + (mobile ? 28 : 48);
          const lanes = mobile ? 1 : 3;
          const gap = mobile ? depth + 24 : span + 64;
          const step = depth + Math.min(span * .27, 70) + 12;
          const head = (mobile ? above : Math.max(0, above - 1)) * row;
          const length = mobile ? Math.max(220, height - head - below * row, still ? back.length * gap : 0) : width;
          const swing = Math.min(width * (mobile ? .23 : .078), 110);
          const phase = .055;
          const clearance = step + depth / 2 + 12;
          const centralHeight = Math.max(height, 2 * (clearance + swing * .54 + (front.length ? tallest + 16 : 0)));
          const center = head + centralHeight / 2;
          const perLane = Math.max(1, Math.floor(width / gap));
          const extraGroups = still && !mobile ? Math.max(0, Math.ceil(back.length / (perLane * lanes)) - 1) : 0;
          const extraHeight = extraGroups * lanes * (depth + 24);
          const sheet = mobile ? head + length + below * row : head + centralHeight + extraHeight + Math.max(0, below - (extraHeight ? 0 : 1)) * row;
          const wave = t => swing * Math.sin((phase - t) * 2 * Math.PI);
          const middle = t => mobile ? width / 2 + wave(t) : center + wave(t) * .54;
          const offsets = [0, step, -step];
          if (current?.space !== space || current.width !== width || current.sheet !== sheet || current.step !== step || current.center !== center) {
            current = {...sampleCurrent(space, width, sheet, mobile, middle, step, offsets), center};
          }

          // Put input above the current and stale work below it. Additional
          // rows extend outward without pushing either group across the wave.
          for (const [group, upper] of [[attention, true], [stale, false]]) group.forEach((t, j) => {
            const r = Math.floor(j / capacity);
            const count = Math.min(capacity, group.length - r * capacity);
            const u = (j % capacity + .5) / count;
            if (mobile) {
              t.left = clamp((width - t.w) / 2, 16, width - t.w - 16);
              t.top = (j + .5) * row + (upper ? 0 : head + length) - t.h / 2;
            } else {
              t.left = clamp(u * width - t.w / 2, 20, width - t.w - 20);
              // Reserve the full bend beneath or above the card.
              const left = (t.left - span / 2) / width, right = (t.left + t.w + span / 2) / width;
              const edge = middle(clamp(phase + (upper ? .25 : .75), left, right));
              const y = center + wave(u) * .68 + (upper ? -1 : 1) * centralHeight * .32 - t.h / 2;
              if (upper && r < above - 1) t.top = (r + .5) * row - t.h / 2;
              else if (upper) t.top = clamp(y, head + 16, Math.min(middle(left), middle(right), edge) - clearance - t.h);
              else if (r || extraHeight) t.top = head + centralHeight + extraHeight + (r + (extraHeight ? .5 : -.5)) * row - t.h / 2;
              else t.top = clamp(y, Math.max(middle(left), middle(right), edge) + clearance, sheet - t.h - 16);
            }
            t.node.style.opacity = '';
          });

          // Each track is ordered upstream to downstream. Preserve positions on
          // refresh, even when the response order changes. Reduced motion gives
          // every thought a permanent spot, extending the page when necessary.
          const tracks = Array.from({length: lanes}, () => []);
          const pad = (mobile ? depth : span) / 2 + 12;
          const speeds = mobile ? [42,34,27] : [62,44,29];
          const fadeStart = mobile ? depth / 2 - 6 : -25;
          const fadeLength = mobile ? 24 : 90;
          back.forEach((t,i) => {
            const p = t.prev;
            const returning = !resetTracks && p && !still && !p.still && p.mobile === mobile && p.lane != null;
            const lane = returning ? p.lane : i % lanes;
            t.mobile = mobile;
            t.lane = lane;
            t.still = still;
            t.length = length;
            t.depth = mobile ? p?.depth ?? i % 3 : lane;
            t.node.dataset.depth = t.depth;
            if (returning) t.s = p.s * (length / p.length);
            if (still) {
              const group = Math.floor(i / (perLane * lanes));
              const n = Math.min(perLane, Math.ceil((back.length - lane) / lanes) - group * perLane);
              t.s = mobile ? (i + .5) * length / back.length : (Math.floor(i / lanes) % perLane + .5) * width / n;
              if (!mobile && group) {
                t.extra = head + centralHeight + ((group - 1) * lanes + lane + .5) * (depth + 24);
              }
            }
            tracks[lane].push(t);
          });
          space.style.height = Math.ceil(sheet) + 'px';
          for (const [lane, track] of tracks.entries()) {
            if (!track.length || still) continue;
            const old = track.filter(t => t.s != null);
            const queued = track.filter(t => t.s == null);
            const stride = Math.max(gap + 16, (length - 2 * pad) / (track.length - .45));
            const start = track.length === 1 ? length * [.4,.61,.27][lane] :
              length - pad - Math.min(length * .18, [166,86,144][lane]);
            let next = old.length ? Math.min(-pad, ...old.map(t => t.s - gap)) : start;
            // Stagger the initial positions so the history doesn't all enter
            // together behind the active work.
            for (let j = 0; j < track.length; j++) {
              const t = track[(j + lane) % track.length];
              if (t.s != null) continue;
              t.s = next;
              next -= old.length ? gap : stride;
            }
            const done = t => t.node.dataset.status === 'done';
            // New history would normally start upstream behind every active
            // card. Give one completed card a visible slot on first enable.
            const reveal = queued.find(done);
            if (reveal && !old.some(t => done(t) && t.s >= pad && t.s <= length - pad)) {
              reveal.s = length / 2;
              const before = track.filter(t => t !== reveal && t.s < reveal.s).sort((a,b) => b.s - a.s);
              const after = track.filter(t => t !== reveal && t.s >= reveal.s).sort((a,b) => a.s - b.s);
              let edge = reveal.s;
              for (const t of before) { t.s = Math.min(t.s, edge - gap); edge = t.s; }
              edge = reveal.s;
              for (const t of after) { t.s = Math.max(t.s, edge + gap); edge = t.s; }
            }
            track.sort((a,b) => a.s - b.s);
            for (let j = track.length - 2; j >= 0; j--) track[j].s = Math.min(track[j].s, track[j+1].s - gap);
          }
          // A resolved thought can be joining a long queue. Let it fade into
          // the visible current before its next pass, even if its slot is far away.
          const moving = animate && !still && !main.classList.contains('paused');
          for (const t of [...front,...back]) {
            const p = t.prev;
            if (p && !still && p.lane === t.lane && p.left === t.left && p.top === t.top) {
              t.move = p.move;
            } else if (moving && p && !p.hidden && !t.focus) {
              t.move = {x: p.x + (p.w - t.w) / 2, y: p.y + (p.h - t.h) / 2, remaining: 1};
              if (t.s < 0) t.move.into = mobile ? length / 2 : clamp(p.x + p.w / 2 + 80, pad, width - pad);
            }
            t.prev = null;
            places.set(t.node, t);
          }
          const drawThought = (t, x, y, dt) => {
            const move = t.move;
            if (move) {
              if (!t.hover && !t.focus) move.remaining = Math.max(0, move.remaining - dt / (move.into ? 1.45 : .85));
              x += (move.x - x) * move.remaining ** 3;
              y += (move.y - y) * move.remaining ** 3;
              if (!move.remaining) t.move = null;
            }
            t.x = x;
            t.y = y;
            t.node.style.transform = translate(x,y);
          };

          paint = dt => {
            current.draw();
            for (const t of front) {
              if (!dt || t.move) drawThought(t, t.left, t.top, dt);
            }
            for (const [lane, track] of tracks.entries()) {
              for (let j = track.length - 1; j >= 0; j--) {
                const t = track[j];
                const held = t.hover || t.focus;
                if (dt && !held) {
                  t.s = Math.min(t.s + speeds[t.depth] * dt, j + 1 < track.length ? track[j+1].s - gap : Infinity);
                }
                // Tab reaches even a queued thought, also while paused. Park
                // invisible buttons offscreen so they cannot intercept taps.
                const s = t.focus ? clamp(t.s, pad, length - pad) : t.move?.into ?? t.s;
                const edge = Math.min(s, length - s);
                const fade = clamp((edge - fadeStart) / fadeLength, 0, 1);
                const opacity = still || held ? 1 : t.move?.into ? t.move.remaining : fade;
                if (!opacity) {
                  if (!t.hidden) {
                    t.node.style.transform = translate(-t.w - 30, -t.h - 30);
                    t.node.style.opacity = 0;
                    t.hidden = true;
                  }
                  continue;
                }
                t.hidden = false;
                const cross = mobile ? middle((head + s) / sheet) : middle(s / length) + offsets[lane];
                const x = mobile ? clamp(cross - t.w / 2, 16, width - t.w - 16) : s - t.w / 2;
                const y = (t.extra ?? (mobile ? head + s : cross)) - t.h / 2;
                drawThought(t, x, y, dt);
                t.node.style.opacity = opacity;
              }
              if (dt && track.length && track.at(-1).s > length - fadeStart) {
                const last = track.pop();
                last.s = track.length ? Math.min(fadeStart, track[0].s - gap) : fadeStart;
                track.unshift(last);
              }
            }
          };
          paint(0);
          playStream();
          main.querySelector('.stream-item:focus-visible')?.scrollIntoView({block: 'nearest'});
        };
        for (const type of ['pointerenter','pointerleave','focus','blur']) {
          main.addEventListener(type, event => {
            if (!event.target.matches('.stream-item') || event.pointerType === 'touch') return;
            const t = places.get(event.target.parentElement);
            if (!t) return;
            if (type === 'focus' || type === 'blur') t.focus = type === 'focus';
            else t.hover = type === 'pointerenter';
            paint(0);
          }, true);
        }
        reduced.addEventListener('change', () => layoutStream());
        new ResizeObserver(() => layoutStream()).observe(main);
        document.fonts?.ready.then(() => layoutStream());
        // Keep active work ahead of history in both visual and keyboard order.
        const doneSelector = '[data-status="done"]';
        const moveThought = (node, layer) => {
          const focused = document.activeElement;
          layer.insertBefore(node, layer.querySelector(doneSelector));
          if (node.contains(focused)) focused.focus({preventScroll: true});
        };
        const matchingLink = (root, link) => {
          // A status update can repeat the same link in a newer history entry.
          const time = link.closest('.history > ol > li')?.querySelector('time')?.dateTime;
          if (time) root = root.querySelector('time[datetime="' + time + '"]')?.closest('li');
          return root && Array.from(root.querySelectorAll('a')).find(a => a.href === link.href);
        };
        const keepPanels = (current, next) => {
          const focused = document.activeElement;
          const panelId = focused.closest('details[id],.proposal')?.id;
          const scrollTops = new Map();
          for (const panel of current.querySelectorAll('details[id][open],.proposal')) {
            if (panel.matches('.proposal') && !panel.scrollTop) continue;
            const replacement = next.querySelector('#' + panel.id);
            if (!replacement) continue;
            if (panel.matches('.proposal')) scrollTops.set(replacement, panel.scrollTop);
            else {
              replacement.open = true;
              scrollTops.set(replacement.lastElementChild, panel.lastElementChild.scrollTop);
            }
          }
          return () => {
            for (const [content, top] of scrollTops) content.scrollTop = top;
            const panel = panelId && current.querySelector('#' + panelId);
            if (!panel) return;
            const link = focused.matches('a') && matchingLink(panel, focused);
            (link || panel.querySelector('summary') || panel).focus({preventScroll: true});
          };
        };
        // Moving the card would close the modal. Keep the answer input for the same question.
        const refreshOpenCard = (dialog, columns) => {
          const thought = dialog.parentElement;
          const next = columns.querySelector('[data-card-id="' + thought.dataset.cardId + '"]');
          if (!next) {
            dialog.close();
            return;
          }
          const focused = document.activeElement;
          const restorePanels = keepPanels(dialog, next);
          const restoreFocus = () => {
            restorePanels();
            if (dialog.contains(document.activeElement)) return;
            const target = focused.matches('a') ? matchingLink(dialog, focused)
              : focused.matches('.status-request,.context-button') && dialog.querySelector('.' + focused.className + ':enabled');
            (target || dialog.querySelector('button')).focus({preventScroll: true});
          };
          const question = dialog.querySelector('form[action$="/answer"]');
          const updatedQuestion = next.querySelector('form[action$="/answer"]');
          // Leave the wrapper's layout status alone until refreshStream can move it.
          if (!dialog.querySelector('form[method=dialog]').isEqualNode(next.querySelector('form[method=dialog]')) ||
              question?.getAttribute('action') !== updatedQuestion?.getAttribute('action')) {
            if (dialog.querySelector('.context[open]')) next.querySelector('.context')?.setAttribute('open', '');
            dialog.replaceChildren(...next.querySelector('dialog').childNodes);
            dialog.querySelectorAll('.status-request').forEach(restoreRequest);
            restoreFocus();
            return;
          }
          // ask can edit the question and options without changing its ID.
          if (question) {
            for (const selector of ['.question', '.question-context']) {
              const current = dialog.querySelector(selector);
              const updated = next.querySelector(selector);
              if (current && !current.isEqualNode(updated)) current.replaceWith(updated);
            }
            if (!question.isEqualNode(updatedQuestion)) {
              question.replaceWith(updatedQuestion);
              if (question.contains(focused)) {
                const option = Array.from(updatedQuestion.querySelectorAll('button')).find(b => b.value === focused.value);
                (option || dialog.querySelector('button')).focus({preventScroll: true});
              }
            }
          }
          const article = dialog.querySelector('article');
          const updated = next.querySelector('article');
          article.className = updated.className;
          article.querySelectorAll('.card-project,.context-requested,.card-goal,.waiting,.live-line,.stages,.card-next,.result,.history,.owner-note,.stale-mark,.creator').forEach(node => node.remove());
          article.prepend(...updated.querySelectorAll('.card-project'));
          const heading = article.querySelector('.card-heading');
          heading.after(...updated.querySelectorAll('.context-requested,.card-goal,.waiting,.live-line,.stages'));
          const newHeading = updated.querySelector('.card-heading');
          if (!heading.isEqualNode(newHeading)) heading.replaceWith(newHeading);
          const footer = article.querySelector('.card-footer');
          const context = article.querySelector('.context');
          const newContext = updated.querySelector('.context');
          const noteForm = article.querySelector('form[action$="/messages"]');
          (context || noteForm || footer).before(...updated.querySelectorAll('.card-next,.result,.history'));
          if (context && newContext) context.querySelector('p').replaceWith(newContext.querySelector('p'));
          else if (newContext) (noteForm || footer).before(newContext);
          else context?.remove();
          (noteForm || footer).before(...updated.querySelectorAll('.owner-note'));
          const newNote = updated.querySelector('form[action$="/messages"]');
          if (noteForm && newNote && !noteForm.isEqualNode(newNote)) noteForm.replaceWith(newNote);
          footer.before(...updated.querySelectorAll('.stale-mark'));
          const newFooter = updated.querySelector('.card-footer');
          newFooter.querySelectorAll('.status-request').forEach(restoreRequest);
          if (!footer.isEqualNode(newFooter)) footer.replaceWith(newFooter);
          article.append(...updated.querySelectorAll('.creator'));
          restoreFocus();
        };
        // Retain the scene, pause state and each button's animation phase even
        // when live updates reorder cards or move a thought between layers.
        const refreshStream = next => {
          const kept = new Map(Array.from(main.querySelectorAll('.stream-float'), node => [node.dataset.cardId, node]));
          for (const layer of main.querySelectorAll('.stream-attention,.stream-layer,.stream-stale')) {
            for (const updated of next.querySelectorAll('.' + layer.classList[0] + ' .stream-float')) {
              const node = kept.get(updated.dataset.cardId);
              if (!node) {
                moveThought(updated, layer);
                continue;
              }
              kept.delete(node.dataset.cardId);
              if (node.parentElement !== layer || node.matches(doneSelector) !== updated.matches(doneSelector)) moveThought(node, layer);
              node.className = updated.className;
              node.dataset.status = updated.dataset.status;
              const button = node.firstElementChild;
              const replacement = updated.firstElementChild;
              if (!button.isEqualNode(replacement)) {
                button.title = replacement.title;
                button.replaceChildren(...replacement.childNodes);
              }
              if (!node.lastElementChild.isEqualNode(updated.lastElementChild)) node.lastElementChild.replaceWith(updated.lastElementChild);
            }
          }
          for (const node of kept.values()) node.remove();
        };
        const switching = () => main.matches('.stream-view') !== (streamToggle.getAttribute('aria-checked') === 'true');
        const draftFields = 'input[name=answer],input[name=body]';
        const approvalDraft = 'fieldset[data-mode=choose][hidden]';
        const hasDraft = () => main.querySelector(approvalDraft) || Array.from(main.querySelectorAll(draftFields)).some(input => input.value);
        const blocked = (allowCard = false) => {
          if (document.querySelector('form[aria-busy=true],.mic[aria-pressed=true]')) return true;
          const dialog = document.querySelector('dialog[open]');
          if (dialog) {
            const note = dialog.querySelector('input[name=body]');
            return !allowCard || !dialog.matches('.stream-dialog') || dialog.querySelector(approvalDraft) ||
              note?.value || note === document.activeElement;
          }
          return document.querySelector('input:focus:not(.stream-dialog input),button:focus-visible:not(.settings-button,.new-task,.stream-pause,.stream-item,.stream-dialog button),.copy-button.copied,.live-line :focus') ||
            (!switching() && (document.querySelector('details[open]:not(dialog *,.result,.history)') || window.getSelection()?.toString() ||
              (main.matches('.board-columns') && hasDraft())));
        };
        let clockOffset = Number(main.dataset.now) - Date.now();
        const duration = minutes => minutes < 1 ? '<1m' : minutes < 60 ? minutes + 'm' : minutes < 1440 ? Math.floor(minutes / 60) + 'h' : Math.floor(minutes / 1440) + 'd';
        const updateStaleMarks = () => {
          const now = Date.now() + clockOffset;
          let moved = false;
          main.querySelectorAll('[data-stage-at]').forEach(age => {
            age.textContent = 'in stage ' + duration(Math.floor((now - Number(age.dataset.stageAt)) / 60000));
          });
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
            mark.textContent = 'Stale · ' + duration(minutes);
            mark.title = 'No update for ' + minutes + (minutes === 1 ? ' minute' : ' minutes');
            // Progress can become stale without an event. Defer moving an
            // open dialog until close, so its controls and focus stay intact.
            const thought = footer.closest('.stream-float');
            if (thought && !thought.querySelector('dialog[open]')) {
              thought.querySelector('.stream-status').textContent = mark.textContent;
              if (thought.parentElement.matches('.stream-layer')) {
                moveThought(thought, main.querySelector('.stream-stale'));
                moved = true;
              }
            }
          });
          if (moved) layoutStream(true);
        };
        layoutStream();
        main.addEventListener('close', updateStaleMarks, true);
        updateStaleMarks();
        setInterval(updateStaleMarks, 30000);
        const revealTask = () => {
          if (!newTaskForm) return;
          const card = main.querySelector(newTaskForm)?.closest('article');
          if (!card) return;
          const dialog = card.closest('dialog');
          if (dialog) dialog.showModal();
          else card.scrollIntoView({ block: 'start', inline: 'nearest' });
          newTaskForm = undefined;
        };
        // While a full refresh is paused, show only the successful posts. Keep every draft input in place.
        const showPosts = (columns, selectors) => {
          if (!columns?.matches('.board-columns') || !main.matches('.board-columns')) return;
          for (const selector of selectors) {
            const next = columns.querySelector(selector)?.closest('article');
            if (!next) continue;
            const form = main.querySelector(selector);
            if (form?.matches('article')) {
              const column = form.closest('.board-column');
              form.remove();
              column.querySelector('.count').textContent = column.querySelectorAll('article').length;
            }
            if (form?.matches('form')) {
              const receipt = next.querySelector('.owner-note');
              if (receipt) {
                form.closest('article').querySelector('.owner-note')?.remove();
                form.before(receipt);
              }
            } else {
              const label = next.parentElement.getAttribute('aria-label');
              const cards = main.querySelector('.column-cards[aria-label="' + label + '"]');
              cards.querySelector('.column-empty')?.remove();
              cards.prepend(next);
              cards.closest('.board-column').querySelector('.count').textContent = cards.childElementCount;
            }
          }
          revealTask();
        };
        let pending = false;
        let running = false;
        const refresh = async () => {
          if (!pending || running || (!postedForms.size && blocked(true))) return;
          pending = false;
          running = true;
          const selectors = [...postedForms];
          postedForms.clear();
          const preference = streamPreference();
          try {
            const response = await fetch(url.searchParams.has('item') ? '/' + url.search : '/', {credentials: 'same-origin', headers: {accept: 'text/html'}});
            const doc = new DOMParser().parseFromString(await response.text(), 'text/html');
            const columns = doc.querySelector('main[data-now]');
            const bots = doc.querySelector('.board-details .board-panel');
            const summary = doc.querySelector('.board-details summary');
            if (blocked(true) || preference !== streamPreference()) {
              if (response.ok) showPosts(columns, selectors);
              pending = true;
              return;
            }
            const dialog = main.querySelector('.stream-dialog[open]');
            if (dialog) {
              if (response.ok && columns) refreshOpenCard(dialog, columns);
              if (dialog.open) {
                dialog.addEventListener('close', signal, { once: true });
                return;
              }
              if (blocked()) {
                pending = true;
                return;
              }
            }
            if (!response.ok || (response.redirected && new URL(response.url).pathname === '/login') || !columns || !bots || !summary) {
              if (hasDraft()) pending = true;
              else location.reload();
              return;
            }
            const themeLink = root => root.querySelector('link[href^="/board-theme.css"]')?.getAttribute('href');
            if (doc.documentElement.dataset.boardMode !== document.documentElement.dataset.boardMode ||
                themeLink(doc) !== themeLink(document)) {
              if (!hasDraft()) {
                location.reload();
                return;
              }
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
            if (blocked() || preference !== streamPreference()) {
              showPosts(columns, selectors);
              pending = true;
              return;
            }
            const focusedLabel = document.activeElement?.classList.contains('column-cards') ? document.activeElement.getAttribute('aria-label') : null;
            const scrollTops = new Map(Array.from(main.querySelectorAll('.column-cards'),
              column => [column.getAttribute('aria-label'), column.scrollTop]));
            // Keep the actual editor when switching layouts or refreshing a closed Stream dialog.
            for (const group of main.querySelectorAll(approvalDraft)) {
              const article = group.closest('article');
              const target = columns.querySelector('#' + article.id + ' form[action$="/decision"]');
              if (!target) continue;
              target.closest('article').querySelector('.proposal').hidden = article.querySelector('.proposal').hidden;
              target.replaceWith(group.form);
            }
            // Carry drafts only to the same question or card across layouts.
            for (const draft of main.querySelectorAll(draftFields)) {
              if (!draft.value) continue;
              const action = draft.form.getAttribute('action');
              const target = columns.querySelector('form[action="' + action + '"] input[name=' + draft.name + ']');
              if (target) {
                target.value = draft.value;
                if (draft.hasAttribute('data-voice')) target.dataset.voice = '';
              }
            }
            const restorePanels = keepPanels(main, columns);
            if (main.matches('.stream-view') && columns.matches('.stream-view')) {
              refreshStream(columns);
            } else {
              main.className = columns.className;
              main.setAttribute('aria-label', columns.getAttribute('aria-label'));
              main.replaceChildren(...columns.childNodes);
            }
            restorePanels();
            main.querySelectorAll('.status-request').forEach(restoreRequest);
            streamToggle.setAttribute('aria-checked', String(main.matches('.stream-view')));
            doneToggle.disabled = !main.matches('.stream-view');
            clockOffset = nextOffset;
            updateStaleMarks();
            composer.replaceChildren(...doc.querySelector('.task-dialog').childNodes);
            document.querySelector('.board-details .board-panel').replaceChildren(...bots.childNodes);
            document.querySelector('.board-details summary').textContent = summary.textContent;
            main.querySelectorAll('.column-cards').forEach(column => {
              const label = column.getAttribute('aria-label');
              if (focusedLabel !== null && label === focusedLabel) column.focus({ preventScroll: true });
              column.scrollTop = scrollTops.get(label) || 0;
            });
            const nextDone = doneToggle.getAttribute('aria-checked');
            // History can have shifted active cards offscreen. Repack the
            // tracks once when the preference changes, not on live updates.
            layoutStream(true, renderedDone !== nextDone);
            renderedDone = nextDone;
            revealTask();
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
          if (stream.readyState !== EventSource.OPEN && !blocked() && !hasDraft()) location.reload();
        }, 60000);
        setInterval(signal, 300000);`,
      ),
  );
  app.get("/style.css", (_req, res) => res.type("css").send(boardCss + streamCss));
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
  app.get("/api/board", async (_req, res) => {
    const { cards, bots } = await board(pool, res.locals.s.workspace_id);
    res.json({
      cards: cards.map(({ last_stale_event_for, ...c }) => ({ ...c, kind: c.kind === "item" ? "item" : "workstream" })),
      bots,
      csrf_token: res.locals.s.csrf,
    });
  });
  const finish = (
    req: import("express").Request,
    res: import("express").Response,
    ok: boolean,
    fields: { workstream_id?: string } = {},
  ) => {
    if (!ok) res.status(404).json({ error: "not found" });
    else if (req.is("application/x-www-form-urlencoded"))
      res.redirect(303, "/");
    else res.json({ ok: true, ...fields });
  };
  const ownerPosts = rateLimit({
    windowMs: 60_000, limit: 30,
    keyGenerator: (_req, res) => res.locals.s.csrf,
    legacyHeaders: false,
  });
  if (key && endpoint) mountTranscription(app, ownerPosts, endpoint, key);
  const source = z.enum(["typed", "voice"]).default("typed");
  const message = z.object({
    body: required(2000), source,
  });
  app.post("/api/cards/:id/messages", ownerPosts, async (req, res) => {
    const parsed = message.safeParse(req.body);
    const cardId = z.uuid().safeParse(req.params.id);
    if (!parsed.success || !cardId.success) {
      res.sendStatus(400);
      return;
    }
    const w = res.locals.s.workspace_id;
    const { body, source } = parsed.data;
    const ok = await tx(pool, async db => {
      await db.query("SELECT id FROM workspaces WHERE id=$1 FOR UPDATE", [w]);
      const { rows: [card] } = await db.query(
        `SELECT c.bot_id,record_mcp_event(c,'card.message_added')
         FROM cards c JOIN bots b ON b.workspace_id=c.workspace_id AND b.id=c.bot_id
         WHERE c.workspace_id=$1 AND c.id=$2 AND NOT b.removed
           AND c.kind='thread' AND c.status IN ('progress','review','input')`,
        [w, cardId.data],
      );
      if (!card) return false;
      await db.query(
        `INSERT INTO owner_messages(workspace_id,card_id,bot_id,kind,body,source)
         VALUES($1,$2,$3,'follow_up',$4,$5)`,
        [w, cardId.data, card.bot_id, body, source],
      );
      await recordHistory(db, w, cardId.data, body);
      return true;
    });
    if (ok) void pushCard(pool, w, cardId.data, "message");
    finish(req, res, ok);
  });
  const task = z.object({
    bot_id: z.uuid(), bot_name: required(100).optional(),
    title: subject, goal: required(200).optional(), source,
  });
  app.post("/api/tasks", ownerPosts, async (req, res) => {
    const parsed = task.safeParse(req.body);
    if (!parsed.success) {
      res.sendStatus(400);
      return;
    }
    const w = res.locals.s.workspace_id;
    const { bot_id, bot_name, title, goal } = parsed.data;
    const card = await tx(pool, async db => {
      await db.query("SELECT id FROM workspaces WHERE id=$1 FOR UPDATE", [w]);
      const { rows: [created] } = await db.query(
        `INSERT INTO cards(workspace_id,kind,status,creator_kind,creator_name,bot_id,bot_name,subject,goal,assigned_at)
         SELECT b.workspace_id,'thread','progress','human','board owner',b.id,$3,$4,$5,now()
         FROM bots b WHERE b.workspace_id=$1 AND b.id=$2 AND NOT b.removed
           AND ($3::text IS NULL OR $3=b.name OR EXISTS (
             SELECT 1 FROM cards c WHERE c.workspace_id=b.workspace_id AND c.bot_id=b.id AND c.bot_name=$3
           ))
         RETURNING id,record_mcp_event(cards,'card.task_assigned')`,
        [w, bot_id, bot_name, title, goal],
      );
      if (!created) return;
      // Track delivery separately from the bot's first update on the card.
      await db.query(
        `INSERT INTO owner_messages(workspace_id,card_id,bot_id,kind,body,source)
         VALUES($1,$2,$3,'task',$4,$5)`,
        [w, created.id, bot_id, title, parsed.data.source],
      );
      return created.id;
    });
    if (card) void pushCard(pool, w, card, "task_assigned");
    finish(req, res, !!card, { workstream_id: card });
  });
  app.post("/api/cards/:id/context-request", async (req, res) => {
    if (!z.uuid().safeParse(req.params.id).success) {
      res.sendStatus(400);
      return;
    }
    const w = res.locals.s.workspace_id;
    const ok = await tx(pool, async (db) => {
      await db.query("SELECT id FROM workspaces WHERE id=$1 FOR UPDATE", [w]);
      const r = await db.query(
        `UPDATE cards c SET context_requested_at=COALESCE(c.context_requested_at,now())
         FROM cards prior,bots b WHERE c.workspace_id=$1 AND c.id=$2 AND c.kind IN ('thread','item')
           AND prior.id=c.id AND b.workspace_id=c.workspace_id AND b.id=c.bot_id AND NOT b.removed
         RETURNING CASE WHEN prior.context_requested_at IS NULL AND c.status<>'todo'
           THEN record_mcp_event(c,'card.context_requested') END`,
        [w, req.params.id],
      );
      if (!r.rowCount) return false;
      await notifyBoard(db, w);
      return true;
    });
    finish(req, res, ok);
  });
  app.post("/api/cards/:id/status-request", async (req, res) => {
    if (!z.uuid().safeParse(req.params.id).success) {
      res.sendStatus(400);
      return;
    }
    const result = await requestStatus(pool, res.locals.s.workspace_id, req.params.id);
    if (!result) finish(req, res, false);
    else if (req.is("application/x-www-form-urlencoded") && req.accepts("html", "json") !== "json")
      res.redirect(303, "/");
    else res.json(result);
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
  const decision = z.object({
    decision: z.enum(["approve", "approve_edited", "reject"]),
    edited_text: z.string().max(8000).refine(text => text.trim().length > 0).optional(),
    reason: z.string().max(2000).trim().optional(),
  }).refine(d => (d.decision === "approve_edited") === (d.edited_text !== undefined)
    && (d.decision === "reject" || d.reason === undefined));
  const saveAnswer = async (w: string, id: string, input: z.infer<typeof decision> | {
    answer: string; freeText?: unknown; note?: unknown;
  }) => {
    const approval = "decision" in input;
    const result = await tx(pool, async db => {
      await db.query("SELECT id FROM workspaces WHERE id=$1 FOR UPDATE", [w]);
      const { rows: [card] } = await db.query(
        `SELECT c.id,c.kind,c.bot_id,q.id AS question_id
         FROM questions q JOIN cards c ON c.workspace_id=q.workspace_id AND c.id=q.card_id
         WHERE q.workspace_id=$1 AND q.answered_at IS NULL
           AND ${approval ? "c.id=$2 AND c.kind='item' AND c.decision_kind='approval' AND c.status='input'"
             : "q.id=$2 AND c.decision_kind IS NULL"} FOR UPDATE OF q`,
        [w, id],
      );
      if (!card) return false;
      const item = card.kind === "item";
      let answer: string;
      if (approval) {
        // Older releases read only answer. Never authorize the original with Okay after an edit.
        answer = { approve: "Okay", approve_edited: "Approved with edits", reject: "Dismiss" }[input.decision];
        const note = input.edited_text ?? input.reason;
        if (note) answer += "\n\n" + note;
      } else {
        answer = input.answer;
        if (item && (input.freeText || (answer !== "Okay" && answer !== "Dismiss"))) {
          answer = "Note\n\n" + answer;
        } else if (item) {
          const note = clean.pipe(z.string().max(2000)).optional().safeParse(input.note);
          if (!note.success) return "invalid";
          if (note.data) answer += "\n\n" + note.data;
        }
      }
      const result = await db.query(
        `UPDATE questions q SET answer=$3,decision=$4,edited_text=$5,answered_at=statement_timestamp()
         FROM cards c WHERE q.workspace_id=$1 AND q.id=$2 AND q.card_id=c.id
         AND (c.expires_at IS NULL OR c.expires_at>statement_timestamp())`,
        [w, card.question_id, answer, approval ? input.decision : null, approval ? input.edited_text : null],
      );
      if (!result.rowCount) return false;
      await db.query(
        "UPDATE cards SET status=$3,done_at=CASE WHEN $3='done' THEN statement_timestamp() END,updated_at=statement_timestamp() WHERE workspace_id=$1 AND id=$2 AND status='input' RETURNING record_mcp_event(cards,'card.answered')",
        [w, card.id, item ? "done" : "progress"],
      );
      if (approval) await db.query(
        `INSERT INTO owner_messages(workspace_id,card_id,bot_id,kind,body)
         VALUES($1,$2,$3,'approval_decision','Call get_decisions for this item.')`,
        [w, card.id, card.bot_id],
      );
      await notifyBoard(db, w);
      return { question: card.question_id };
    });
    if (result === "invalid" || !result) return result;
    void pushAnswer(pool, w, result.question);
    return true;
  };
  app.post("/api/items/:id/decision", ownerPosts, async (req, res) => {
    const parsed = decision.safeParse(req.body);
    const id = z.uuid().safeParse(req.params.id);
    if (!parsed.success || !id.success) {
      res.sendStatus(400);
      return;
    }
    const ok = await saveAnswer(res.locals.s.workspace_id, id.data, parsed.data);
    finish(req, res, ok === true);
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
    const ok = await saveAnswer(w, req.params.id, { answer: a.data, freeText: req.body.freeText, note: req.body.note });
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
        "SELECT id FROM bots WHERE workspace_id=$1 AND id=$2 AND NOT removed FOR UPDATE",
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
      // Lock in scan order before the first stale event locks the bot's event counter.
      await db.query(
        "SELECT id FROM cards WHERE workspace_id=$1 AND bot_id=$2 AND status IN ('progress','review') ORDER BY updated_at,id FOR UPDATE",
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
      // Event recording requires an active bot until its cards have closed.
      await db.query("UPDATE bots SET removed=true WHERE workspace_id=$1 AND id=$2", [w, req.params.id]);
      await notifyBoard(db, w);
      return true;
    });
    finish(req, res, ok);
  };
  app.post("/api/bots/:id", remove);
}
