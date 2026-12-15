import { interFontUrl } from "./font.js";

export const logo = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="32" height="32" role="img" aria-label="sima"><defs><radialGradient id="sima-face" cx="38%" cy="28%" r="75%"><stop offset="0" stop-color="#ff9a3c"/><stop offset=".6" stop-color="#f77512"/><stop offset="1" stop-color="#d95b05"/></radialGradient><linearGradient id="sima-tile" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#262734"/><stop offset="1" stop-color="#121219"/></linearGradient><linearGradient id="sima-plate" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#4a4d62" stop-opacity=".92"/><stop offset="1" stop-color="#2c2e3d" stop-opacity=".95"/></linearGradient></defs><rect width="64" height="64" rx="14" fill="url(#sima-tile)"/><circle cx="33" cy="25" r="17" fill="url(#sima-face)"/><path d="M26.5 17.5l3.2 8.2" stroke="#15151b" stroke-width="5" stroke-linecap="round"/><path d="M38.2 15.2l3 7.6" stroke="#15151b" stroke-width="5" stroke-linecap="round"/><rect x="8" y="30" width="48" height="26" rx="5" fill="url(#sima-plate)" stroke="#8a8fb0" stroke-opacity=".55" stroke-width=".8" transform="rotate(2 32 43)"/><g transform="rotate(2 32 43)"><rect x="11.5" y="33.5" width="11" height="12" rx="2" fill="#8f9ff0"/><rect x="13" y="48" width="9" height="5" rx="1.6" fill="#6674c7"/><rect x="26.5" y="33.5" width="11" height="6.5" rx="1.8" fill="#7f84c9"/><rect x="26.5" y="42" width="11" height="6" rx="1.8" fill="#e0953f"/><rect x="26.5" y="50" width="6" height="3.5" rx="1.2" fill="#8f86d6"/><rect x="41.5" y="33.5" width="11" height="8" rx="2" fill="#8b9bc9"/><rect x="41.5" y="44" width="11" height="9" rx="2" fill="#6f7bd0"/><path d="M24.5 33v21M39.5 33v21" stroke="#9aa0c4" stroke-opacity=".5" stroke-width=".7"/></g></svg>`;

export const themeHead = '<meta name="color-scheme" content="light dark">' +
  '<link rel="preload" as="font" type="font/woff2" crossorigin href="' + interFontUrl + '">' +
  '<link rel="stylesheet" href="/theme.css"><script src="/theme.js"></script>' +
  '<link rel="icon" href="/logo.svg" type="image/svg+xml">' +
  '<link rel="icon" href="/favicon-32.png" sizes="32x32" type="image/png">' +
  '<link rel="icon" href="/favicon.ico" sizes="any">' +
  '<link rel="apple-touch-icon" href="/apple-touch-icon.png">';

export const themeOptionsHtml = '<div role="group" aria-label="Theme" class="theme-options">' +
  '<button type="button" class="theme-option" data-theme-value="light" aria-pressed="true">Light</button>' +
  '<button type="button" class="theme-option" data-theme-value="dark" aria-pressed="false">Dark</button>' +
  '<button type="button" class="theme-option" data-theme-value="glass" aria-pressed="false">Glass</button></div>';

export const settingsButtonHtml = '<button type="button" class="settings-button" aria-label="Settings" aria-haspopup="dialog" aria-controls="settings-panel" aria-expanded="false">' +
  '<svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M10 3h4l.6 2.7 1.7 1 2.6-.8 2 3.5-2 1.9v2l2 1.9-2 3.5-2.6-.8-1.7 1L14 21h-4l-.6-2.7-1.7-1-2.6.8-2-3.5 2-1.9v-2l-2-1.9 2-3.5 2.6.8 1.7-1L10 3Z"/><circle cx="12" cy="12" r="3"/></svg></button>';

