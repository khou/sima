export const boardCss = `
body { padding: 0 clamp(16px, 3vw, 44px) 40px; }
.landing { display: flex; flex-direction: column; }
body.board { display: flex; flex-direction: column; height: 100vh; height: 100dvh; min-height: 0; overflow: hidden; padding-bottom: 12px; }
body.board > header { flex: none; }
.answer-banner:not([hidden]) { display: flex; align-items: center; justify-content: space-between; gap: 8px;
  flex: none; margin-bottom: 8px; padding: 4px 8px 4px 12px; border: 1px solid var(--status-input);
  border-radius: var(--radius-card); background: var(--question-bg); color: var(--question-text); }
.answer-banner .answer-banner-dismiss { flex: none; min-width: 36px; min-height: 36px; padding: 0;
  background: transparent; border-color: transparent; color: inherit; font-size: 1.4em; }
.landing { padding: 0 clamp(20px, 5vw, 72px); }
.landing-header, .landing-footer, .landing-main { width: 100%; max-width: 1100px; margin: 0 auto; }
.landing-main { display: flex; flex: 1; flex-direction: column; justify-content: center;
  min-width: 0; gap: clamp(24px, 4vw, 48px); padding: clamp(32px, 5vw, 64px) 0; }
.landing-hero { text-align: center; }
.landing-hero h1 { margin: 0 auto 16px; max-width: 820px; font-size: calc(clamp(36px, 5vw, 62px) * var(--font-scale, 1));
  line-height: 1.08; font-weight: 700; letter-spacing: -.04em; text-wrap: balance; }
.landing-hero p { max-width: 480px; margin: 0 auto 28px; color: var(--text-muted); font-size: calc(16px * var(--font-scale, 1)); }
.landing-signin { display: inline-flex; align-items: center; min-height: 44px; padding: 10px 24px; }
.landing-hero { position: relative; }
.landing-demo { display: block; width: 100%; max-width: 820px; height: auto; aspect-ratio: 16 / 9;
  margin: clamp(24px, 4vw, 44px) auto 0; border: 1px solid var(--border);
  border-radius: var(--radius-column); box-shadow: var(--shadow); }
.landing-demo-toggle { position: absolute; right: max(12px, calc((100% - 820px) / 2 + 12px)); bottom: 12px;
  display: grid; place-items: center; width: 36px; height: 36px; padding: 0; border-radius: 50%;
  background: var(--accent); color: var(--accent-contrast); border-color: var(--accent); }
.landing-demo-toggle[hidden] { display: none; }
.landing-demo-toggle .play-icon, .landing-demo-toggle[aria-label="Play video"] .pause-icon { display: none; }
.landing-demo-toggle[aria-label="Play video"] .play-icon { display: block; }
.landing-cards { display: grid; grid-template-columns: 1fr; gap: 12px; }
.landing-card { padding: 20px; border: 1px solid var(--border); border-radius: var(--radius-column); background: var(--card); }
.landing-card span { color: var(--text-muted); font-size: calc(12px * var(--font-scale, 1)); font-weight: 650; font-variant-numeric: tabular-nums; }
.landing-card h2 { margin: 12px 0 4px; font-size: calc(17px * var(--font-scale, 1)); letter-spacing: -.02em; }
.landing-card p { margin: 0; color: var(--text-muted); }
.landing-footer { padding: 20px 0; border-top: 1px solid var(--border); color: var(--text-muted); text-align: center; font-size: calc(13px * var(--font-scale, 1)); }
.brand-mini { display: inline-block; padding: 0 calc(6px * var(--font-scale, 1)); line-height: 1.4; }
main.board-columns { display: grid; flex: 1 1 auto; min-height: 0; min-width: 0; grid-template-columns: repeat(4, minmax(0, 1fr)); grid-template-rows: minmax(0, 1fr);
  gap: 12px; margin: 20px 0 0; overflow-x: auto; overflow-y: hidden; scroll-snap-type: x proximity; padding-bottom: 4px; }
.board-column { display: flex; flex-direction: column; min-width: 0; min-height: 0; padding: 10px; background: var(--panel);
  border: 1px solid var(--border); border-radius: var(--radius-column); scroll-snap-align: start; }
.column-input { --stage: var(--status-input); }
.column-progress { --stage: var(--status-progress); }
.column-review { --stage: var(--status-review); }
.column-done { --stage: var(--status-done); }
.board-column h2 { flex: none; display: flex; align-items: center; gap: var(--space); margin: 0 0 10px; padding: 4px 2px; font-size: calc(13px * var(--font-scale, 1)); font-weight: 650; }
.column-cards { flex: 1; min-height: 0; overflow-y: auto; overscroll-behavior: contain;
  overscroll-behavior-x: auto; scrollbar-width: thin; scrollbar-color: var(--border-strong) var(--panel); }
.column-cards:focus-visible { outline: 2px solid var(--focus); outline-offset: 2px; }
.status-dot { width: 8px; height: 8px; flex: 0 0 8px; border-radius: 50%; background: var(--stage); }
.count { margin-left: auto; font-size: calc(12px * var(--font-scale, 1)); font-weight: 650; color: var(--text-muted); background: var(--card);
  border-radius: 999px; padding: 0 8px; font-variant-numeric: tabular-nums; }
.column-empty { margin: 0; padding: 24px 12px; color: var(--text-muted); text-align: center; font-size: calc(13px * var(--font-scale, 1)); }
.board :where(article) { background: var(--card); border: 1px solid var(--border); border-left: 3px solid var(--stage); border-radius: var(--radius-card);
  padding: 10px; margin: 0 0 8px; overflow-wrap: anywhere; box-shadow: var(--shadow);
  transition: background-color 120ms, border-color 120ms; }
.board article:last-child { margin-bottom: 0; }
.board :where(article:hover) { background: var(--card-hover); border-color: var(--border-strong); border-left-color: var(--stage); }
.board .card-project { margin: 0 0 4px; color: var(--text-muted); font-size: calc(12px * var(--font-scale, 1)); }
.board article h3 { font-size: calc(14px * var(--font-scale, 1)); line-height: 1.4; margin: 0; font-weight: 650; }
.live-line { margin: 4px 0 0; color: var(--text-muted); font-size: calc(13px * var(--font-scale, 1)); }
.card-goal, .card-next { margin-top: 8px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  color: var(--text-muted); font-size: calc(13px * var(--font-scale, 1)); }
:is(.card-goal, .live-line, .card-next, .history) b { color: var(--text); font-weight: 600; margin-right: 3px; }
.result, .history { margin-top: 8px; border-top: 1px solid var(--border); font-size: calc(13px * var(--font-scale, 1)); }
:is(.result, .history) summary { padding-top: 7px; font-weight: 600; cursor: pointer; }
.result > div, .history > ol { margin: 6px 0 0; max-height: min(40dvh, 24rem); overflow: auto; scrollbar-width: thin; }
.history > ol { padding: 0; list-style: none; }
.history > ol > li { padding-left: 10px; border-left: 2px solid var(--border); }
.history > ol > li + li { margin-top: 12px; }
.history small { display: block; color: var(--text-muted); font-size: .92em; }
.history time { font-variant-numeric: tabular-nums; }
.stages, .stages ol { display: flex; flex-wrap: wrap; align-items: center; gap: 2px 6px; }
.stages { margin-top: 8px; font-size: calc(12px * var(--font-scale, 1)); color: var(--text-muted); }
.stages ol { padding: 0; margin: 0; list-style: none; min-width: 0; }
.stages li + li::before { content: "›"; margin-right: 6px; color: var(--text-muted); }
.stages .complete::after { content: " ✓"; color: var(--status-done); }
.stages [aria-current] { font-weight: 700; color: var(--status-progress); }
.stages small { font-size: inherit; font-variant-numeric: tabular-nums; }
.stale-mark { display: inline-block; margin-top: 8px; padding: 2px 7px; border: 1px solid var(--status-input);
  border-radius: 999px; background: var(--question-bg); color: var(--question-text); font-size: calc(12px * var(--font-scale, 1)); font-weight: 600; }
.card-footer { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-top: 10px; }
.bot-badge { display: flex; align-items: center; gap: 8px; min-width: 0; }
.bot-name { min-width: 0; overflow-wrap: anywhere; }
.card-footer, .creator { font-size: calc(12px * var(--font-scale, 1)); color: var(--text-muted); }
.age { font-size: inherit; white-space: nowrap; }
.creator { display: block; margin-top: 4px; }
.avatar { display: grid; place-items: center; flex: 0 0 24px; width: 24px; height: 24px; border-radius: 50%;
  color: var(--avatar-text); font-size: calc(12px * var(--font-scale, 1)); font-weight: 700; }
.board .avatar-img { flex: 0 0 24px; width: 24px; height: 24px; border-radius: 50%; object-fit: cover; }
${Array.from({ length: 8 }, (_, i) => '.avatar-' + i + ' { background: var(--avatar-' + i + '); }').join("\n")}
.question { margin: 12px 0 0; padding: 8px; border: 1px solid var(--status-input);
  border-radius: var(--radius-card); background: var(--question-bg); color: var(--question-text); font-weight: 600; }
.question-context { margin: 8px 0 0; color: var(--text-muted); font-size: calc(13px * var(--font-scale, 1)); }
:is(.live-line, .question, .question-context) { overflow-wrap: anywhere; }
:is(.live-line, .question, .question-context, .result, .history div) :is(p, ul, ol) { margin: 0; }
:is(.live-line, .question, .question-context, .result, .history div) :is(p, ul, ol) + :is(p, ul, ol) { margin-top: 6px; }
:is(.live-line, .question, .question-context, .result, .history div) :is(ul, ol) { padding-inline-start: 1.5em; }
:is(.live-line, .question, .question-context, .result, .history) a { color: inherit; text-decoration: underline; }
:is(.live-line, .question, .question-context, .result, .history) code { background: var(--question-bg); border-radius: 3px; padding: 0 0.2em; font-size: 0.95em; }
.board article form { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 8px; }
.board article form:has(input[name=answer]) { flex-wrap: nowrap; }
.revision { display: flex; align-items: center; min-height: 44px; font-size: .9em; }
article:target { outline: 2px solid var(--focus); outline-offset: -2px; }
.board article .proposal { max-height: min(35dvh, 20rem); overflow: auto; padding: 10px;
  border: 1px solid var(--border); border-radius: var(--radius-card); color: var(--text); }
fieldset[data-mode] { width: 100%; min-width: 0; padding: 0; margin: 0; border: none; }
fieldset[data-mode]:not([hidden]) { display: flex; gap: 8px; flex-wrap: wrap; }
.board article fieldset button { flex: 1 0 auto; padding-inline: 8px; }
fieldset[data-mode] textarea { width: 100%; min-height: 76px; padding: 10px; border: 1px solid var(--border-strong);
  border-radius: var(--radius-card); background: var(--card); color: var(--text); font: inherit;
  font-size: max(16px, 1em); resize: vertical; }
textarea[name=edited_text] { height: min(35dvh, 20rem); }
.waiting { margin-top: 8px; font-size: calc(13px * var(--font-scale, 1)); color: var(--status-progress); font-weight: 600; }
.owner-note { margin-top: 12px; padding: 8px 10px; border-radius: var(--radius-card);
  background: var(--panel); white-space: pre-wrap; overflow-wrap: anywhere; }
.owner-note small { font-weight: 600; color: var(--text-muted); white-space: nowrap; }
.board form [role=alert] { flex-basis: 100%; color: var(--status-input); }
.board form [role=alert]:empty, .task-hint:empty { display: none; }
.board .task-dialog { inset: 0; margin: auto; padding: 20px; max-height: 90dvh; }
.task-dialog form { display: grid; gap: 14px; overflow-wrap: anywhere; }
.task-dialog fieldset { margin: 0; padding: 0; border: none; min-width: 0; }
.task-dialog legend, .task-dialog label[for] { font-weight: 600; }
.task-dialog legend { padding: 0 0 6px; }
.task-dialog small { color: var(--text-muted); font-weight: 400; }
.task-dialog .settings-close { font-size: 22px; }
.task-bots { max-height: min(26dvh, 220px); overflow: auto; border: 1px solid var(--border); border-radius: var(--radius-card); }
.task-bots label { display: flex; align-items: center; gap: 10px; padding: 6px 10px; min-height: 46px; cursor: pointer; }
.task-bots label + label { border-top: 1px solid var(--border); }
.task-bots input { flex: none; margin: 0; accent-color: var(--accent); }
.task-bots label:has(:checked) { background: color-mix(in srgb, var(--accent) 12%, transparent); }
.task-bots label:hover { background: var(--card-hover); }
.task-bots small { margin-left: auto; max-width: 45%; }
.task-dialog .voice-input { margin-top: 5px; }
.voice-input { display: flex; flex: 1; flex-wrap: wrap; min-width: 0; gap: 4px; }
.voice-input input { flex: 1; width: 0; }
.mic { display: none; padding: 0; touch-action: none; user-select: none; -webkit-touch-callout: none; }
.can-dictate .mic { display: grid; place-items: center; }
.mic[aria-pressed=true] { background: var(--question-bg); color: var(--question-text); border-color: var(--status-input); }
.voice-status { flex-basis: 100%; color: var(--text-muted); }
.voice-status:empty { display: none; }
.board :is(.task-dialog button, .header-actions button, article button, article summary) { min-width: 44px; min-height: 44px; }
.board article summary { padding-block: 11px; }
.artifact-type { display: inline-block; padding: 1px 6px; margin-left: 4px; border: 1px solid var(--border); border-radius: 999px; color: var(--text); }
.board article input { flex: 1; width: 0; padding: 8px; }
.board article button { max-width: 100%; overflow-wrap: anywhere; font-size: calc(13px * var(--font-scale, 1)); }
.board article form:has(input:not([type=hidden])) > button { background: var(--accent); border-color: var(--accent); color: var(--accent-contrast); }
.can-dictate .board .voice-input + button { padding-inline: 7px; }
.board article form:has(input:not([type=hidden])) > button:hover { background: var(--accent-hover); }
.card-heading { display: flex; align-items: flex-start; justify-content: space-between; gap: var(--space); }
.card-heading h3 { min-width: 0; }
.board article .card-heading form { flex: none; margin: 0; }
.card-footer:has(form) { flex-wrap: wrap; row-gap: 4px; }
.board article .card-footer form { margin: 0 0 0 auto; }
.board article .status-request { padding: 3px 7px; font-size: inherit; color: var(--text-muted); }
.status-request:disabled { cursor: default; }
.board article .context-button { display: grid; place-items: center; flex: none;
  padding: 3px; color: var(--text-muted); }
.board article .context-button:disabled, .context-requested { background: var(--question-bg);
  color: var(--question-text); border: 1px solid var(--status-input); }
.board article .context-button:disabled { cursor: default; }
.context-requested { display: inline-block; margin-top: 4px; padding: 2px 6px;
  border-radius: var(--radius-card); font-size: calc(12px * var(--font-scale, 1)); font-weight: 600; }
.context { margin-top: 8px; font-size: calc(13px * var(--font-scale, 1)); }
.context summary { cursor: pointer; color: var(--text-muted); font-weight: 600; }
.context p { margin: 4px 0 0; white-space: pre-wrap; }
.board-details { flex: none; min-width: 0; margin-top: 8px; max-height: 40vh; max-height: 40dvh;
  overflow-y: auto; overscroll-behavior: contain; scrollbar-width: thin; scrollbar-color: var(--border-strong) var(--bg); }
.board-details summary { cursor: pointer; padding: 4px 6px; color: var(--text-muted); font-weight: 600; }
.board-details summary:focus-visible { outline-offset: -2px; }
.board-panel { min-width: 0; padding: 16px; background: var(--card); border: 1px solid var(--border); border-radius: var(--radius-column); overflow-wrap: anywhere; }
.board-panel h2 { margin: 0 0 12px; font-size: calc(16px * var(--font-scale, 1)); font-weight: 650; padding-bottom: 12px; border-bottom: 1px solid var(--border); }
.board-panel p { color: var(--text-muted); margin: 12px 0 0; }
.board-panel form { display: flex; justify-content: space-between; align-items: center; gap: 12px; padding: 12px 0; border-bottom: 1px solid var(--border); }
.board-panel form:last-child { border-bottom: 0; }
.board .board-panel :is(.avatar, .avatar-img) { flex-basis: 32px; width: 32px; height: 32px; font-size: calc(14px * var(--font-scale, 1)); }
.settings-panel .board-panel { margin-top: 16px; }
.get-started-dialog.settings-panel { inset: 0; margin: auto; }
.get-started-dialog .primary { display: block; margin: 16px 0 0 auto; }
.setup-block ol { padding-left: 1.5em; margin: 12px 0; }
.setup-block li + li { margin-top: 8px; }
.setup-note { color: var(--text-muted); font-size: calc(13px * var(--font-scale, 1)); overflow-wrap: anywhere; }
.setup-block summary { cursor: pointer; margin-top: 12px; padding: 4px 0; font-weight: 600; }
.setup-block pre { margin: 12px 0 0; padding: 12px; border: 1px solid var(--border); border-radius: var(--radius-card);
  background: var(--bg); font-size: calc(13px * var(--font-scale, 1)); line-height: 1.65; font-family: inherit; white-space: pre-wrap; overflow-wrap: anywhere; overflow-x: auto; }
.setup-url { white-space: normal; overflow-wrap: anywhere; }
.copy-button { display: flex; align-items: center; gap: 8px; margin-top: 16px; }
.check-icon, .copied .copy-icon { display: none; }
.copied .check-icon { display: block; color: var(--status-done); }
.sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
.error-page { max-width: 480px; margin: 64px auto; padding: 24px; background: var(--card); border: 1px solid var(--border); border-radius: 12px; }
@media (max-width: 900px) {
  main.board-columns { grid-template-columns: repeat(4, max(260px, 85vw)); }
}
@media (max-width: 640px) {
  .landing-demo-toggle { position: static; display: grid; width: 44px; height: 44px; margin: 8px 0 0 auto; }
  .landing-demo-toggle[hidden] { display: none; }
  body.board { padding-inline: 12px; }
  .board .header-actions { gap: 6px; }
  .board .header-actions button { padding-inline: 8px; }
  .board .task-dialog { inset: auto 0 0; width: 100%; max-width: none; margin: 0;
    border-bottom-left-radius: 0; border-bottom-right-radius: 0; padding-bottom: calc(20px + env(safe-area-inset-bottom)); }
  main.board-columns { grid-template-columns: repeat(4, 100%); scroll-snap-type: x mandatory; }
  .column-cards { padding-right: 8px; scrollbar-gutter: stable; }
  .board article :is(h3, .question, button) { font-size: calc(16px * var(--font-scale, 1)); }
  .board :is(.live-line, .stages, .card-footer, .creator, .age, .question-context, .bot-name, .context, .context-requested, .stale-mark, .card-goal, .card-next, .result, .history) { font-size: calc(14px * var(--font-scale, 1)); }
  .board :is(.settings-close, .theme-option, .copy-button, .board-details summary, .board-panel button) {
    min-width: 44px; min-height: 44px;
  }
  .board-details summary { padding-block: 11px; }
  .board-panel button { flex: none; white-space: nowrap; }
  .board .setup-block .copy-button { white-space: normal; }
}
.board article input:not([type=hidden]), .task-dialog .voice-input input {
  min-height: 44px; min-width: 44px; font-size: max(16px, 1em);
}
@media (min-width: 760px) {
  .landing-cards { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 16px; }
  .landing-card { padding: 26px; }
}
@media (min-width: 1100px) {
  .landing-cards { grid-template-columns: repeat(4, minmax(0, 1fr)); }
}
`;
