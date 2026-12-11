import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import { expect, test, vi } from "vitest";
import { consentCallback, fixture, expectedCsp } from "./helpers.js";
import { themeCss } from "../src/theme.js";

const f = fixture();
const glassRoot = ':root:is([data-theme="glass"], :not([data-theme]))';

test.each([
  ["/theme.css", "text/css"],
  ["/theme.js", "javascript"],
  ["/logo.svg", "image/svg+xml"],
])("theme asset %s is served", async (path, type) => {
  const response = await f.req(path);
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toContain(type);
  expect(response.headers.get("cache-control")).toBe("no-store");
  const body = await response.text();
  if (path === "/theme.css") {
    for (const value of ['[data-theme="light"]', '[data-theme="dark"]', glassRoot, "prefers-reduced-motion", ".settings-panel", ".settings-panel::backdrop",
      glassRoot + " body { background-attachment: fixed; }", "backdrop-filter: blur(18px) saturate(140%)", "-webkit-backdrop-filter: blur(18px) saturate(140%)",
      "@supports not ((backdrop-filter: blur(1px)) or (-webkit-backdrop-filter: blur(1px)))", "--panel: rgba(255,255,255,.92); --card: rgba(255,255,255,.92)"])
      expect(body).toContain(value);
    expect(body).not.toContain("prefers-color-scheme");
    const glass = body.split(glassRoot + " {")[1]?.split("}")[0] ?? "";
    expect(glass).toContain("color-scheme: light");
    expect(glass).toContain("radial-gradient(");
    expect(glass).toContain("linear-gradient(");
    expect(glass).not.toMatch(/url\s*\(/i);
    for (const value of ['@font-face', 'font-family: "Inter"', 'font-style: normal', 'font-weight: 100 900', 'font-display: swap',
      'url("/fonts/inter-5.3.1-latin-wght-normal.woff2") format("woff2-variations")',
      'url("/fonts/inter-5.3.1-latin-wght-normal.woff2") format("woff2")',
      'unicode-range: U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD;', '"Inter", system-ui, -apple-system, "Segoe UI", Roboto, sans-serif'])
      expect(body).toContain(value);
  } else if (path === "/theme.js") {
    for (const value of ["dataset.theme", "sima-theme", "localStorage.getItem", "localStorage.setItem", "catch", "DOMContentLoaded", "showModal()", "event.target === panel", "panel.getBoundingClientRect()", "aria-expanded", "cog.focus()"])
      expect(body).toContain(value);
    expect(body.match(/catch/g)).toHaveLength(2);
  } else expect(body).toBe((await readFile("assets/logo.svg", "utf8")).trim());
});

test("head theme script defaults to Glass and honors valid board choices regardless of OS", async () => {
  const script = await (await f.req("/theme.js")).text();
  for (const [stored, darkOS, expected] of [
    ["light", true, "light"], ["dark", false, "dark"], ["glass", true, "glass"],
    [null, true, "glass"], [null, false, "glass"], ["invalid", true, "glass"], ["Glass", false, "glass"],
    [undefined, true, "glass"],
  ] as const) {
    const dataset: { theme?: string } = {};
    let changePreference: ((event: { matches: boolean }) => void) | undefined;
    runInNewContext(script, {
      document: { documentElement: { dataset }, querySelectorAll: () => [], addEventListener: () => {} },
      localStorage: { getItem: () => {
        if (stored === undefined) throw new Error("Storage unavailable");
        return stored;
      } },
      matchMedia: () => ({
        matches: darkOS,
        addEventListener: (_event: string, callback: typeof changePreference) => { changePreference = callback; },
      }),
    });
    expect(dataset.theme).toBe(expected);
    changePreference?.({ matches: !darkOS });
    expect(dataset.theme).toBe(expected);
  }
});

test("head theme script fixes public pages to Glass without reading storage or watching OS", async () => {
  const script = await (await f.req("/theme.js")).text();
  for (const stored of ["light", "dark"]) {
    const dataset: { themeFixed: string; theme?: string } = { themeFixed: "glass" };
    const getItem = vi.fn(() => stored);
    const matchMedia = vi.fn();
    runInNewContext(script, {
      document: { documentElement: { dataset }, querySelectorAll: () => [], addEventListener: () => {} },
      localStorage: { getItem },
      matchMedia,
    });
    expect(dataset.theme).toBe("glass");
    expect(getItem).not.toHaveBeenCalled();
    expect(matchMedia).not.toHaveBeenCalled();
  }
});

test("theme buttons save board choices without changing public pages and fall back to Glass on storage failure", async () => {
  const script = await (await f.req("/theme.js")).text();
  for (const [fixed, blocked, expected] of [
    [true, false, "glass"], [false, false, "light"], [false, true, "glass"], [true, true, "glass"],
  ] as const) {
    const dataset: { themeFixed?: string; theme?: string } = fixed ? { themeFixed: "glass" } : {};
    let click!: () => void;
    const button = {
      dataset: { themeValue: "light" },
      setAttribute: vi.fn(),
      addEventListener: (_event: string, callback: () => void) => { click = callback; },
    };
    const control = { addEventListener: () => {} };
    const panel = { ...control, querySelector: () => control };
    const setItem = vi.fn(() => { if (blocked) throw new Error("Storage unavailable"); });
    runInNewContext(script, {
      document: {
        documentElement: { dataset }, querySelectorAll: () => [button],
        querySelector: (selector: string) => selector === "#settings-panel" ? panel : control,
        addEventListener: (_event: string, callback: () => void) => callback(),
      },
      localStorage: { getItem: () => null, setItem },
    });
    click();
    expect(setItem).toHaveBeenCalledWith("sima-theme", "light");
    expect(dataset.theme).toBe(expected);
    expect(button.setAttribute).toHaveBeenLastCalledWith("aria-pressed", String(expected === "light"));
  }
});

test.each(["light", "dark", "glass", "system", "invalid", undefined])("workspace mode %s respects local choice and fixed Glass", async boardMode => {
  const script = await (await f.req("/theme.js")).text();
  const valid = (value: string | null | undefined) => value && ["light", "dark", "glass"].includes(value) ? value : undefined;
  for (const stored of [null, "invalid", "light", "dark", "glass"]) {
    for (const fixed of [false, true]) {
      const dataset: { boardMode?: string; themeFixed?: string; theme?: string } = { boardMode };
      if (fixed) dataset.themeFixed = "glass";
      const matchMedia = vi.fn();
      runInNewContext(script, {
        document: { documentElement: { dataset }, querySelectorAll: () => [], addEventListener: () => {} },
        localStorage: { getItem: () => stored },
        matchMedia,
      });
      expect(dataset.theme).toBe(fixed ? "glass" : valid(stored) ?? valid(boardMode) ?? "glass");
      expect(matchMedia).not.toHaveBeenCalled();
    }
  }
});

test("Inter font is served with immutable caching and the original bytes", async () => {
  const response = await f.req("/fonts/inter-5.3.1-latin-wght-normal.woff2");
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe("font/woff2");
  expect(response.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
  expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  const bytes = Buffer.from(await response.arrayBuffer());
  expect(bytes.length).toBeGreaterThan(4);
  expect(bytes.subarray(0, 4).toString("ascii")).toBe("wOF2");
  expect(bytes).toEqual(await readFile("assets/inter-latin-wght-normal.woff2"));
});

test("Inter license is served verbatim", async () => {
  const response = await f.req("/fonts/inter-OFL.txt");
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toContain("text/plain");
  expect(await response.text()).toBe(await readFile("assets/inter-OFL.txt", "utf8"));
});

test("all rendered pages share theme assets, settings dialog and CSP, with Glass fixed outside the board", async () => {
  const h = await f.human(51);
  const client = await f.register();
  const consent = await f.authorize(client, h);
  const id = (await consent.clone().text()).match(/name="id" value="([^"]+)"/)![1];
  const approve = () => f.form(h, "/consent", { id, decision: "approve" });
  const returning = await approve();
  const code = (await consentCallback(returning.clone())).searchParams.get("code")!;
  expect((await f.exchange(client, code)).status).toBe(200);
  const approved = await approve();
  const denied = await f.form(h, "/consent", { id: await f.consentId(client, h), decision: "deny" });
  const failedUser = vi.spyOn(f.gh, "user").mockRejectedValueOnce(new Error("GitHub sign-in failed"));
  const unauthorized = await f.login(52).finally(() => failedUser.mockRestore());
  const responses = [
    ["landing", await f.req("/"), 200, "Sign in with GitHub"],
    ["board", await f.req("/", { headers: { cookie: h.cookie } }), 200, "Sign out"],
    ["consent", consent, 200, "Connect Bot to your sima board?"],
    ["returning after approval", returning, 200, "Connection approved."],
    ["returning after denial", denied, 200, "Connection denied."],
    ["already approved", approved, 200, "Connection already approved"],
    ["consent error", await f.req("/consent"), 404, "Could not complete the connection"],
    ["authorize error", await f.req("/authorize"), 400, "Could not complete the connection"],
    ["callback missing parameters", await f.req("/auth/github/callback"), 400, "Bad Request"],
    ["callback missing session state", await f.req("/auth/github/callback?state=missing&code=51"), 400, "Bad Request"],
    ["callback failed sign-in", unauthorized, 401, "Unauthorized"],
  ] as const;
  for (const [name, response, status, content] of responses) {
    expect(response.status, name).toBe(status);
    expect(response.headers.get("content-security-policy")).toBe(expectedCsp);
    expect(response.headers.get("content-security-policy")).toContain("img-src 'self'");
    const html = await response.text();
    expect(html, name).toContain(content);
    expect(html.match(/<html\b[^>]*>/)?.[0], name).toBe(name === "board" ? '<html lang="en" data-board-mode="system">' : '<html lang="en" data-theme-fixed="glass">');
    const head = html.match(/<head>(.*?)<\/head>/s)?.[1] ?? "";
    expect(head).toContain('<link rel="preload" as="font" type="font/woff2" crossorigin href="/fonts/inter-5.3.1-latin-wght-normal.woff2">');
    expect(head).toContain('<script src="/theme.js"></script>');
    expect(head).toContain('<meta name="color-scheme" content="light dark">');
    expect(head).toMatch(/href="\/theme\.css".*href="\/(?:style|consent)\.css"/s);
    if (name === "board") expect(head).toMatch(/href="\/style\.css".*href="\/avatar-colors\.css".*href="\/board-theme\.css\?v=[0-9a-f]+"/s);
    else {
      expect(head).not.toContain("/avatar-colors.css");
      expect(head).not.toContain("/board-theme.css");
    }
    for (const icon of [
      '<link rel="icon" href="/logo.svg" type="image/svg+xml">',
      '<link rel="icon" href="/favicon-32.png" sizes="32x32" type="image/png">',
      '<link rel="icon" href="/favicon.ico" sizes="any">',
      '<link rel="apple-touch-icon" href="/apple-touch-icon.png">',
    ]) expect(head).toContain(icon);
    const header = html.match(/<header\b[^>]*>([\s\S]*?)<\/header>/)?.[1] ?? "";
    const dialog = html.match(/<dialog id="settings-panel" class="settings-panel" aria-labelledby="settings-title">([\s\S]*?)<\/dialog>/)?.[1] ?? "";
    expect(header).toContain('<button type="button" class="settings-button" aria-label="Settings" aria-haspopup="dialog" aria-controls="settings-panel" aria-expanded="false">');
    expect(header).not.toContain('class="theme-options"');
    expect(dialog).toContain('<h2 id="settings-title">Settings</h2>');
    expect(dialog).toContain('aria-label="Close settings"');
    const group = dialog.match(/<div role="group" aria-label="Theme" class="theme-options">([^<]*(?:<button[^>]+>[^<]+<\/button>){3})<\/div>/)?.[1] ?? "";
    for (const [value, label, pressed] of [["light", "Light", "true"], ["dark", "Dark", "false"], ["glass", "Glass", "false"]])
      expect(group).toContain('<button type="button" class="theme-option" data-theme-value="' + value + '" aria-pressed="' + pressed + '">' + label + "</button>");
    expect(group.match(/aria-pressed="true"/g)).toHaveLength(1);
    expect(html).not.toContain('class="theme-toggle"');
    expect(dialog.includes('id="setup-text"')).toBe(html.includes('<body class="board">'));
    expect(html.includes('id="setup-text"')).toBe(html.includes('<body class="board">'));
    expect(html).not.toMatch(/<style\b|<script\b[^>]*>\s*[^<\s]|\sstyle\s*=|\son\w+\s*=/i);
  }
});

test("theme foregrounds meet AA contrast", () => {
  const rgba = (color: string) => {
    if (color.startsWith("#")) {
      const hex = color.length === 4 ? color.slice(1).replace(/./g, c => c + c) : color.slice(1);
      return [...hex.match(/../g)!.map(v => parseInt(v, 16)), 1];
    }
    return color.match(/^rgba\(([^)]+)\)$/)![1].split(",").map(Number);
  };
  const composite = (color: string, background: number[]) => {
    const [r, g, b, alpha] = rgba(color);
    return [r, g, b].map((channel, i) => channel * alpha + background[i] * (1 - alpha));
  };
  const luminance = (color: number[]) => {
    const rgb = color.slice(0, 3).map(v => v / 255)
      .map(v => v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4);
    return .2126 * rgb[0] + .7152 * rgb[1] + .0722 * rgb[2];
  };
  const contrast = (a: string, b: string | number[]) => {
    const values = [luminance(rgba(a)), luminance(typeof b === "string" ? rgba(b) : b)].sort((a, b) => b - a);
    return (values[0] + .05) / (values[1] + .05);
  };
  const parseTokens = (block: string) => Object.fromEntries([...block.matchAll(/--([\w-]+):\s*([^;]+);/g)].map(m => [m[1], m[2].trim()]));
  const shared = parseTokens(themeCss.split(":root {")[1].split("}")[0]);
  for (const mode of ["light", "dark", "glass"]) {
    const selector = mode === "glass" ? glassRoot : ':root[data-theme="' + mode + '"]';
    const block = themeCss.split(selector)[1].split("}")[0];
    const tokens = { ...shared, ...parseTokens(block) };
    // Check the raw page and translucent surfaces over every gradient stop,
    // including the darkest one. Nested white surfaces only lighten them further.
    const backgrounds = mode === "glass" ? tokens["page-background"].match(/#[\da-f]{6}/g)! : [tokens.bg];
    for (const background of backgrounds) {
      for (const surface of ["bg", "panel", "card", "card-hover"]) {
        const color = surface === "bg" ? rgba(background) : composite(tokens[surface], rgba(background));
        for (const text of ["text", "text-muted"])
          expect(contrast(tokens[text], color), mode + " " + text + "/" + surface).toBeGreaterThanOrEqual(4.5);
        expect(contrast(tokens["border-strong"], color)).toBeGreaterThanOrEqual(3);
        expect(contrast(tokens.focus, color)).toBeGreaterThanOrEqual(3);
        if (mode === "glass") {
          for (const status of ["input", "progress", "review", "done"])
            expect(contrast(tokens["status-" + status], color), status + "/" + surface).toBeGreaterThanOrEqual(3);
        }
      }
    }
    for (const bg of ["accent", "accent-hover"])
      expect(contrast(tokens["accent-contrast"], tokens[bg])).toBeGreaterThanOrEqual(4.5);
    expect(contrast(tokens["question-text"], tokens["question-bg"])).toBeGreaterThanOrEqual(4.5);
    if (mode !== "dark") {
      for (const bot of ["billing", "data", "docs", "release", "triage"])
        expect(contrast(tokens["preview-avatar-text"], tokens["preview-" + bot]), bot).toBeGreaterThanOrEqual(4.5);
    }
    if (mode === "glass") {
      for (let i = 0; i < 8; i++)
        expect(contrast(tokens["avatar-text"], tokens["avatar-" + i]), "avatar " + i).toBeGreaterThanOrEqual(4.5);
    }
  }
});

test("board layout confines scrolling to the board row, cards and bot details", async () => {
  const css = await (await f.req("/style.css")).text();
  expect(css).toMatch(/body\.board \{[^}]*height: 100vh; height: 100dvh;[^}]*min-height: 0;[^}]*overflow: hidden;/);
  expect(css).toContain("body.board > header { flex: none; }");
  expect(css).toMatch(/main\.board-columns \{[^}]*flex: 1 1 auto; min-height: 0;[^}]*overflow-x: auto; overflow-y: hidden;/);
  expect(css).toMatch(/\.board-column \{[^}]*display: flex; flex-direction: column;[^}]*min-height: 0;/);
  expect(css).toContain(".board-column h2 { flex: none;");
  expect(css).toMatch(/\.column-cards \{[^}]*flex: 1; min-height: 0; overflow-y: auto; overscroll-behavior: contain;[^}]*scrollbar-width: thin; scrollbar-color: var\(--border-strong\) var\(--panel\);/);
  expect(css).toContain(".column-cards:focus-visible { outline: 2px solid var(--focus);");
  expect(css).toMatch(/\.board-details \{[^}]*flex: none;[^}]*max-height: 40dvh;[^}]*overflow-y: auto;/);
  expect(css).toContain("@media (max-width: 900px)");
  expect(css).toContain("repeat(4, max(260px, 85vw))");
});