export const settingsPanelHtml = (botSetup = "") =>
  '<dialog id="settings-panel" class="settings-panel" aria-labelledby="settings-title"><div class="settings-heading">' +
  '<h2 id="settings-title">Settings</h2><button type="button" class="settings-close" aria-label="Close settings">' +
  '<svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><path d="m6 6 12 12M18 6 6 18"/></svg></button></div>' +
  '<div class="settings-row"><span>Theme</span>' + themeOptionsHtml + '</div>' + botSetup + '</dialog>';

export const themeInitJs = `(() => {
  const root = document.documentElement;
  const fixed = root.dataset.themeFixed === 'glass';
  const validTheme = theme => theme === 'light' || theme === 'dark' || theme === 'glass';
  let chosen = validTheme(root.dataset.boardMode) ? root.dataset.boardMode : root.dataset.boardMode !== undefined ? 'dark' : 'glass';
  if (!fixed) {
    try {
      const saved = localStorage.getItem('sima-theme');
      if (validTheme(saved)) chosen = saved;
    } catch {}
  }
  const apply = choice => {
    const theme = fixed ? 'glass' : choice;
    root.dataset.theme = theme;
    document.querySelectorAll('.theme-option').forEach(button =>
      button.setAttribute('aria-pressed', String(theme === button.dataset.themeValue)));
  };
  apply(chosen);
  document.addEventListener('DOMContentLoaded', () => {
    apply(root.dataset.theme);
    const cog = document.querySelector('.settings-button');
    const panel = document.querySelector('#settings-panel');
    const close = panel.querySelector('.settings-close');
    cog.addEventListener('click', () => {
      panel.showModal();
      cog.setAttribute('aria-expanded', 'true');
      close.focus();
    });
    close.addEventListener('click', () => panel.close());
    panel.addEventListener('click', event => {
      const rect = panel.getBoundingClientRect();
      if (event.target === panel && (event.clientX < rect.left || event.clientX > rect.right ||
        event.clientY < rect.top || event.clientY > rect.bottom)) panel.close();
    });
    panel.addEventListener('close', () => {
      cog.setAttribute('aria-expanded', 'false');
      cog.focus();
    });
    document.querySelectorAll('.theme-option').forEach(button => {
      button.addEventListener('click', () => {
        const choice = button.dataset.themeValue;
        if (!validTheme(choice)) return;
        try { localStorage.setItem('sima-theme', choice); }
        catch {}
        apply(choice);
      });
    });
  });
})();`;

const light = `
  color-scheme: light;
  --bg: #fbfbfa; --panel: #efefed; --card: #ffffff; --card-hover: #f6f6f4;
  --border: #d7d7d3; --border-strong: #777773; --text: #222220; --text-muted: #595956;
  --accent: #30302e; --accent-hover: #494947; --accent-contrast: #ffffff; --focus: #245d9f;
  --status-input: #a34f14; --status-progress: #4564a5; --status-review: #7751a1; --status-done: #28734c;
`;
const dark = `
  color-scheme: dark;
  --bg: #0f0f10; --panel: #17181a; --card: #202123; --card-hover: #292a2c;
  --border: #38393b; --border-strong: #858587; --text: #eeeeed; --text-muted: #b1b1ae;
  --accent: #e5e5e2; --accent-hover: #ffffff; --accent-contrast: #202123; --focus: #a0c5ff;
  --status-input: #f1a35e; --status-progress: #91aaf0; --status-review: #c7a8ef; --status-done: #78c7a0;
  --brand-orange: #ffae65; --brand-violet: #e0a5f2; --brand-indigo: #aab5ff; --brand-fill: rgba(255,255,255,.06);
  --question-bg: #36291e; --question-text: #ffd1a9;
`;
const glass = `
  color-scheme: light;
  --bg: #e9e4ff; --panel: rgba(255,255,255,.45); --card: rgba(255,255,255,.6); --card-hover: rgba(255,255,255,.78);
  --border: rgba(255,255,255,.6); --border-strong: #68617a; --text: #1c1b29; --text-muted: #514b63;
  --accent: #292438; --accent-hover: #40394f; --accent-contrast: #ffffff; --focus: #5741a0;
  --status-input: #90410e; --status-progress: #34538f; --status-review: #69428e; --status-done: #246046;
  --radius-card: 12px; --radius-column: 16px; --shadow: 0 8px 32px rgba(31,38,135,.10);
  --page-background: radial-gradient(ellipse at top right, #ffe5d6, transparent 60%),
    radial-gradient(ellipse at bottom left, #dbeafe, transparent 65%),
    linear-gradient(135deg, #e9e4ff, #dbeafe 55%, #ffe5d6);
`;
const glassRoot = ':root:is([data-theme="glass"], :not([data-theme], [data-board-mode]))';
export const themeCss = `
@font-face {
  font-family: "Inter";
  font-style: normal;
  font-weight: 100 900;
  font-display: swap;
  src: url("` + interFontUrl + `") format("woff2-variations"),
    url("` + interFontUrl + `") format("woff2");
  unicode-range: U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD;
}
:root {
  --page-background: var(--bg);
  --radius-card: 6px; --radius-column: 8px; --space: 8px; --shadow: none;
  --avatar-text: #fff;
  --avatar-0: #48577b; --avatar-1: #79506a; --avatar-2: #36665e; --avatar-3: #785238;
  --avatar-4: #5e527e; --avatar-5: #426778; --avatar-6: #65613d; --avatar-7: #794b4d;
  --brand-orange: #963504; --brand-violet: #604197; --brand-indigo: #414aab; --brand-fill: rgba(255,255,255,.24);
  --brand-gradient: linear-gradient(105deg, var(--brand-orange), var(--brand-violet), var(--brand-indigo));
  --question-bg: #fff2e1; --question-text: #82400d;
}
:root[data-theme="light"] { ${light} }
:root[data-board-mode]:where(:not([data-theme])),
:root[data-theme="dark"] { ${dark} }
${glassRoot} { ${glass} }
*, *::before, *::after { box-sizing: border-box; }
body { margin: 0; min-height: 100vh; background: var(--page-background); color: var(--text);
  font-size: calc(14px * var(--font-scale, 1)); line-height: 1.5;
  font-family: var(--font-family, "Inter", system-ui, -apple-system, "Segoe UI", Roboto, sans-serif); }
code { font-family: inherit; }
header { display: flex; align-items: center; justify-content: space-between; gap: var(--space);
  padding: 12px 0; border-bottom: 1px solid var(--border); }
.brand, .header-actions { display: flex; align-items: center; gap: var(--space); }
.brand, .brand-mini { position: relative; flex: none; border: 2px solid var(--brand-violet);
  border-radius: calc(7px * var(--font-scale, 1)); background: var(--brand-fill); font-weight: 700; }
@supports (mask-composite: exclude) {
  .brand, .brand-mini { border-color: transparent; background-clip: padding-box; }
  .brand::before, .brand-mini::before { content: ""; position: absolute; inset: -2px; padding: 2px;
    border-radius: inherit; background: var(--brand-gradient); pointer-events: none;
    mask: linear-gradient(#fff 0 0) content-box, linear-gradient(#fff 0 0); mask-composite: exclude; }
}
.brand { gap: calc(5px * var(--font-scale, 1)); padding: 2px calc(6px * var(--font-scale, 1));
  font-size: calc(18px * var(--font-scale, 1)); line-height: 1.25; letter-spacing: -.025em; }
.brand h1 { font: inherit; margin: 0; }
.brand svg { width: calc(22px * var(--font-scale, 1)); height: calc(22px * var(--font-scale, 1)); flex-shrink: 0; }
.brand :is(h1, span), .brand-mini > span { background: var(--brand-gradient);
  -webkit-background-clip: text; background-clip: text; color: transparent; }
@media (prefers-reduced-motion: no-preference) {
  .brand :is(h1, span), .brand-mini > span { background-image: linear-gradient(105deg, var(--brand-orange), var(--brand-violet), var(--brand-indigo), var(--brand-violet), var(--brand-orange));
    background-size: 300% 100%; animation: brand-shimmer 7s ease-in-out infinite; }
}
@keyframes brand-shimmer { 0%, 100% { background-position: 0% 50%; } 50% { background-position: 100% 50%; } }
@supports not ((background-clip: text) or (-webkit-background-clip: text)) {
  .brand :is(h1, span), .brand-mini > span { background: none; color: var(--brand-violet); }
}
@media (forced-colors: active) {
  .brand, .brand-mini { border-color: CanvasText; }
  .brand::before, .brand-mini::before { content: none; }
  .brand :is(h1, span), .brand-mini > span { background: none; color: CanvasText; }
}
button, input, a.primary, .landing-signin { font: inherit; min-width: 0; border: 1px solid var(--border-strong);
  border-radius: var(--radius-card); background: var(--card); color: var(--text); padding: 6px 12px; }
button, a.primary, .landing-signin { cursor: pointer; font-weight: 600; text-decoration: none;
  transition: background-color 120ms, color 120ms, border-color 120ms; }
button:hover { background: var(--card-hover); }
input::placeholder { color: var(--text-muted); opacity: 1; }
a { color: var(--text); }
:focus-visible { outline: 2px solid var(--focus); outline-offset: 3px; }
button.primary, a.primary, .landing-signin { background: var(--accent); color: var(--accent-contrast); border-color: var(--accent); }
button.primary:hover, a.primary:hover, .landing-signin:hover { background: var(--accent-hover); border-color: var(--accent-hover); }
.settings-button, .settings-close { display: grid; place-items: center; width: 34px; height: 34px; padding: 0; }
.settings-panel { position: fixed; inset: 68px clamp(16px, 3vw, 44px) auto auto; margin: 0;
  width: min(420px, calc(100vw - 32px)); max-width: 420px; max-height: 80vh; overflow: auto;
  padding: 16px; border: 1px solid var(--border); border-radius: 12px; background: var(--card); color: var(--text); }
.settings-panel::backdrop { background: rgb(0 0 0 / 20%); }
.settings-heading, .settings-row { display: flex; align-items: center; justify-content: space-between; gap: var(--space); }
.settings-heading h2 { margin: 0; font-size: calc(18px * var(--font-scale, 1)); }
.settings-row { margin-top: 12px; font-weight: 600; }
.theme-options { display: flex; gap: 4px; }
.theme-option { padding: 6px 9px; }
.theme-option[aria-pressed="true"] { background: var(--accent); color: var(--accent-contrast); border-color: var(--accent); }
.theme-option[aria-pressed="true"]:hover { background: var(--accent-hover); border-color: var(--accent-hover); }
${glassRoot} body { background-attachment: fixed; }
${glassRoot} :is(header, .board-column) { background: var(--panel); }
${glassRoot} :is(.board article, .landing-card, .board-panel, .settings-panel, .consent-layout main, .error-page) { background: var(--card); }
${glassRoot} :is(header, .board-column, .board article, .landing-card, .board-panel, .settings-panel, .consent-layout main, .error-page) {
  -webkit-backdrop-filter: blur(18px) saturate(140%);
  backdrop-filter: blur(18px) saturate(140%);
  border-radius: var(--radius-column); box-shadow: var(--shadow);
}
${glassRoot} header { border: 1px solid var(--border); padding-inline: 12px; }
${glassRoot} .board article { border-radius: var(--radius-card); }
${glassRoot} .board article:hover { background: var(--card-hover); }
${glassRoot} .settings-panel::backdrop {
  background: rgba(28,27,41,.14); -webkit-backdrop-filter: blur(4px); backdrop-filter: blur(4px);
}
@supports not ((backdrop-filter: blur(1px)) or (-webkit-backdrop-filter: blur(1px))) {
  ${glassRoot} { --panel: rgba(255,255,255,.92); --card: rgba(255,255,255,.92); --card-hover: rgba(255,255,255,.97); }
}
@media (prefers-reduced-motion: reduce) { *, *::before, *::after { transition: none !important; } }
`;
