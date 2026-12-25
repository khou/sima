import { chromium, type Browser, type Locator, type Page } from "playwright";
import { createServer } from "node:http";
import { randomUUID, createHash, randomBytes } from "node:crypto";
import pg from "pg";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { UnauthorizedError, type OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { OAuthClientInformationMixed, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import { CheckError, check, listen, close, seedMobileCards } from "./browser-support.js";
import { createApp } from "../src/app.js";
import { migrate } from "../src/db.js";
import { registerPush, setWebhook } from "../src/push.js";
import { testPng } from "../tests/png-fixture.js";

declare const stream: EventSource;
declare const pending: boolean;
declare const running: boolean;
async function step<T>(name: string, run: () => Promise<T>): Promise<T> {
  try {
    const result = await run();
    console.log("PASS " + name);
    return result;
  } catch (error) {
    // SDK errors can include HTTP bodies or authorization URLs. Never log them.
    console.error("FAIL " + name + (error instanceof CheckError ? ": " + error.message : error instanceof Error ? ": " + error.name : ""));
    throw new Error("Step failed");
  }
}
const database = process.env.DATABASE_URL ?? process.env.DATABASE_URL_TEST ?? "postgres://sima@localhost:55432/sima_browser_test";
if (!decodeURIComponent(new URL(database).pathname.slice(1)).endsWith("_test")) throw new Error("Test database name must end in _test");
const pool = new pg.Pool({ connectionString: database });
const appServer = createServer();
const mock = createServer();
const foreign = createServer();
let app: ReturnType<typeof createApp> | undefined;
let chrome: Browser | undefined;
let client: Client | undefined;
let transport: StreamableHTTPClientTransport | undefined;

async function main() {
  await step("Migrate database", () => migrate(pool));
  const { base, port } = await step("Start local app and mock GitHub", async () => {
    const port = await listen(appServer);
    const base = "http://localhost:" + port;
    const mockBase = "http://localhost:" + await listen(mock);
    let nextCode = 0;
    mock.on("request", (req, res) => {
      const url = new URL(req.url ?? "/", mockBase);
      const state = url.searchParams.get("state");
      if (url.pathname !== "/login/oauth/authorize" || !state) {
        res.writeHead(400).end();
        return;
      }
      const callback = new URL(base + "/auth/github/callback");
      callback.search = new URLSearchParams({ code: String(++nextCode), state }).toString();
      res.writeHead(302, { location: callback.href }).end();
    });
    app = createApp(pool, {
      DATABASE_URL: database, PUBLIC_URL: base, PORT: port,
      GITHUB_CLIENT_ID: "local-test", GITHUB_CLIENT_SECRET: "local-test",
      SIMA_COOKIE_KEY: Buffer.from("Fixed public SIMA test fixture: 0123456789 ABCDE").toString("base64"),
    }, {
      url: (state) => mockBase + "/login/oauth/authorize?" + new URLSearchParams({ state }),
      user: async () => ({ id: Date.now(), login: "e2e-human" }),
    }, { limits: { mcpRequestsPerBotPerMinute: 200 } }); // One test bot drives both viewport sizes in under a minute.
    appServer.on("request", app);
    return { base, port };
  });

  chrome = await step("Launch installed Chrome", () => chromium.launch({
    channel: "chrome", executablePath: process.platform === "linux" ? "/usr/bin/google-chrome" : undefined, headless: true,
  }));
  const page = await chrome.newPage();
  await page.context().addCookies([{ name: "sima_stream", value: "0", url: base }]);
  page.setDefaultTimeout(10000);
  let boardErrors = 0;
  let cspViolations = 0;
  const watchCsp = async (page: Page) => {
    await page.exposeFunction("recordCspViolation", () => { cspViolations++; });
    await page.addInitScript(() => {
      document.addEventListener("securitypolicyviolation", () => {
        (window as unknown as { recordCspViolation: () => void }).recordCspViolation();
      });
    });
  };
  await watchCsp(page);
  page.on("console", msg => {
    if (msg.type() === "error" && (page.url() === base + "/" || page.url().startsWith(base + "/authorize"))) boardErrors++;
  });
  page.on("pageerror", () => {
    if (page.url() === base + "/" || page.url().startsWith(base + "/authorize")) boardErrors++;
  });
  const posts: { path: string; status: number }[] = [];
  page.on("response", response => {
    if (response.request().method() === "POST") posts.push({
      path: new URL(response.url()).pathname, status: response.status(),
    });
  });
  await step("Landing demo plays and fits desktop and mobile", async () => {
    const mediaResponse = page.waitForResponse(response => /\/media\/sima-demo-[a-f0-9]{8}\.mp4$/.test(response.url()));
    const posterResponse = page.waitForResponse(response => /\/media\/sima-demo-[a-f0-9]{8}\.jpg$/.test(response.url()));
    await page.goto(base);
    const media = await mediaResponse, poster = await posterResponse;
    check([200, 206].includes(media.status()) && media.headers()["content-type"] === "video/mp4", "Demo video failed to load");
    check(poster.status() === 200 && poster.headers()["content-type"] === "image/jpeg", "Demo poster failed to load");
    const video = page.locator("video.landing-demo");
    check(await video.evaluate((el: HTMLVideoElement) => el.autoplay && el.muted && el.hasAttribute("muted") &&
      el.loop && el.playsInline && !el.controls && el.poster !== "" && el.width === 1280 && el.height === 720), "Unexpected demo video attributes");
    await page.waitForFunction(() => {
      const video = document.querySelector("video")!;
      return !video.paused && video.currentTime > 0.2;
    });
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 900 });
      check(await video.evaluate(el => {
        const rect = el.getBoundingClientRect();
        return rect.left >= 0 && rect.right <= innerWidth && document.documentElement.scrollWidth <= innerWidth &&
          Math.abs(rect.width / rect.height - 16 / 9) < 0.01;
      }), "Demo video overflow or incorrect aspect ratio at " + width);
    }
    check(cspViolations === 0, "Landing demo CSP violations");
  });
  await step("Landing demo pause button pauses, plays and stays readable on hover at 1440, 390 and 320", async () => {
    await page.goto(base);
    const video = page.locator("video.landing-demo");
    const toggle = page.locator("button.landing-demo-toggle");
    await page.waitForFunction(() => {
      const video = document.querySelector("video")!;
      return !video.paused && video.currentTime > 0.2;
    });
    for (const width of [1440, 390, 320]) {
      await page.setViewportSize({ width, height: 900 });
      check(await toggle.isVisible() && await toggle.getAttribute("aria-label") === "Pause video", "Pause button missing or mislabeled at " + width);
      const box = (await toggle.boundingBox())!;
      const frame = (await video.boundingBox())!;
      const min = width <= 640 ? 44 : 24;
      check(box.width >= min && box.height >= min, "Pause button smaller than " + min + "px at " + width);
      if (width > 640)
        check(box.x >= frame.x && box.y >= frame.y && box.x + box.width <= frame.x + frame.width &&
          box.y + box.height <= frame.y + frame.height, "Pause button outside the video at " + width);
      else
        check(box.y >= frame.y + frame.height && Math.abs(box.x + box.width - (frame.x + frame.width)) <= 1 &&
          await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
          "Pause button should sit below the video, aligned right, at " + width);
      await page.mouse.move(0, 0);
      await toggle.hover();
      await page.waitForTimeout(250);
      const contrast = await toggle.evaluate(el => {
        const luminance = (color: string) => {
          const [r, g, b] = color.match(/[\d.]+/g)!.slice(0, 3).map(Number).map(v => {
            const c = v / 255;
            return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
          });
          return 0.2126 * r + 0.7152 * g + 0.0722 * b;
        };
        const style = getComputedStyle(el);
        const [a, b] = [luminance(style.color), luminance(style.backgroundColor)].sort((x, y) => y - x);
        return (a + 0.05) / (b + 0.05);
      });
      check(contrast >= 3, "Hovered pause button icon contrast " + contrast.toFixed(2) + " below 3:1 at " + width);
      await page.mouse.move(0, 0);
      await toggle.click();
      await page.waitForFunction(() => document.querySelector("video")!.paused &&
        document.querySelector(".landing-demo-toggle")!.getAttribute("aria-label") === "Play video");
      const pausedAt = await video.evaluate((el: HTMLVideoElement) => el.currentTime);
      await page.waitForTimeout(400);
      check(await video.evaluate((el: HTMLVideoElement, t) => el.paused && el.currentTime === t, pausedAt), "Video kept playing after pause at " + width);
      await toggle.click();
      await page.waitForFunction(t => {
        const video = document.querySelector("video")!;
        return !video.paused && video.currentTime !== t;
      }, pausedAt);
      await page.waitForFunction(() => document.querySelector(".landing-demo-toggle")!.getAttribute("aria-label") === "Pause video");
    }
    await toggle.focus();
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Tab");
    check(await toggle.evaluate(el => el === document.activeElement && el.matches(":focus-visible") &&
      getComputedStyle(el).outlineStyle !== "none"), "Pause button focus not visible");
    check(cspViolations === 0, "Pause button CSP violations");
  });
  await step("Landing demo shows Play when autoplay is blocked", async () => {
    const context = await chrome!.newContext({ viewport: { width: 1440, height: 900 } });
    try {
      const blocked = await context.newPage();
      await watchCsp(blocked);
      // Headless Chrome ignores autoplay policy flags, so make play() reject and ignore the autoplay property.
      await blocked.addInitScript(() => {
        Object.defineProperty(HTMLMediaElement.prototype, "autoplay", { get: () => false, set: () => {} });
        HTMLMediaElement.prototype.play = () => Promise.reject(new DOMException("blocked", "NotAllowedError"));
      });
      await blocked.goto(base);
      const toggle = blocked.locator("button.landing-demo-toggle");
      await blocked.waitForFunction(() => document.querySelector(".landing-demo-toggle")!.getAttribute("aria-label") === "Play video");
      check(await toggle.isVisible() && await blocked.locator("video.landing-demo").evaluate((el: HTMLVideoElement) => el.paused), "Blocked autoplay should show Play");
      check(cspViolations === 0, "Blocked autoplay CSP violations");
    } finally {
      await context.close();
    }
  });
  await step("Landing demo respects reduced motion", async () => {
    const context = await chrome!.newContext({ reducedMotion: "reduce", viewport: { width: 1440, height: 900 } });
    try {
      const reduced = await context.newPage();
      await watchCsp(reduced);
      await reduced.goto(base);
      const video = reduced.locator("video.landing-demo");
      await reduced.waitForFunction(() => document.querySelector("video")!.readyState >= 1);
      check(await video.evaluate((el: HTMLVideoElement) => el.paused && el.currentTime === 0 && !el.autoplay &&
        el.controls && el.poster !== ""), "Reduced motion demo should stay on poster with controls");
      check(await reduced.locator("button.landing-demo-toggle").isHidden(), "Pause button should be hidden under reduced motion");
      await reduced.emulateMedia({ reducedMotion: "no-preference" });
      await reduced.waitForFunction(() => document.querySelector("video")!.currentTime > 0.2);
      await reduced.emulateMedia({ reducedMotion: "reduce" });
      await reduced.waitForFunction(() => {
        const video = document.querySelector("video")!;
        return video.paused && video.currentTime === 0 && !video.autoplay && video.controls;
      });
      check(cspViolations === 0, "Reduced motion demo CSP violations");
    } finally {
      await context.close();
    }
  });
  await step("Chrome GitHub sign-in", async () => {
    await page.goto(base);
    await page.evaluate(() => localStorage.setItem("sima-theme", "light"));
    await page.reload();
    check(await page.locator("html").getAttribute("data-theme") === "glass", "Landing did not ignore saved Light");
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    const dialog = page.locator("#settings-panel");
    for (const name of ["Dark", "Light"]) {
      await dialog.getByRole("button", { name, exact: true }).click();
      check(await page.evaluate(() => localStorage.getItem("sima-theme")) === name.toLowerCase(), "Landing theme choice not saved for board");
      check(await page.locator("html").getAttribute("data-theme") === "glass", "Landing theme changed away from Glass");
      check(await dialog.getByRole("button", { name: "Glass", exact: true }).getAttribute("aria-pressed") === "true", "Glass should stay selected on landing");
    }
    await dialog.getByRole("button", { name: "Close settings" }).click();
    const heroHeading = page.locator(".landing-hero h1");
    check(await heroHeading.textContent() === "Your bots handle many tasks at once. sima keeps you organized and up to date.", "Missing landing headline");
    check(await page.locator(".landing-preview").count() === 0, "Static landing preview still present");
    await page.evaluate(() => document.fonts.ready);
    for (const width of [320, 390, 540, 541, 760, 900, 901, 1100, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      check(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "Landing overflow at " + width);
    }
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.getByRole("link", { name: "Sign in with GitHub" }).click();
    const welcome = page.getByRole("dialog", { name: "Get started" });
    await welcome.waitFor();
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: base });
    await welcome.getByRole("button", { name: "Copy bot instructions" }).click();
    await welcome.locator(".copy-button.copied").waitFor();
    check(await welcome.getByRole("status").textContent() === "Copied", "Missing welcome copy announcement");
    check(await page.evaluate(() => navigator.clipboard.readText()) === await page.locator("#setup-text").textContent(), "Welcome clipboard mismatch");
    check(await welcome.locator("details[open]").count() === 0, "Copy expanded welcome instructions");
    await welcome.getByRole("button", { name: "Got it" }).click();
    await page.getByRole("button", { name: "Sign out" }).waitFor();
    check(await page.locator("html").getAttribute("data-theme") === "light", "Board did not honor saved Light from landing");
    await page.evaluate(() => localStorage.removeItem("sima-theme"));
    check(await page.locator('header svg[aria-label="sima"]').count() === 1, "Missing inline logo");
    check(await page.locator("header img").count() === 0, "Unexpected header image");
    check(await page.locator("link[rel*=icon]").count() === 4, "Missing favicon links");
    const response = await page.request.get(base);
    check(response.headers()["content-security-policy"] === "default-src 'none'; style-src 'self'; script-src 'self'; img-src 'self'; media-src 'self'; font-src 'self'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'", "Unexpected board CSP");
    await page.waitForLoadState("load");
    check(await page.evaluate(async () => {
      await document.fonts.ready;
      return document.fonts.check('16px Inter') &&
        Array.from(document.fonts).some(font => font.family.replace(/["']/g, "") === "Inter" && font.status === "loaded");
    }), "Inter font failed to load");
    check(cspViolations === 0, "Board CSP violations");
  });
  await step("Theme defaults to Dark regardless of OS, ignores invalid storage, and persists explicit choices", async () => {
    await page.evaluate(() => localStorage.removeItem("sima-theme"));
    await page.emulateMedia({ colorScheme: "dark" });
    const reloadBoard = async () => {
      await page.reload();
      await page.getByRole("button", { name: "Close Get started" }).click();
    };
    await reloadBoard();
    const cog = page.getByRole("button", { name: "Settings", exact: true });
    const dialog = page.locator("#settings-panel");
    const options = dialog.getByRole("group", { name: "Theme" });
    const assertTheme = async (theme: "light" | "dark" | "glass") => {
      check(await page.locator("html").getAttribute("data-theme") === theme, "Expected " + theme + " theme");
      check(await options.getByRole("button").count() === 3, "Expected three theme options");
      for (const name of ["Light", "Dark", "Glass"]) {
        check(await options.getByRole("button", { name, exact: true }).getAttribute("aria-pressed") === String(name.toLowerCase() === theme), "Incorrect pressed state for " + name);
      }
    };
    await cog.click();
    await assertTheme("dark");
    await page.emulateMedia({ colorScheme: "light" });
    await assertTheme("dark");
    await reloadBoard();
    await cog.click();
    await assertTheme("dark");
    await page.evaluate(() => localStorage.setItem("sima-theme", "invalid"));
    await reloadBoard();
    await cog.click();
    await assertTheme("dark");
    await options.getByRole("button", { name: "Dark", exact: true }).click();
    await assertTheme("dark");
    check(await page.evaluate(() => localStorage.getItem("sima-theme")) === "dark", "Theme not stored");
    await reloadBoard();
    check(await page.locator("html").getAttribute("data-theme") === "dark", "Theme lost on reload");
    await cog.click();
    await assertTheme("dark");
    await options.getByRole("button", { name: "Light", exact: true }).click();
    await page.emulateMedia({ colorScheme: "dark" });
    await assertTheme("light");
    await options.getByRole("button", { name: "Glass", exact: true }).click();
    await assertTheme("glass");
    check(await page.evaluate(() => localStorage.getItem("sima-theme")) === "glass", "Glass not stored");
    await page.emulateMedia({ colorScheme: "light" });
    await assertTheme("glass");
    await reloadBoard();
    check(await page.locator("html").getAttribute("data-theme") === "glass", "Glass lost on reload");
    check(await page.locator(".board-column").first().evaluate(el => getComputedStyle(el).backdropFilter !== "none"), "Glass column missing backdrop filter");
    await cog.click();
    await assertTheme("glass");
    await dialog.getByRole("button", { name: "Close settings" }).click();
    await dialog.waitFor({ state: "hidden" });
    check(cspViolations === 0, "Glass board CSP violations");
  });
  const hopContext = await chrome.newContext();
  await hopContext.addCookies(await page.context().cookies());
  const hopPage = await hopContext.newPage();
  const serverB = createServer();
  const serverA = createServer();
  try {
    const target = "http://127.0.0.1:" + await listen(serverB, "127.0.0.1") + "/cb";
    const callback = "http://localhost:" + await listen(serverA) + "/cb";
    let received: URLSearchParams | undefined;
    serverB.on("request", (req, res) => {
      const url = new URL(req.url ?? "/", target);
      if (url.pathname === "/cb") received = url.searchParams;
      res.end("Connected");
    });
    serverA.on("request", (req, res) => {
      const url = new URL(req.url ?? "/", callback);
      res.writeHead(308, { location: target + url.search }).end();
    });
    const violations: string[] = [];
    hopPage.on("console", msg => {
      if (/content security policy|form-action/i.test(msg.text())) violations.push("CSP violation");
    });
    for (const double of [false, true]) {
      await step(double ? "Chrome double Approve follows a cross-origin redirect hop" : "Chrome Approve follows a cross-origin redirect hop", async () => {
        received = undefined;
        violations.length = 0;
        const registration = await hopPage.request.post(base + "/register", { data: {
          client_name: double ? "Maple" : "Harbor", redirect_uris: [callback], token_endpoint_auth_method: "none",
        } });
        check(registration.status() === 201, "DCR failed");
        const { client_id } = await registration.json();
        const verifier = randomBytes(32).toString("base64url");
        const state = randomUUID();
        await hopPage.goto(base + "/authorize?" + new URLSearchParams({
          client_id, redirect_uri: callback, response_type: "code", state,
          code_challenge: createHash("sha256").update(verifier).digest("base64url"),
          code_challenge_method: "S256",
        }));
        const approve = hopPage.getByRole("button", { name: "Approve" });
        if (double) await approve.dblclick();
        else await approve.click();
        await hopPage.waitForURL(target + "**", { timeout: 10000 });
        check(violations.length === 0, "CSP blocked the callback");
        const query = received as URLSearchParams | undefined;
        const code = query?.get("code");
        check(code && query?.get("state") === state, "Missing callback code or state");
        const exchanged = await hopPage.request.post(base + "/token", { form: {
          client_id, grant_type: "authorization_code", redirect_uri: callback, code, code_verifier: verifier,
        } });
        check(exchanged.status() === 200, "Code exchange failed");
        const { access_token } = await exchanged.json();
        const init = await hopPage.request.post(base + "/mcp", {
          headers: { authorization: "Bearer " + access_token, accept: "application/json, text/event-stream" },
          data: { jsonrpc: "2.0", id: 1, method: "initialize", params: {
            protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "hop-test", version: "1" },
          } },
        });
        check(init.status() === 200 && (await init.json()).result, "MCP initialize failed");
      });
    }
  } finally {
    await hopContext.close();
    await Promise.all([close(serverA), close(serverB)]);
  }
  await step("Board copy setup text and responsive layout", async () => {
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: base });
    const cog = page.getByRole("button", { name: "Settings", exact: true });
    const dialog = page.locator("#settings-panel");
    await cog.click();
    check(await dialog.evaluate(el => (el as HTMLDialogElement).open), "Settings dialog did not open");
    check(await cog.getAttribute("aria-expanded") === "true", "Settings button not expanded");
    check(await dialog.getByRole("button", { name: "Close settings" }).evaluate(el => document.activeElement === el), "Settings did not receive focus");
    const setup = await page.locator("#setup-text").textContent();
    check(!!setup && setup.includes(base + "/mcp"), "Missing local setup text");
    check(setup.includes("review (In review / Blocked): You wait on someone other than the board owner. A watcher checks the item for replies or changes in state. If you cannot set up a watcher, use input."), "Missing review status meaning");
    check(setup.includes("Start one workstream for each separate task or goal."), "Missing setup purpose");
    const instructions = dialog.getByText("Bot instructions", { exact: true });
    check(await instructions.evaluate(el => !el.closest("details")!.open), "Bot instructions should start collapsed");
    await dialog.getByRole("button", { name: "Copy bot instructions" }).click();
    await dialog.locator(".copy-button.copied").waitFor();
    const copied = await page.evaluate(() => navigator.clipboard.readText());
    check(copied === setup, "Clipboard text differs from setup");
    check(copied === copied.trim(), "Clipboard text has surrounding whitespace");
    check(await dialog.locator(".setup-block [role=status]").textContent() === "Copied", "Missing copied announcement");
    check(await dialog.locator(".setup-block details[open]").count() === 0, "Copy expanded Settings instructions");
    await instructions.click();
    for (const width of [320, 390, 900, 901, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      check(await dialog.evaluate(el => {
        const rect = el.getBoundingClientRect();
        return rect.left >= 0 && rect.right <= innerWidth && rect.top >= 0 && rect.bottom <= innerHeight && el.scrollWidth <= el.clientWidth;
      }), "Settings panel overflow at " + width);
      const layout = await page.locator("#setup-text").evaluate(code => {
        const pre = code.closest("pre")!.getBoundingClientRect();
        const button = code.closest(".setup-block")!.querySelector(".copy-button")!.getBoundingClientRect();
        const range = document.createRange();
        range.selectNodeContents(code);
        const lines = Array.from(range.getClientRects());
        return {
          top: lines[0].top - pre.top,
          overlap: lines.some(line =>
            line.left < button.right && line.right > button.left &&
            line.top < button.bottom && line.bottom > button.top),
        };
      });
      check(Math.abs(layout.top - 15) <= 5, "Unexpected setup text top at " + width);
      check(!layout.overlap, "Copy button overlaps setup text at " + width);
      check(await page.evaluate(() => document.documentElement.scrollWidth === innerWidth), "Page overflow at " + width);
      check(await page.locator(".board-column").count() === 4, "Expected four columns");
      const reviewHeading = page.locator(".board-column.column-review h2");
      check((await reviewHeading.textContent())?.startsWith("In review / Blocked "), "Missing board review label");
      check(await reviewHeading.evaluate(el => el.scrollWidth <= el.clientWidth), "Board review heading overflow at " + width);
      check(await page.locator(".column-review .column-cards").getAttribute("aria-label") === "In review / Blocked cards", "Missing review cards accessible label");
      check(await page.locator(".board-columns").evaluate(el => el.scrollWidth > el.clientWidth) === (width <= 900), "Unexpected board scrolling at " + width);
      check(await page.locator(".board-column + .board-column").evaluateAll(columns =>
        columns.every(column => getComputedStyle(column).borderLeftWidth === "1px")), "Missing column dividers");
    }
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    await page.waitForFunction(() => document.querySelector(".settings-button")?.getAttribute("aria-expanded") === "false");
    check(await cog.evaluate(el => document.activeElement === el), "Escape did not restore cog focus");
    await cog.click();
    await dialog.click({ position: { x: 6, y: 6 } });
    check(await dialog.evaluate(el => (el as HTMLDialogElement).open), "Dialog padding click closed settings");
    await page.mouse.click(1, 1);
    await dialog.waitFor({ state: "hidden" });
    await page.waitForFunction(() => document.querySelector(".settings-button")?.getAttribute("aria-expanded") === "false");
    check(await cog.evaluate(el => document.activeElement === el), "Backdrop did not restore cog focus");
    await page.setViewportSize({ width: 1280, height: 720 });
  });
  await step("SDK OAuth public DCR, consent, PKCE and MCP connect", async () => {
    const redirectUrl = "http://127.0.0.1:" + port + "/cb";
    let information: OAuthClientInformationMixed | undefined;
    let tokens: OAuthTokens | undefined;
    let verifier = "";
    let code: string | null = null;
    const state = randomUUID();
    const provider: OAuthClientProvider = {
      redirectUrl,
      clientMetadata: {
        client_name: "SIMA local e2e bot",
        redirect_uris: [redirectUrl],
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
      },
      state: () => state,
      clientInformation: () => information,
      saveClientInformation: (value) => { information = value; },
      tokens: () => tokens,
      saveTokens: (value) => { tokens = value; },
      saveCodeVerifier: (value) => { verifier = value; },
      codeVerifier: () => verifier,
      async redirectToAuthorization(url) {
        check(url.searchParams.get("code_challenge_method") === "S256", "Expected PKCE");
        await page.route(redirectUrl + "**", route => route.fulfill({ body: "Connected" }));
        await page.goto(url.href);
        check(await page.getByRole("heading", { name: "Connect SIMA local e2e bot to your sima board?" }).isVisible(), "Missing consent title");
        check(await page.locator("html").getAttribute("data-theme") === "glass", "Glass lost on consent");
        check(await page.locator(".consent-layout main").evaluate(el => getComputedStyle(el).backdropFilter !== "none"), "Glass consent card missing backdrop filter");
        check(cspViolations === 0, "Glass consent CSP violations");
        for (const width of [320, 390, 1440]) {
          await page.setViewportSize({ width, height: 900 });
          check(await page.evaluate(() => document.documentElement.scrollWidth === innerWidth), "Consent overflow at " + width);
          check(await page.getByRole("button", { name: "Approve" }).isVisible(), "Missing approve button");
        }
        await page.goto(base + "/consent");
        check(await page.getByText("Try connecting again from your bot.").isVisible(), "Missing friendly error");
        check(await page.locator("html").getAttribute("data-theme") === "glass", "Glass lost on consent error");
        check(cspViolations === 0, "Glass consent error CSP violations");
        for (const width of [320, 390, 1440]) {
          await page.setViewportSize({ width, height: 900 });
          check(await page.evaluate(() => document.documentElement.scrollWidth === innerWidth), "Consent error overflow at " + width);
        }
        await page.setViewportSize({ width: 1280, height: 720 });
        await page.goto(url.href);
        await page.reload();
        await page.getByRole("button", { name: "Approve" }).click();
        await page.waitForURL(redirectUrl + "**");
        const callback = new URL(page.url());
        check(callback.searchParams.get("state") === state, "Invalid callback");
        code = callback.searchParams.get("code");
        check(code, "Missing authorization code");
      },
    };
    transport = new StreamableHTTPClientTransport(new URL(base + "/mcp"), { authProvider: provider });
    client = new Client({ name: "sima-e2e", version: "1.0.0" });
    try {
      await client.connect(transport);
      throw new Error("Expected authorization redirect");
    } catch (error) {
      check(error instanceof UnauthorizedError, "Unexpected connection error");
    }
    check(code && information && verifier, "Missing OAuth flow state");
    await transport.finishAuth(code);
    check(tokens, "Missing OAuth tokens");
    // The SDK marks the first transport started even when initialization needs OAuth.
    await client.close();
    await transport.close();
    transport = new StreamableHTTPClientTransport(new URL(base + "/mcp"), { authProvider: provider });
    client = new Client({ name: "sima-e2e", version: "1.0.0" });
    await client.connect(transport);
  });
  const bot = client!;
  type ToolData = {
    result: { id: string } | { id: string }[] | null;
    unread_answers: { id: string; answer: string }[];
    owner_messages: { workstream_id: string; body: string }[];
    new_tasks: { workstream_id: string; subject: string; goal: string | null }[];
  };
  async function call(name: string, args: Record<string, unknown> = {}): Promise<ToolData> {
    const response = await bot.callTool({ name, arguments: args });
    check(!response.isError && Array.isArray(response.content), "Tool failed");
    const first = response.content[0];
    check(first?.type === "text", "Missing tool response");
    const data = JSON.parse(first.text) as ToolData;
    check(Array.isArray(data.unread_answers), "Missing answers");
    return data;
  }
  async function idCall(name: string, args: Record<string, unknown>) {
    const { result } = await call(name, args);
    check(result && !Array.isArray(result) && result.id, "Missing result ID");
    return result.id;
  }
  const subject = "Plan a weekend ride";
  const ride = await idCall("start_workstream", { subject, goal: "Find a quiet loop.", name: "Scout", project: "Outdoors" });
  const map = "[Trail map](https://example.org/map)";
  await call("update", { workstream_id: ride, line: "Compared routes. " + map, summary: "Found **two routes**.",
    next: "Share the route.", deliverable: "**Route options**\n- River loop, 12 km on paved trails\n- Hill loop, 16 km with two climbs\n" + map });
  await call("ask", { workstream_id: ride, question: "Which route?", options: ["River", "Hills"], context: "The river trail has less traffic." });
  const legacy = await idCall("start_workstream", { subject: "Pack for the ride", name: "Piper", project: "Outdoors" });
  await call("update", { workstream_id: legacy, line: "Checking the forecast." });
  for (const [width, height] of [[1440, 900], [390, 844]]) {
    for (const view of ["Board", "Stream"]) {
      await step(view + " shows structured cards and preserves open panels at " + width, async () => {
        await page.setViewportSize({ width, height });
        await page.context().addCookies([{ name: "sima_stream", value: view === "Stream" ? "1" : "0", url: base }]);
        await page.goto(base);
        await page.waitForFunction(() => stream.readyState === EventSource.OPEN && !pending && !running);
        if (view === "Stream") {
          await page.getByRole("button", { name: /Plan a weekend ride/ }).press("Enter");
        } else {
          const old = page.locator("article", { hasText: "Pack for the ride" });
          check(await old.locator(".live-line").innerText() === "Checking the forecast." &&
            (await old.locator("summary").allTextContents()).join() === "History" &&
            !/Goal|Done|Next/.test(await old.innerText()), "Legacy card changed");
        }
        const card = page.locator("article", { hasText: subject });
        const text = await card.innerText();
        check(/Goal.*Find a quiet loop.*Done.*Found two routes.*Which route\?.*Next.*Share the route.*Result.*History/is.test(text),
          "Missing or unordered card sections");
        const result = card.locator("details.result"), history = card.locator("details.history");
        check(!await card.locator("details[open]").count(), "Panels should start closed");
        for (const panel of [result, history]) {
          const toggle = panel.locator("summary");
          if (width === 390) check(await toggle.evaluate(el => {
            const rect = el.getBoundingClientRect();
            return rect.height >= 44 && rect.width >= 44;
          }), "Small panel target");
          await toggle.click();
        }
        check(await result.locator("strong").innerText() === "Route options" && (await history.innerText()).includes("Scout") &&
          await history.locator("time").first().isVisible(), "Missing Markdown result or history details");
        check(await card.evaluate(el => el.scrollWidth <= el.clientWidth && document.documentElement.scrollWidth <= innerWidth),
          "Expanded card overflows");
        if (process.env.SCREENSHOT_DIR && view === "Board")
          await page.screenshot({ path: process.env.SCREENSHOT_DIR + (width === 390 ? "/phone.png" : "/desktop.png") });
        const count = await history.locator("time").count();
        const panel = width === 390 ? history : result;
        const link = panel.getByRole("link", { name: "Trail map" });
        await panel.locator("summary").press("Tab");
        check(await link.evaluate(el => el === document.activeElement), "Tab skipped the panel link");
        await call("update", { workstream_id: ride, line: view === "Board" ? "Checked the trail map." : "Checked the elevation." });
        await history.locator("time").nth(count).waitFor({ timeout: 5000 });
        check(await card.locator("details[open]").count() === 2, "Refresh closed a panel");
        check(await link.evaluate(el => el === document.activeElement), "Refresh lost focus on the panel link");
        if (width === 390 && view === "Stream") {
          await call("update", { workstream_id: ride, line: "Mapped the [route](https://example.org/map).", deliverable: "Trail notes\n".repeat(600) });
          const notes = result.locator("div", { hasText: "Trail notes" });
          await notes.waitFor();
          check(await link.evaluate(el => el === document.activeElement), "Focus moved to a newer history entry with the same URL");
          await notes.evaluate(el => { el.scrollTop = 120; });
          await call("set_status", { workstream_id: ride, status: "progress" });
          await card.locator(".question").waitFor({ state: "detached" });
          check(await notes.evaluate(el => el.scrollTop === 120), "Lost position in a long result");
        }
        await history.locator("summary").click();
        await result.locator("summary").click();
        check(!await card.locator("details[open]").count(), "Panels did not collapse");
        check(!boardErrors && !cspViolations, "Console, page or CSP errors on structured card");
      });
    }
  }
  await page.context().addCookies([{ name: "sima_stream", value: "0", url: base }]);
  const checkControl = async (control: Locator) => check(await control.evaluate(el => {
    const box = el.getBoundingClientRect();
    return box.width >= 44 && box.height >= 44 &&
      (!el.matches("input,textarea") || parseFloat(getComputedStyle(el).fontSize) >= 16);
  }), "Small target or text box in the board form");
  const screenshot = async (page: Page, name: string) => {
    if (process.env.SCREENSHOT_DIR)
      await page.screenshot({ path: process.env.SCREENSHOT_DIR + (page.viewportSize()?.width === 390 ? "/phone-" : "/desktop-") + name + ".png" });
  };
  for (const [width, height] of [[1440, 900], [390, 844]]) {
    const phone = width === 390;
    const card = page.locator("article", { hasText: "Pack for the ride" });
    const form = card.locator('form[action="/api/cards/' + legacy + '/messages"]');
    const note = form.getByRole("textbox", { name: "Send a note to Piper" });
    await step("Send a note, preserve its draft during a live update and see the bot read it at " + width, async () => {
      await page.setViewportSize({ width, height });
      await page.goto(base);
      await page.waitForFunction(() => stream.readyState === EventSource.OPEN && !pending && !running);
      const body = phone ? "Pack two water bottles." : "Keep the pack under 5 kg.";
      const line = phone ? "Checked the water stops." : "Added a first aid kit.";
      await note.fill(body);
      await note.blur();
      await call("update", { workstream_id: legacy, line });
      await page.waitForFunction(() => pending && !running);
      check(await note.inputValue() === body && !(await card.innerText()).includes(line), "Note draft did not pause refresh");
      await form.getByRole("button", { name: "Send", exact: true }).click();
      await card.getByText("Sent", { exact: true }).waitFor();
      check((await card.innerText()).includes(body) && (await card.innerText()).includes(line) && !await note.inputValue(),
        "Failed to render the note as text or resume refresh");
      await screenshot(page, "note");
      await call("check_answers", { name: "Piper" });
      await card.getByText("Sent", { exact: true }).waitFor({ state: "hidden" });
      check(await card.getByText("Read", { exact: true }).first().isVisible(), "Missing read receipt");
      check(!boardErrors && !cspViolations, "Console, page or CSP errors on note");
    });
    await step("Create a task and preserve its selected bot, title and goal during a live update at " + width, async () => {
      await page.waitForFunction(() => stream.readyState === EventSource.OPEN && !pending && !running);
      const create = page.getByRole("button", { name: "New task", exact: true });
      const dialog = page.locator("dialog.task-dialog");
      for (const control of [note, form.getByRole("button", { name: "Send", exact: true }), card.locator(".status-request"), card.locator(".context-button"), create])
        await checkControl(control);
      if (phone) await create.click();
      else await create.press("Enter");
      const choice = dialog.locator('label:has(input[data-name="Scout"])');
      await choice.click();
      check(await choice.locator(".avatar, .avatar-img").isVisible(), "Missing bot avatar");
      await dialog.getByText("Scout reads new tasks on its next check.").waitFor();
      const title = phone ? "Find a cafe near the trail" : "Find a shorter route";
      const goal = phone ? "Plan a lunch stop by the river." : "Keep the climb < 200 m.";
      const titleBox = dialog.locator('[name="title"]'), goalBox = dialog.locator('[name="goal"]');
      await titleBox.fill(title);
      await goalBox.fill(goal);
      const line = phone ? "Bottles are ready." : "Marked the essentials.";
      await call("update", { workstream_id: legacy, line });
      await page.waitForFunction(() => pending && !running);
      check(await choice.getByRole("radio").isChecked() && await titleBox.inputValue() === title && await goalBox.inputValue() === goal,
        "Live update lost the task draft");
      check(await dialog.evaluate(el => {
        const box = el.getBoundingClientRect();
        return el.scrollWidth <= el.clientWidth && box.left >= 0 && box.right <= innerWidth &&
          box.top >= 0 && box.bottom <= innerHeight && (innerWidth > 640 || innerHeight - box.bottom < 1);
      }), "Task dialog overflows or phone sheet is not at the bottom");
      const submit = dialog.getByRole("button", { name: "Create task" });
      for (const control of [choice, titleBox, goalBox, submit]) await checkControl(control);
      await screenshot(page, "composer");
      if (phone) await submit.click();
      else await goalBox.press("Enter");
      await dialog.waitFor({ state: "hidden" });
      if (!phone) check(await create.evaluate(el => document.activeElement === el && el.matches(":focus-visible")),
        "Closing the composer did not restore keyboard focus");
      const task = page.locator(".column-progress article", { has: page.getByRole("heading", { name: title, exact: true }) });
      await task.getByText("Waiting for Scout to pick up").waitFor();
      check((await task.innerText()).includes(goal) && (await card.innerText()).includes(line), "Missing goal or deferred update");
      await page.waitForFunction(text => {
        const box = Array.from(document.querySelectorAll("article h3")).find(h => h.textContent === text)?.getBoundingClientRect();
        return box && box.left >= 0 && box.right <= innerWidth && box.top >= 0 && box.bottom <= innerHeight;
      }, title);
      await screenshot(page, "task");
      const { new_tasks } = await call("check_answers", { name: "Scout" });
      check(new_tasks.length === 1 && new_tasks[0].subject === title, "Expected one task for Scout");
      await call("set_status", { workstream_id: new_tasks[0].workstream_id, status: "done" });
      await task.waitFor({ state: "detached" });
      check(!boardErrors && !cspViolations, "Console, page or CSP errors on task");
    });
    await step("Show Sent and the new task while an answer stays unfinished at " + width, async () => {
      await call("ask", { workstream_id: ride, question: "Which route?", options: ["River", "Hills"], context: "Choose a trail." });
      const answer = page.getByRole("textbox", { name: "Your answer" });
      const draft = "Maybe the river if";
      await answer.fill(draft);
      const body = phone ? "Bring a rain cover." : "Pack a light <jacket>.";
      await note.fill(body);
      await form.getByRole("button", { name: "Send", exact: true }).click();
      const receipt = card.locator(".owner-note", { hasText: body }).getByText("Sent", { exact: true });
      await receipt.waitFor({ timeout: 3000 });
      check(await answer.inputValue() === draft && !await note.inputValue(), "Sending the note changed the wrong draft");

      const title = phone ? "Check the bike lights" : "Check the tire pressure";
      await page.getByRole("button", { name: "New task", exact: true }).click();
      const dialog = page.locator("dialog.task-dialog");
      await dialog.locator('label:has(input[data-name="Scout"])').click();
      await dialog.getByLabel("Title").fill(title);
      await dialog.getByRole("button", { name: "Create task" }).click();
      const task = page.locator(".column-progress article", { hasText: title });
      await task.getByText("Waiting for Scout to pick up").waitFor({ timeout: 3000 });
      check(await receipt.isVisible() && await answer.inputValue() === draft, "Creating the task lost the receipt or draft");
      await screenshot(page, "draft");
      const { new_tasks } = await call("check_answers", { name: "Scout" });
      check(new_tasks.length === 1 && new_tasks[0].subject === title, "Expected one new task");
      await call("set_status", { workstream_id: new_tasks[0].workstream_id, status: "done" });
      await call("check_answers", { name: "Piper" });
      await answer.fill("");
      await answer.blur();
      await task.waitFor({ state: "detached" });
      await card.locator(".owner-note", { hasText: body }).getByText("Read", { exact: true }).waitFor();
    });
  }
  for (const [width, height] of [[1440, 900], [390, 844]]) {
    const phone = width === 390;
    const tab = await chrome.newPage({
      storageState: await page.context().storageState(), viewport: { width, height }, hasTouch: phone, isMobile: phone,
    });
    tab.setDefaultTimeout(10000);
    await watchCsp(tab);
    let testingFailedRefresh = false;
    tab.on("console", msg => {
      if (testingFailedRefresh && msg.location().url === base + "/" && msg.text().includes("503")) return;
      if (msg.type() === "error") boardErrors++;
    });
    tab.on("pageerror", () => { boardErrors++; });
    let submissions = 0;
    tab.on("request", req => { if (req.method() === "POST") submissions++; });
    await tab.addInitScript(phone => {
      class Recognition {
        lang = "";
        onresult?: (event: unknown) => void;
        onend?: () => void;
        start() {
          if (this.lang !== navigator.language || Reflect.get(window, "recording")) throw new Error("Invalid recording");
          Reflect.set(window, "recording", true);
        }
        stop() {
          const transcript = Reflect.get(window, "transcript");
          const result = () => this.onresult?.({ resultIndex: 0, results: [Object.assign([{ transcript }], { isFinal: true })] });
          if (Reflect.get(window, "stall")) {
            setTimeout(result, 100);
            return;
          }
          Reflect.set(window, "recording", false);
          result();
          this.onend?.();
        }
        abort() { Reflect.set(window, "recording", false); }
      }
      const speech = sessionStorage.getItem("unsupported") ? undefined : Recognition;
      Object.assign(window, { SpeechRecognition: phone ? undefined : speech, webkitSpeechRecognition: phone ? speech : undefined });
    }, phone);
    const artifact = "**Saturday ride**\n\nMeet at the station at 9 am. Bring water and a spare tube.\n\n" +
      "- Follow the river path to the old bridge.\n- Pause at the lookout for photos.\n- Return through the park.\n\n" +
      "The route is 12 km and mostly flat. We will take a break at the cafe.\n\n" +
      "Meet near the bike racks on the south side of the station. We will leave at 9:15 and return by noon.\n\n" +
      "There is a water fountain beside the cafe and another at the park entrance. Both stops have space to lock bikes.\n\n" +
      "The last train before the ride arrives at 8:45. Take the ramp down to the riverside exit.\n\n" +
      "If rain is in the forecast, check for an update before you leave.\n\n" + map;
    const edited = "Meet at the station at 10 am. We will ride the river loop together.";
    const reason = "Check the weather first.";
    await tab.goto(base);
    for (const [decision, action, button] of [
      ["approve", "Share the route", "Approve"],
      ["approve_edited", "Send the ride invitation", "Approve with edits"],
      ["reject", "Publish the weekend plan", "Confirm rejection"],
    ]) {
      await step(button + " on an approval card at " + width, async () => {
        await tab.waitForFunction(() => stream.readyState === EventSource.OPEN && !pending && !running);
        await call("post_item", { name: "Piper", routine: "Outdoors", ask: "Ready to share?", artifact, decision_kind: "approval", action });
        const heading = tab.getByRole("heading", { name: action, exact: true });
        const card = tab.locator(".column-input article", { has: heading });
        const done = tab.locator(".column-done article", { has: heading });
        const before = await done.count();
        const panel = card.locator(".proposal");
        await panel.getByText("Saturday ride", { exact: true }).waitFor();
        const select = (name: string) => card.getByRole("button", { name, exact: true });
        for (const name of ["Approve", "Edit", "Reject"]) await checkControl(select(name));
        check(await panel.locator("strong").innerText() === "Saturday ride" && await panel.evaluate(el =>
          el.scrollHeight > el.clientHeight && el.scrollWidth <= el.clientWidth), "Expected a scrollable Markdown proposal");
        if (decision === "approve") {
          await screenshot(tab, "approval");
          await panel.focus();
          const top = await panel.evaluate(el => { el.scrollTop = el.scrollHeight; return el.scrollTop; });
          const line = "Checked the route at " + width;
          await call("update", { workstream_id: legacy, line });
          await tab.locator(".live-line", { hasText: line }).waitFor();
          check(top > 0 && await panel.evaluate((el, y) => el.scrollTop === y && document.activeElement === el, top),
            "Live update lost proposal scroll or focus");
          check(await select(button).evaluate(el => {
            const box = el.getBoundingClientRect();
            return box.left >= 0 && box.right <= innerWidth && box.top >= 0 && box.bottom <= innerHeight;
          }), "Scrolling the proposal hid the approval controls");
        } else {
          const edit = decision === "approve_edited";
          await select(edit ? "Edit" : "Reject").click();
          const draft = card.locator(edit ? "textarea[name=edited_text]" : "textarea[name=reason]");
          await checkControl(draft);
          check(await draft.inputValue() === (edit ? artifact : ""), "Incorrect starting draft");
          await draft.fill(edit ? edited : reason);
          await draft.blur();
          await call("update", { workstream_id: legacy, line: edit ? "Checked the tire kit." : "Packed the water bottles." });
          await tab.waitForFunction(() => pending && !running);
          check(await draft.isVisible() && await draft.inputValue() === (edit ? edited : reason), "Live update lost the decision draft");
          if (edit) {
            await screenshot(tab, "edit");
            await select("Request context").click();
            await card.locator(".context-requested").waitFor();
            check(await draft.isVisible() && await draft.inputValue() === edited, "Request context lost the approval edit");
          }
        }
        await checkControl(select(button));
        const [post] = await Promise.all([
          tab.waitForRequest(req => req.method() === "POST" && req.url().endsWith("/decision")),
          select(button).click(),
        ]);
        const body = post.postDataJSON();
        check(body.decision === decision && (decision !== "approve_edited" || body.edited_text === edited) &&
          (decision !== "reject" || body.reason === reason), "Wrong approval submission");
        await card.waitFor({ state: "detached" });
        await done.nth(before).waitFor();
        check(!boardErrors && !cspViolations, "Approval console, page or CSP errors");
      });
    }
    const dictate = async (input: Locator, transcript: string, mode: "hold" | "click" | "keyboard") => {
      const mic = input.locator("..").locator("button.mic");
      const before = submissions;
      await tab.evaluate(text => Reflect.set(window, "transcript", text), transcript);
      // A receipt and its live notification can each refresh the form. Focus pins the input while measuring the touch point.
      await input.focus();
      await mic.scrollIntoViewIfNeeded();
      await checkControl(input);
      await checkControl(mic);
      const box = (await mic.boundingBox())!;
      check(box.x > (await input.boundingBox())!.x && box.x + box.width <= width, "Mic should sit on the right");
      if (mode === "hold") {
        const x = box.x + box.width / 2, y = box.y + box.height / 2;
        const touch = phone && await tab.context().newCDPSession(tab);
        if (touch) await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
        else {
          await tab.mouse.move(x, y);
          await tab.mouse.down();
        }
        await tab.waitForFunction(() => Reflect.get(window, "recording"));
        await tab.waitForTimeout(400);
        if (touch) {
          await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
          await touch.detach();
        } else await tab.mouse.up();
      } else {
        const toggle = () => mode === "keyboard" ? mic.press("Enter") : mic.click();
        await toggle();
        check(await tab.evaluate(() => Reflect.get(window, "recording")), "Mic toggle did not start");
        await toggle();
      }
      check(await input.inputValue() === transcript && !await tab.evaluate(() => Reflect.get(window, "recording")) &&
        submissions === before, "Dictation failed to stop, lost the transcript or submitted automatically");
    };
    const create = tab.getByRole("button", { name: "New task", exact: true });
    const task = tab.locator("dialog.task-dialog");
    if (phone) await step("Stopping dictation without end or error keeps the draft and unblocks Send", async () => {
      await tab.clock.install();
      await tab.goto(base);
      await tab.waitForFunction(() => stream.readyState === EventSource.OPEN && !pending && !running);
      await tab.evaluate(() => { Object.assign(window, { stall: true, transcript: "the forecast." }); });
      const form = tab.locator('form[action="/api/cards/' + ride + '/messages"]');
      const note = form.locator("input[name=body]");
      const mic = form.locator(".mic");
      const send = form.getByRole("button", { name: "Send" });
      const before = submissions;
      await note.fill("Check");
      await mic.press("Enter");
      await mic.press("Enter");
      await tab.clock.fastForward(1000);
      await send.click();
      await tab.clock.fastForward(2100);
      check(!await tab.evaluate(() => Reflect.get(window, "recording")) && await mic.getAttribute("aria-pressed") === "false",
        "Stalled recognizer still active after stopping");
      check(await note.inputValue() === "Check the forecast." && submissions === before, "Lost or submitted the draft");
      await send.click();
      await tab.locator(".owner-note", { hasText: "Check the forecast." }).waitFor();
      check(submissions === before + 1, "Expected one explicit Send");
    });
    await step("Dictate and send a follow-up, answer and task at " + width, async () => {
      const question = await idCall("ask", { workstream_id: ride, question: "Which route?", options: ["River", "Hills"], context: "Choose a trail." });
      await tab.goto(base);
      await tab.waitForFunction(() => stream.readyState === EventSource.OPEN && !pending && !running);
      const route = tab.locator(".column-input article", { hasText: subject });
      const note = route.getByRole("textbox", { name: "Send a note to Scout" });
      const body = phone ? "Check the weather at noon." : "Check the weather at nine.";
      await dictate(note, "Check the weather.", "hold");
      await note.fill(body);
      await route.getByRole("button", { name: "Send", exact: true }).click();
      await route.locator(".owner-note", { hasText: body }).getByText("Sent", { exact: true }).waitFor();
      const reply = "Take the river loop.";
      await dictate(route.getByRole("textbox", { name: "Your answer" }), reply, "hold");
      await screenshot(tab, "mic");
      await route.getByRole("button", { name: "Answer", exact: true }).click();
      await route.waitFor({ state: "detached" });
      await create.click();
      await task.locator('label:has(input[data-name="Scout"])').click();
      const title = "Find a bike repair shop", goal = "Pick a stop near the trail.";
      await dictate(task.locator("[name=title]"), title, "click");
      await dictate(task.locator("[name=goal]"), goal, "keyboard");
      await screenshot(tab, "mic-task");
      await task.getByRole("button", { name: "Create task" }).click();
      await task.waitFor({ state: "hidden" });
      const { unread_answers, owner_messages, new_tasks } = await call("check_answers", { name: "Scout" });
      check(unread_answers.some(a => a.id === question && a.answer === reply) &&
        owner_messages.some(m => m.workstream_id === ride && m.body === body) &&
        new_tasks.length === 1 && new_tasks[0].subject === title && new_tasks[0].goal === goal, "Missing dictated input at the bot");
      const dictated = await pool.query(
        "SELECT kind FROM owner_messages WHERE source='voice' AND ((card_id=$1 AND body=$2) OR card_id=$3)",
        [ride, body, new_tasks[0].workstream_id],
      );
      check(dictated.rows.map(r => r.kind).sort().join() === "follow_up,task", "Missing voice source");
      await call("set_status", { workstream_id: new_tasks[0].workstream_id, status: "done" });
      check(!boardErrors && !cspViolations, "Voice console, page or CSP errors");
    });
    await step("Hide microphones and keep typing available without speech recognition at " + width, async () => {
      await call("ask", { workstream_id: ride, question: "When should we start?", options: ["9 am", "10 am"], context: "Pick a time." });
      await tab.evaluate(() => sessionStorage.setItem("unsupported", "1"));
      await tab.reload();
      const note = tab.getByRole("textbox", { name: "Send a note to Scout" });
      await tab.getByRole("textbox", { name: "Your answer" }).fill("11 am");
      await note.fill("Typed note");
      check(await note.inputValue() === "Typed note" && !await tab.locator("button.mic:visible").count(), "Unexpected mic or lost typing");
      await create.click();
      await task.getByLabel("Title").fill("Typed title");
      check(!await task.locator("button.mic:visible").count() && !boardErrors && !cspViolations, "Unsupported browser mic or errors");
    });
    if (phone) await step("Follow a revision and keep Stream drafts through a failed refresh and retry", async () => {
      const prior = await tab.locator(".column-done article:has(.proposal)").first().getAttribute("id");
      check(prior, "Missing prior approval");
      const action = "Share the revised plan";
      await call("post_item", { name: "Piper", routine: "Outdoors", ask: "Ready?", artifact, decision_kind: "approval",
        action, revision_of: prior.slice("item-".length) });
      await tab.evaluate(() => sessionStorage.removeItem("unsupported"));
      await tab.context().addCookies([{ name: "sima_stream", value: "1", url: base }]);
      await tab.goto(base);
      await tab.waitForFunction(() => stream.readyState === EventSource.OPEN && !pending && !running);
      const open = tab.locator(".stream-item", { hasText: action });
      await open.press("Enter");
      const dialog = tab.locator(".stream-dialog[open]");
      const link = dialog.getByRole("link", { name: "Revision of Publish the weekend plan" });
      const [previous] = await Promise.all([tab.waitForEvent("popup"), link.click()]);
      await previous.locator(".column-done #" + prior + ":target").waitFor();
      await previous.close();
      const closeAndRetry = async (line: string) => {
        await tab.keyboard.press("Escape");
        testingFailedRefresh = true;
        await tab.route(base + "/", route => route.fulfill({ status: 503 }), { times: 1 });
        const failed = tab.waitForResponse(r => r.url() === base + "/" && r.status() === 503);
        await call("update", { workstream_id: legacy, line });
        await failed;
        await tab.locator(".stream-dialog .live-line", { hasText: line }).waitFor({ state: "attached", timeout: 4000 });
        testingFailedRefresh = false;
      };
      await dialog.getByRole("button", { name: "Edit", exact: true }).click();
      await dialog.locator("textarea[name=edited_text]").fill(edited);
      await closeAndRetry("Checked the brakes.");
      await open.press("Enter");
      check(await dialog.locator("textarea[name=edited_text]").inputValue() === edited, "Failed refresh lost the edit");
      await dialog.getByRole("button", { name: "Cancel" }).click();
      await dialog.getByRole("button", { name: "Reject", exact: true }).click();
      await dialog.locator("textarea[name=reason]").fill(reason);
      await closeAndRetry("Checked the tires.");
      await open.press("Enter");
      check(await dialog.locator("textarea[name=reason]").inputValue() === reason, "Failed refresh lost the rejection reason");
      await dialog.getByRole("button", { name: "Cancel" }).click();
      await tab.keyboard.press("Escape");
      const rideCard = tab.locator('[data-card-id="' + ride + '"] .stream-item');
      await rideCard.press("Enter");
      const note = dialog.locator("input[name=body]");
      await dictate(note, "Pack the lights.", "click");
      await closeAndRetry("Checked the lights.");
      await rideCard.press("Enter");
      check(await note.inputValue() === "Pack the lights." && await note.getAttribute("data-voice") !== null,
        "Failed refresh lost the dictated note");
      await tab.keyboard.press("Escape");
      await open.press("Enter");
      await dialog.getByRole("button", { name: "Approve", exact: true }).click();
      await open.waitFor({ state: "detached" });
      check(!boardErrors && !cspViolations, "Revision console, page or CSP errors");
    });
    await tab.close();
  }
  for (const workstream_id of [ride, legacy]) await call("set_status", { workstream_id, status: "done" });
  await page.setViewportSize({ width: 1280, height: 720 });
  await step("Bot sets board theme and local mode overrides only the mode", async () => {
    await page.goto(base);
    await page.waitForFunction(() => stream.readyState === EventSource.OPEN && !pending && !running);
    const before = await page.locator("body").evaluate(el => parseFloat(getComputedStyle(el).fontSize));
    await page.evaluate(() => localStorage.removeItem("sima-theme"));
    const cog = page.getByRole("button", { name: "Settings", exact: true });
    const dialog = page.locator("#settings-panel");
    const themeLink = page.locator('link[href^="/board-theme.css"]');
    const originalVersion = await themeLink.getAttribute("href");
    await cog.click();
    await call("set_board_theme", { name: "SIMA local e2e bot", mode: "glass" });
    await page.waitForFunction(() => pending && !running);
    check(await dialog.isVisible() && await themeLink.getAttribute("href") === originalVersion, "Theme refreshed while settings were open");
    await dialog.getByRole("button", { name: "Close settings" }).click();
    await page.waitForFunction(() => document.documentElement.dataset.boardMode === "glass");
    await page.waitForFunction(() => stream.readyState === EventSource.OPEN && !pending && !running);
    const modeVersion = await themeLink.getAttribute("href");
    check(modeVersion !== originalVersion, "Mode change did not reload the board");
    await call("set_board_theme", { name: "SIMA local e2e bot", accent: "#d9480f", font_size: "large" });
    await page.waitForFunction(() => getComputedStyle(document.documentElement).getPropertyValue("--accent").trim() === "#d9480f");
    check(await themeLink.getAttribute("href") !== modeVersion, "CSS-only theme change did not reload the board");
    const assertAccent = async () => {
      check(await page.locator("html").evaluate(el => getComputedStyle(el).getPropertyValue("--accent").trim()) === "#d9480f", "Wrong board accent");
      await page.waitForFunction(() => {
        const selected = document.querySelector('.theme-option[aria-pressed="true"]')!;
        return getComputedStyle(selected).backgroundColor === "rgb(217, 72, 15)";
      });
    };
    check(await page.locator("html").getAttribute("data-theme") === "glass", "Workspace glass mode not applied");
    check(await page.locator("body").evaluate(el => parseFloat(getComputedStyle(el).fontSize)) > before, "Board font size did not increase");
    await cog.click();
    await assertAccent();
    await dialog.getByRole("button", { name: "Light", exact: true }).click();
    await page.mouse.move(0, 0);
    check(await page.locator("html").getAttribute("data-theme") === "light", "Local light mode not applied");
    await assertAccent();
    await dialog.getByRole("button", { name: "Dark", exact: true }).click();
    await page.mouse.move(0, 0);
    check(await page.locator("html").getAttribute("data-theme") === "dark", "Local dark mode not applied");
    await assertAccent();
    await dialog.getByRole("button", { name: "Glass", exact: true }).click();
    await dialog.getByRole("button", { name: "Close settings" }).click();
    await dialog.waitFor({ state: "hidden" });
  });
  const workstream = await step("start_workstream", () => idCall("start_workstream", { subject: "Chrome smoke test" }));
  const questionId = await step("ask", () => idCall("ask", {
    workstream_id: workstream, question: "Proceed?", options: ["Yes", "No"], context: "Browser decision",
  }));
  await step("Live board updates without navigation", async () => {
    await Promise.all([
      page.waitForResponse(response => response.url() === base + "/api/board/events" && response.ok()),
      page.goto(base),
    ]);
    await page.evaluate(() => {
      document.documentElement.dataset.liveMarker = "preserved";
      document.addEventListener("securitypolicyviolation", () => {
        document.documentElement.dataset.cspViolation = "true";
      });
    });
    const subject = "Live board " + randomUUID();
    await idCall("start_workstream", { subject });
    await page.getByRole("heading", { name: subject, exact: true }).waitFor({ timeout: 3000 });
    check(await page.evaluate(() => document.documentElement.dataset.liveMarker === "preserved" &&
      performance.getEntriesByType("navigation").length === 1 &&
      !document.documentElement.dataset.cspViolation), "Navigation or CSP violation during live update");
    check(boardErrors === 0, "Live board console errors");
  });
  await step("Stream view replaces the board, pauses, opens card details and resumes", async () => {
    const cog = page.getByRole("button", { name: "Settings", exact: true });
    const toggle = page.locator("#settings-panel").getByRole("switch", { name: "Stream view", exact: true });
    const showDone = page.locator("#settings-panel").getByRole("switch", { name: "Show Done in Stream" });
    const fixtureIds = [];
    for (let index = 0; index < 6; index++) {
      const doneCard = await idCall("start_workstream", { subject: "Completed stream fixture " + index });
      await idCall("set_status", { workstream_id: doneCard, status: "done" });
      fixtureIds.push(doneCard);
      fixtureIds.push(await idCall("start_workstream", { subject: "Active stream fixture " + index }));
    }
    await cog.click();
    check(await showDone.isDisabled(), "Show Done must be disabled on Board");
    check(await toggle.evaluate(el => parseFloat(getComputedStyle(el).paddingInlineStart) >= 10), "Stream switch has no hover inset");
    const doneStyle = () => showDone.evaluate(el => ({
      padding: parseFloat(getComputedStyle(el).paddingInlineStart),
      border: parseFloat(getComputedStyle(el).borderInlineStartWidth),
      track: getComputedStyle(el, "::after").backgroundColor,
    }));
    const disabledStyle = await doneStyle();
    check(disabledStyle.padding >= 20 && disabledStyle.border === 0, "Nested switch lost its neutral indentation");
    const disabledBox = await showDone.boundingBox();
    check(disabledBox, "Disabled Show Done should still be visible");
    if (disabledBox) await page.mouse.click(disabledBox.x + disabledBox.width / 2, disabledBox.y + disabledBox.height / 2);
    check(await showDone.getAttribute("aria-checked") === "false", "Click changed disabled Show Done");
    await toggle.focus();
    await page.keyboard.press("Tab");
    check(!(await showDone.evaluate(el => el === document.activeElement)), "Disabled Show Done received keyboard focus");
    await toggle.click();
    const view = page.locator("main.stream-view");
    await view.waitFor();
    check(await page.locator(".board-columns, .board-column").count() === 0, "Board still present in stream view");

    const completed = view.getByRole("button", { name: /Completed stream fixture/ });
    const doneWrappers = view.locator('.stream-layer [data-status="done"]');
    check(await completed.count() === 0, "Done card visible in default Stream");
    await cog.click();
    check(await showDone.isEnabled() && (await doneStyle()).track !== disabledStyle.track, "Enabled and disabled tracks must differ");
    await showDone.click();
    await completed.first().waitFor({ state: "attached" });
    check(await doneWrappers.evaluateAll(rows => rows.some(row => {
      const r = row.firstElementChild!.getBoundingClientRect();
      return getComputedStyle(row).opacity !== "0" && r.right > 0 && r.bottom > 0 && r.left < innerWidth && r.top < innerHeight;
    })), "Done was attached but offscreen when enabled with active work");
    const newest = fixtureIds.at(-1);
    const finishing = view.locator('[data-card-id="' + newest + '"]');
    await finishing.locator(".stream-item").press("Enter");
    await call("set_status", { workstream_id: newest, status: "done" });
    await finishing.locator('dialog[open] > form', { hasText: "Done" }).waitFor({ timeout: 5000 });
    await page.keyboard.press("Escape");
    await finishing.locator(".stream-status", { hasText: "Done" }).waitFor({ state: "attached", timeout: 5000 });
    check(!await view.locator('.stream-layer [data-status="done"] ~ [data-status="progress"]').count(),
      "A card completed in its dialog stayed ahead of active work");
    await cog.click();
    await toggle.click();
    await page.locator("main.board-columns").waitFor();
    await cog.click();
    check(await showDone.isDisabled() && await showDone.getAttribute("aria-checked") === "true", "Board should preserve but disable the Done preference");
    await toggle.click();
    await completed.first().waitFor({ state: "attached" });
    await cog.click();
    await showDone.click();
    await completed.first().waitFor({ state: "detached" });

    // Track the live update card, away from the pointer and the foreground question.
    const thought = view.locator(".stream-layer .stream-float").first();
    const position = () => thought.evaluate(el => el.getBoundingClientRect().x);
    const waitForMotion = (x: number) => page.waitForFunction(before =>
      Math.abs(document.querySelector(".stream-layer .stream-float")!.getBoundingClientRect().x - before) > 5, x);
    await waitForMotion(await position());
    const pause = view.getByRole("button", { name: "Pause stream" });
    await pause.click();
    const play = view.getByRole("button", { name: "Play stream" });
    await play.waitFor();
    const pausedAt = await position();
    await page.waitForTimeout(400);
    check(await position() === pausedAt, "Thought kept moving while paused");

    await view.getByRole("button", { name: /Chrome smoke test/ }).click();
    const details = page.getByRole("dialog", { name: "Chrome smoke test" });
    await details.waitFor();
    check(await details.evaluate(el => {
      const width = el.getBoundingClientRect().width;
      return width >= innerWidth * .72 && width <= innerWidth * .79;
    }), "Desktop Stream details do not use approximately 75% of the viewport");
    check(await details.getByRole("heading", { name: "Chrome smoke test" }).isVisible(), "Missing stream card details");
    await details.getByRole("button", { name: "Close card" }).click();
    await details.waitFor({ state: "hidden" });
    await play.click();
    await pause.waitFor();
    await waitForMotion(pausedAt);

    await cog.click();
    await toggle.click();
    await page.locator("main.board-columns").waitFor();
    check(await page.locator(".board-column").count() === 4 && await view.count() === 0, "Board did not replace the stream");
    const stale = await idCall("start_workstream", { subject: "Stale card fixture" });
    fixtureIds.push(stale);
    await pool.query("UPDATE cards SET updated_at=now()-interval '1 hour' WHERE id=$1", [stale]);
    const review = await idCall("start_workstream", { subject: "Review card fixture" });
    fixtureIds.push(review);
    await idCall("set_status", { workstream_id: review, status: "review" });
    for (const width of [1280, 390]) {
      const dark = await chrome!.newPage({ storageState: await page.context().storageState(), viewport: { width, height: 844 } });
      try {
        await dark.context().addCookies([{ name: "sima_stream", value: "1", url: base }]);
        await dark.addInitScript(() => localStorage.setItem("sima-theme", "dark"));
        await dark.goto(base);
        const settings = dark.getByRole("button", { name: "Settings", exact: true });
        const history = dark.getByRole("switch", { name: "Show Done in Stream" });
        const hasActive = () => dark.locator('.stream-layer :is([data-status="progress"],[data-status="review"])').evaluateAll(nodes =>
          nodes.some(node => {
            const r = node.firstElementChild!.getBoundingClientRect();
            return getComputedStyle(node).opacity !== "0" && r.right > 0 && r.left < innerWidth && r.bottom > 0 && r.top < innerHeight;
          }));
        const checkBase = async () => {
          check(await hasActive(), "Dark Stream shows no active card at " + width + "px");
          check(await dark.locator('.stream-layer [data-status="progress"]').count() >= 6 && await dark.locator('.stream-layer [data-status="review"]').count() === 1, "Progress/Review dropped when history changed");
          check(await dark.locator('.stream-attention [data-status="input"]').count() === 1 && await dark.locator('.stream-stale [data-status="progress"]').count() === 1, "Input/Stale dropped when history changed");
        };
        await dark.locator(".stream-space.placed").waitFor();
        await checkBase();
        await settings.click();
        const track = () => history.evaluate(el => getComputedStyle(el, "::after").backgroundColor);
        check(await track() === "rgb(255, 255, 255)", "Dark OFF track is not white");
        await history.click();
        await dark.locator('.stream-layer [data-status="done"]').first().waitFor({ state: "attached" });
        await checkBase();
        await settings.click();
        check(await track() === "rgb(37, 99, 235)", "Dark ON track is not blue");
        await history.click();
        await dark.locator('.stream-layer [data-status="done"]').first().waitFor({ state: "detached" });
        await checkBase();
      } finally {
        await dark.close();
      }
    }
    await pool.query("DELETE FROM cards WHERE id=ANY($1::uuid[])", [fixtureIds]);
  });
  await step("Stream groups input above the current and stale below it on desktop and mobile", async () => {
    const attention = await idCall("start_workstream", { subject: "Review customer handoff" });
    await idCall("ask", { workstream_id: attention, question: "Ready to hand off?", options: ["Yes", "No"], context: "Synthetic handoff for the Stream test." });
    const staleA = await idCall("start_workstream", { subject: "Refresh setup notes" });
    const staleB = await idCall("start_workstream", { subject: "Check alert coverage" });
    await pool.query("UPDATE cards SET updated_at=now()-interval '1 hour' WHERE id=ANY($1::uuid[])", [[staleA, staleB]]);
    for (const width of [1280, 390]) {
      const preview = await chrome!.newPage({ storageState: await page.context().storageState(), viewport: { width, height: 844 }, reducedMotion: "reduce" });
      try {
        await preview.context().addCookies([{ name: "sima_stream", value: "1", url: base }]);
        await preview.goto(base);
        await preview.locator(".stream-space.placed").waitFor();
        const measured = await preview.evaluate(() => {
          const boxes = (region: string) => Array.from(document.querySelectorAll(region + " .stream-item"), node => node.getBoundingClientRect());
          const top = boxes(".stream-attention"), middle = boxes(".stream-layer"), bottom = boxes(".stream-stale");
          const font = (selector: string) => parseFloat(getComputedStyle(document.querySelector(selector)!).fontSize);
          const staleSize = font(".stream-stale .stream-item");
          const inputSize = font(".stream-attention .stream-item");
          if (staleSize !== font(".stream-layer .stream-item") || staleSize >= inputSize) return false;
          const icon = (region: string) => getComputedStyle(document.querySelector(region + " .stream-avatar .avatar")!).height;
          if (icon(".stream-stale") !== icon(".stream-layer") || icon(".stream-stale") === icon(".stream-attention")) return false;
          return top.length === 2 && middle.length > 0 && bottom.length === 2 &&
            Math.max(...top.map(r => r.bottom)) < Math.min(...bottom.map(r => r.top)) &&
            Math.max(...top.map(r => r.bottom)) < Math.max(...middle.map(r => r.top)) &&
            Math.min(...bottom.map(r => r.top)) > Math.min(...middle.map(r => r.bottom)) &&
            [...top, ...bottom].every(r => r.left >= 0 && r.right <= innerWidth);
        });
        check(measured, "Stream zones overlap or exceed the viewport at " + width + "px");
        if (width < 600) {
          await preview.getByRole("button", { name: /Review customer handoff/ }).click();
          const detail = preview.getByRole("dialog", { name: "Review customer handoff" });
          check(await detail.evaluate(el => innerWidth - el.getBoundingClientRect().width >= 16 &&
            innerWidth - el.getBoundingClientRect().width <= 36), "Mobile Stream details have incorrect margins");
          await preview.keyboard.press("Escape");
          await detail.waitFor({ state: "hidden" });
        }
        for (const name of ["Light", "Glass", "Dark"]) {
          await preview.getByRole("button", { name: "Settings" }).click();
          await preview.getByRole("button", { name, exact: true }).click();
          await preview.getByRole("button", { name: "Close settings" }).click();
          const background = await preview.locator("body").evaluate(el => getComputedStyle(el).backgroundImage);
          check(name === "Light" ? background === "none" : background.includes("radial-gradient"), "Wrong Stream surface for " + name);
          if (process.env.SIMA_THEME_SCREENSHOTS)
            await preview.screenshot({ path: process.env.SIMA_THEME_SCREENSHOTS + "/" + name.toLowerCase() + "-" + width + ".png" });
        }

      } finally {
        await preview.close();
      }
    }
    for (const id of [attention, staleA, staleB]) await idCall("set_status", { workstream_id: id, status: "done" });
  });
  await step("Live board updates after Settings closes with Escape", async () => {
    const cog = page.getByRole("button", { name: "Settings", exact: true });
    const dialog = page.locator("#settings-panel");
    await cog.press("Enter");
    await dialog.waitFor();
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    await page.waitForFunction(() => document.querySelector(".settings-button")?.getAttribute("aria-expanded") === "false");
    check(await cog.evaluate(el => document.activeElement === el && el.matches(":focus-visible")), "Escape did not restore keyboard focus to Settings");
    const subject = "Settings live update " + randomUUID();
    await idCall("start_workstream", { subject });
    await page.getByRole("heading", { name: subject, exact: true }).waitFor();
  });
  await step("Slow board resync recovers missed notifications without navigation", async () => {
    const resyncPage = await chrome!.newPage({ storageState: await page.context().storageState() });
    try {
      await resyncPage.clock.install();
      let navigations = 0;
      resyncPage.on("framenavigated", frame => {
        if (frame === resyncPage.mainFrame()) navigations++;
      });
      await Promise.all([
        resyncPage.waitForResponse(response => response.url() === base + "/api/board/events" && response.ok()),
        resyncPage.goto(base),
      ]);
      await resyncPage.waitForFunction(() => stream.readyState === EventSource.OPEN && !pending && !running);
      await resyncPage.evaluate(() => { document.documentElement.dataset.liveMarker = "preserved"; });
      let boardRequests = 0;
      resyncPage.on("request", request => {
        if (request.url() === base + "/" && request.method() === "GET") boardRequests++;
      });
      const subject = "Slow resync " + randomUUID();
      const inserted = await pool.query(
        "INSERT INTO cards(workspace_id,kind,subject,status,bot_id,creator_kind,creator_name) SELECT workspace_id,'thread',$2,'progress',bot_id,'bot',creator_name FROM cards WHERE id=$1",
        [workstream, subject],
      );
      check(inserted.rowCount === 1, "Missing SQL-inserted card");
      await resyncPage.clock.fastForward(61000);
      check(boardRequests === 0 && await resyncPage.evaluate(() => stream.readyState === EventSource.OPEN), "60-second fallback refreshed an open stream");
      check(await resyncPage.evaluate(() => document.documentElement.dataset.liveMarker === "preserved") &&
        navigations === 1, "Navigation during 60-second fallback");
      await resyncPage.clock.fastForward(240000);
      await resyncPage.getByRole("heading", { name: subject, exact: true }).waitFor();
      check(await resyncPage.evaluate(() => document.documentElement.dataset.liveMarker === "preserved") &&
        navigations === 1, "Slow resync did not fetch the board in place");
    } finally {
      await resyncPage.close();
    }
  });
  await step("Chrome answers question", async () => {
    await page.goto(base);
    check(await page.locator('form[action="/api/cards/' + workstream + '/status-request"]').count() === 0, "Input card can request an update");
    check(await page.locator(".question").isVisible(), "Missing highlighted question");
    check(await page.locator(".card-footer .avatar").count() > 0, "Missing card avatar");
    for (const width of [390, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      check(await page.evaluate(() => document.documentElement.scrollWidth === innerWidth), "Populated board overflow");
      const row = await page.getByRole("textbox", { name: "Your answer" }).evaluate(input => {
        const button = input.closest("form")!.querySelector("button:not([type=button])")!;
        return Math.abs(input.getBoundingClientRect().top - button.getBoundingClientRect().top) < 2;
      });
      check(row, "Answer controls must share a row");
      check(await page.getByRole("button", { name: "Answer", exact: true }).evaluate(el => getComputedStyle(el).backgroundColor) === "rgb(217, 72, 15)", "Answer button did not use the custom accent");
    }
    check(boardErrors === 0, "Landing, board or consent console errors");
    check(cspViolations === 0, "Landing, board or consent CSP violations");
    await page.locator('form[action="/api/questions/' + questionId + '/answer"]').getByRole("button", { name: "Yes" }).click();
    await page.waitForURL(base + "/");
    const data = await call("check_answers");
    check(data.unread_answers.some(a => a.id === questionId && a.answer === "Yes"), "Missing answer");
  });
  await step("Stage progress and status requests survive a live refresh", async () => {
    await call("update", { workstream_id: workstream, line: "Running tests", stages: ["Audit", "Edit", "Tests", "Review", "PR"], stage: "Tests" });
    const card = page.locator("article").filter({ hasText: "Chrome smoke test" });
    await card.locator('[aria-current="step"]', { hasText: "Tests" }).waitFor();
    const button = card.getByRole("button", { name: "Request update", exact: true });
    await button.click();
    await card.getByText("No push webhook for this bot", { exact: true }).waitFor();
    await button.waitFor();
  });
  await step("A pending request in a second tab takes the full cooldown after delivery", async () => {
    const tabs = await chrome!.newContext({ storageState: await page.context().storageState(), reducedMotion: "reduce" });
    const local = fetch;
    const env = process.env;
    const url = "https://api2.cursor.sh/automations/webhook/test";
    const { workspace_id } = (await pool.query("SELECT workspace_id FROM cards WHERE id=$1", [workstream])).rows[0];
    let finish!: (response: Response) => void;
    const delivery = new Promise<Response>(resolve => { finish = resolve; });
    try {
      process.env = { ...env, SIMA_PUSH_KEY: randomBytes(32).toString("base64"), SIMA_PUSH_DISABLED: "0" };
      globalThis.fetch = (input, init) => String(input) === url ? delivery : local(input, init);
      const relay = await setWebhook(pool, workspace_id, base, url, ["SIMA local e2e bot"]);
      check(typeof relay === "object" && "code" in relay && await registerPush(pool, relay.code, randomUUID()), "Relay setup failed");
      await tabs.addCookies([{ name: "sima_stream", value: "1", url: base }]);
      const pages = [await tabs.newPage(), await tabs.newPage()];
      await tabs.clock.install();
      const card = '[data-card-id="' + workstream + '"]';
      for (const tab of pages) {
        await tab.goto(base);
        await tab.waitForFunction(() => stream.readyState === EventSource.OPEN && !pending && !running);
        await tab.locator(card + " .stream-item").press("Enter");
      }
      // Hold the webhook until one tab receives the short pending cooldown.
      await Promise.all(pages.map(tab => tab.locator(card + " .status-request").click()));
      const second = await Promise.race(pages.map(async tab => {
        await tab.getByText("Requested recently", { exact: true }).waitFor({ timeout: 5000 });
        return tab;
      }));
      const refresh = second.waitForResponse(r => r.url() === base + "/", { timeout: 5000 });
      finish(new Response(null, { status: 204 }));
      await refresh;
      await second.waitForFunction(() => !pending && !running);
      await tabs.clock.fastForward(4000);
      check(await second.locator(card + " .status-request").isDisabled(), "The pending timer ended the delivered request's cooldown");
    } finally {
      finish(new Response(null, { status: 400 }));
      await tabs.close();
      await setWebhook(pool, workspace_id, base, null);
      globalThis.fetch = local;
      process.env = env;
      await pool.query("UPDATE cards SET status_requested_at=NULL WHERE id=$1", [workstream]);
    }
  });
  await step("An open Stream card shows the bot's reply and keeps the request cooldown", async () => {
    const preview = await chrome!.newPage({ storageState: await page.context().storageState(), reducedMotion: "reduce" });
    try {
      await preview.context().addCookies([{ name: "sima_stream", value: "1", url: base }]);
      await preview.clock.install();
      const path = base + "/api/cards/" + workstream + "/status-request";
      await preview.route(path, route => route.fulfill({ json: { ok: true, result: "sent" } }), { times: 1 });
      await pool.query("UPDATE cards SET updated_at=now()-interval '45 minutes',live_line_at=now()-interval '45 minutes' WHERE id=$1", [workstream]);
      await preview.goto(base);
      await preview.waitForFunction(() => stream.readyState === EventSource.OPEN && !pending && !running);
      const thought = preview.locator('[data-card-id="' + workstream + '"]');
      const item = thought.locator(".stream-item");
      await item.press("Enter");
      const dialog = preview.getByRole("dialog", { name: "Chrome smoke test" });
      const button = dialog.locator(".status-request");
      await dialog.getByText("45m ago", { exact: true }).waitFor();
      await button.click();
      await dialog.getByText("Requested", { exact: true }).waitFor();
      const close = dialog.getByRole("button", { name: "Close card" });
      await close.focus();
      await call("update", { workstream_id: workstream, line: "Tests passed", stage: "Review" });
      await dialog.locator(".live-line", { hasText: "Tests passed" }).waitFor({ timeout: 5000 });
      check(await dialog.locator('[aria-current="step"]').textContent() === "Review" &&
        await dialog.locator(".age").textContent() === "just now" && !await dialog.locator(".stale-mark").count() &&
        await close.evaluate(el => document.activeElement === el), "Stream refresh lost the stage, age or focus");
      await preview.keyboard.press("Escape");
      await preview.locator('.stream-layer [data-card-id="' + workstream + '"]').waitFor({ state: "attached" });
      await preview.clock.fastForward(240000);
      await item.press("Enter");
      check(await button.isDisabled(), "A live refresh ended the five-minute cooldown early");
      await preview.clock.fastForward(60000);
      await dialog.getByRole("button", { name: "Request update" }).waitFor();
      await preview.route(path, route => route.fulfill({ json: { ok: true, result: "cooldown", retry_after_seconds: 15 } }));
      await button.click();
      await dialog.getByText("Requested recently", { exact: true }).waitFor();
      await preview.clock.fastForward(5000);
      check(await button.isDisabled(), "Ignored the remaining cooldown");
      await preview.clock.fastForward(10000);
      check(await button.isEnabled(), "Cooldown did not expire");

      await pool.query("UPDATE cards SET status_requested_at=now()-interval '4 minutes' WHERE id=$1", [workstream]);
      await preview.reload();
      await preview.waitForFunction(() => stream.readyState === EventSource.OPEN && !pending && !running);
      await item.press("Enter");
      check(await button.isDisabled() && await button.textContent() === "Requested recently", "Reload lost the cooldown");
      await preview.clock.fastForward(30000);
      check(await button.isDisabled(), "Reload shortened the remaining minute");
      await preview.clock.fastForward(30000);
      check(await button.isEnabled(), "Reload restarted the five-minute cooldown");
    } finally {
      await pool.query("UPDATE cards SET status_requested_at=NULL WHERE id=$1", [workstream]);
      await preview.close();
    }
  });
  await step("An open Stream card shows new questions and closes when it leaves the stream", async () => {
    const preview = await chrome!.newPage({ storageState: await page.context().storageState(), reducedMotion: "reduce" });
    try {
      await preview.context().addCookies([{ name: "sima_stream", value: "1", url: base }]);
      const workstream_id = await idCall("start_workstream", { subject: "Stream question", project: "Planning" });
      await preview.goto(base);
      await preview.waitForFunction(() => stream.readyState === EventSource.OPEN && !pending && !running);
      const apps = preview.locator(".board-details summary");
      await apps.click();
      const thought = preview.locator('[data-card-id="' + workstream_id + '"]');
      await thought.locator(".stream-item").press("Enter");
      const dialog = preview.getByRole("dialog", { name: "Stream question" });
      const close = dialog.getByRole("button", { name: "Close card" });
      await dialog.locator(".status-request").waitFor();
      const note = dialog.locator('input[name="body"]');
      await note.fill("Remember the checklist");
      await call("ask", { workstream_id, question: "Proceed?", options: ["Yes"], context: "First draft" });
      await preview.waitForFunction(() => pending && !running);
      check(await note.inputValue() === "Remember the checklist" && await note.evaluate(el => el === document.activeElement),
        "Stream lost the note draft or focus");
      await note.fill("");
      await close.focus();
      await dialog.getByText("Proceed?", { exact: true }).waitFor({ timeout: 5000 });
      check((await dialog.locator('form[method="dialog"]').textContent())?.includes("Needs your input") &&
        !await dialog.locator(".status-request").count() && await close.evaluate(el => el === document.activeElement),
        "Stream kept the old status or controls, or lost focus");
      const answer = dialog.getByRole("textbox", { name: "Your answer" });
      await answer.fill("One more check");
      await call("update", { workstream_id, name: "Scout", project: "Release", line: "Checking the release" });
      await call("add_context", { workstream_id, name: "Scout", text: "Two checks remain" });
      await dialog.locator("details.context").waitFor({ timeout: 5000 });
      check(await dialog.locator(".bot-name").textContent() === "Scout" && await dialog.locator(".card-project").textContent() === "Release" &&
        await dialog.locator("details.context p").textContent() === "Two checks remain" &&
        await answer.inputValue() === "One more check" && await answer.evaluate(el => el === document.activeElement),
        "Stream lost the draft or focus, or did not refresh the bot, project and context");
      await call("ask", { workstream_id, question: "Ready now?", options: ["Send"], context: "Updated draft" });
      await dialog.getByText("Ready now?", { exact: true }).waitFor({ timeout: 5000 });
      const send = dialog.locator('form[action$="/answer"]').getByRole("button", { name: "Send" });
      check(await send.isVisible() && await dialog.getByText("Updated draft").isVisible() &&
        await answer.inputValue() === "One more check" && await answer.evaluate(el => el === document.activeElement),
        "Stream lost the draft or did not refresh the question");
      await send.focus();
      await call("ask", { workstream_id, question: "Ready now?", options: ["Wait", "Send"], context: "Updated draft" });
      await dialog.getByRole("button", { name: "Wait" }).waitFor({ timeout: 5000 });
      check(await send.evaluate(el => el === document.activeElement), "Stream lost focus on an unchanged answer option");
      await dialog.locator(".context summary").click();
      await call("set_status", { workstream_id, status: "progress" });
      await dialog.locator(".status-request").waitFor({ timeout: 5000 });
      check(await dialog.locator(".context p").isVisible(), "A status change closed the Context panel");
      await call("set_status", { workstream_id, status: "done" });
      await dialog.waitFor({ state: "hidden", timeout: 5000 });
      check(await preview.locator(".board-details[open]").count() === 1, "Card refresh closed Connected apps");
      await apps.click();
      await thought.waitFor({ state: "detached", timeout: 5000 });
    } finally {
      await preview.close();
    }
  });
  await step("Chrome requests and displays card context on mobile in all themes", async () => {
    const card = page.locator("article").filter({ has: page.getByRole("heading", { name: "Chrome smoke test", exact: true }) });
    const path = "/api/cards/" + workstream + "/context-request";
    // The live refresh replaces the board DOM after load; a button detached mid-measure gives boundingBox() null.
    await page.waitForFunction(() => stream.readyState === EventSource.OPEN && !pending && !running);
    const box = await card.getByRole("button", { name: "Request context", exact: true }).evaluate(el => {
      const rect = el.getBoundingClientRect();
      return { width: rect.width, height: rect.height };
    });
    check(box.width >= 24 && box.height >= 24, "Desktop context button is too small");
    await page.setViewportSize({ width: 320, height: 844 });
    check(await page.locator("html").evaluate(el => getComputedStyle(el).getPropertyValue("--font-scale").trim()) === "1.15", "Expected large font scale for mobile context");
    for (const theme of ["Light", "Dark", "Glass"]) {
      await page.getByRole("button", { name: "Settings", exact: true }).click();
      const dialog = page.locator("#settings-panel");
      await dialog.getByRole("button", { name: theme, exact: true }).click();
      await dialog.getByRole("button", { name: "Close settings" }).click();
      check(await page.locator("html").getAttribute("data-theme") === theme.toLowerCase(), "Wrong context test theme");
      check(await card.evaluate(el => el.scrollWidth <= el.clientWidth && !!el.querySelector('[aria-current="step"]')), "Stage overflow: " + theme);
      const button = card.getByRole("button", { name: "Request context", exact: true });
      await button.scrollIntoViewIfNeeded();
      check(await button.evaluate(el => {
        const icon = el.getBoundingClientRect();
        const heading = el.closest(".card-heading")!.getBoundingClientRect();
        const title = el.closest(".card-heading")!.querySelector("h3")!.getBoundingClientRect();
        const card = el.closest("article")!.getBoundingClientRect();
        const column = el.closest(".column-cards")!;
        const innerRight = column.getBoundingClientRect().left + column.clientLeft + column.clientWidth;
        return icon.width >= 44 && icon.height >= 44 && icon.left >= title.right &&
          Math.abs(icon.top - heading.top) < 1 && Math.abs(icon.right - heading.right) < 1 &&
          icon.right <= card.right && innerRight - card.right >= 8;
      }), "Mobile context button overlaps title or card edge: " + theme);
      const [response] = await Promise.all([
        page.waitForResponse(r => r.url() === base + path && r.request().method() === "POST"),
        button.click(),
      ]);
      check(response.status() === 303, "Context request form failed");
      await card.locator(".context-requested").waitFor();
      check(await card.locator(".context-requested").textContent() === "Context requested", "Missing context request badge");
      check(await card.getByRole("button", { name: "Context requested", exact: true }).isDisabled(), "Context request button still enabled");
      check(await card.locator(".context-requested").evaluate(el => el.getBoundingClientRect().right <= el.closest("article")!.getBoundingClientRect().right), "Context badge overflows");
      await page.waitForFunction(() => stream.readyState === EventSource.OPEN && !pending && !running);
      const text = "Explanation for " + theme + " theme";
      check(await idCall("add_context", { workstream_id: workstream, name: "SIMA local e2e bot", text }) === workstream, "Wrong context card");
      const details = card.locator("details.context");
      await card.locator(".context-requested").waitFor({ state: "detached" });
      check(await details.isVisible(), "Missing context panel");
      check(!await details.locator("p").isVisible(), "Context panel not collapsed");
      await details.locator("summary").click();
      check(await details.locator("p").isVisible() && await details.locator("p").textContent() === text, "Missing context text");
      check(await card.locator(".context-requested").count() === 0, "Context request not cleared");
      check(await button.isEnabled(), "Context button not available");
      check(await details.evaluate(el => el.scrollWidth <= el.clientWidth), "Context panel overflows");
      await idCall("add_context", { workstream_id: workstream, name: "SIMA local e2e bot", text: text + " updated" });
      await page.waitForFunction(() => pending && !running);
      check(await details.evaluate(el => (el as HTMLDetailsElement).open), "Refresh closed the Context panel");
      await details.locator("summary").click();
      await page.waitForFunction(() => !pending && !running);
      check(await details.locator("p").textContent() === text + " updated", "Context did not refresh after closing the panel");
    }
    await page.setViewportSize({ width: 1280, height: 720 });
    check(cspViolations === 0 && boardErrors === 0, "Context board errors or CSP violations");
  });
  await step("Stale marks in every theme and live updates", async () => {
    const staleId = await idCall("start_workstream", { subject: "Stale fixture" });
    const freshId = await idCall("start_workstream", { subject: "Fresh fixture" });
    await pool.query("UPDATE cards SET updated_at=now()-interval '45 minutes' WHERE id=$1", [staleId]);
    await page.goto(base);
    await page.waitForFunction(() => stream.readyState === EventSource.OPEN && !pending && !running);
    const stale = page.locator("article").filter({ hasText: "Stale fixture" }).locator(".stale-mark");
    const fresh = page.locator("article").filter({ hasText: "Fresh fixture" });
    for (const theme of ["light", "dark", "glass"]) {
      await page.getByRole("button", { name: "Settings", exact: true }).click();
      await page.locator(`[data-theme-value="${theme}"]`).click();
      await page.getByRole("button", { name: "Close settings" }).click();
      for (const [width, height] of [[1440, 900], [390, 844]]) {
        await page.setViewportSize({ width, height });
        await page.locator(".column-progress").scrollIntoViewIfNeeded();
        check(await stale.isVisible() && (await stale.textContent())?.startsWith("Stale · "), "Missing stale mark: " + theme + " at " + width);
        check(await stale.getAttribute("title") === "No update for 45 minutes", "Wrong stale tooltip: " + theme + " at " + width);
        check(await fresh.isVisible() && await fresh.locator(".stale-mark").count() === 0, "Fresh card marked stale: " + theme + " at " + width);
        check(await stale.evaluate(el => {
          const mark = el.getBoundingClientRect(), card = el.closest("article")!.getBoundingClientRect();
          return mark.left >= card.left && mark.right <= card.right && mark.left >= 0 && mark.right <= innerWidth;
        }), "Stale mark overflow: " + theme + " at " + width);
      }
    }
    await call("update", { workstream_id: staleId, line: "Working again" });
    await stale.waitFor({ state: "detached" });
    await page.locator(".live-line", { hasText: "Working again" }).waitFor();

    await pool.query("UPDATE cards SET updated_at=now()-interval '29 minutes 30 seconds' WHERE id=$1", [freshId]);
    const timerPage = await chrome!.newPage({ storageState: await page.context().storageState() });
    try {
      await timerPage.clock.install({ time: new Date(Date.now() + 2 * 60 * 60 * 1000) });
      await timerPage.goto(base);
      await timerPage.waitForFunction(() => stream.readyState === EventSource.OPEN && !pending && !running);
      const mark = timerPage.locator("article").filter({ hasText: "Fresh fixture" }).locator(".stale-mark");
      check(await mark.count() === 0, "Client clock skew marked a fresh card stale");
      let boardRequests = 0;
      timerPage.on("request", request => {
        if (request.url() === base + "/" && request.method() === "GET") boardRequests++;
      });
      await timerPage.clock.fastForward(61000);
      check(await mark.isVisible() && await mark.textContent() === "Stale · 30m", "Client timer did not mark a stale card");
      check(boardRequests === 0, "Stale timer fetched the board");
      await call("update", { workstream_id: freshId, line: "Working again" });
      await mark.waitFor({ state: "detached" });
    } finally {
      await timerPage.close();
    }
    check(boardErrors === 0 && cspViolations === 0, "Stale mark console or CSP errors");
    await page.setViewportSize({ width: 1280, height: 720 });
  });
  await step("Fixed-height board scrolls cards independently", async () => {
    // The answered workstream is already in progress; add 29 local fixture cards.
    await pool.query(
      "INSERT INTO cards(workspace_id,kind,subject,status,bot_id,creator_kind,creator_name) SELECT workspace_id,kind,'Scroll fixture ' || n,'progress',bot_id,creator_kind,creator_name FROM cards CROSS JOIN generate_series(1,29) AS n WHERE id=$1",
      [workstream],
    );
    for (const [width, height] of [[1440, 900], [390, 844], [320, 844]]) {
      await page.setViewportSize({ width, height });
      await page.goto(base);
      await page.waitForFunction(() => stream.readyState === EventSource.OPEN && !pending && !running);
      const cards = page.getByRole("region", { name: "In progress cards" });
      check(await cards.locator("article").count() >= 30, "Expected at least 30 progress cards");
      await cards.scrollIntoViewIfNeeded();
      const heading = page.locator(".column-progress h2");
      const before = await heading.boundingBox();
      check(before && before.y >= 0 && before.y + before.height <= height / 3, "Column header outside top region");
      check(await cards.evaluate(el => el.scrollHeight > el.clientHeight), "Cards do not overflow at " + width);
      await cards.focus();
      await page.keyboard.press("PageDown");
      await page.waitForFunction(() => document.querySelector(".column-progress .column-cards")!.scrollTop > 0);
      const after = await heading.boundingBox();
      check(after && Math.abs(after.y - before.y) < 1, "Column header moved while scrolling");
      check(await page.evaluate(() => document.documentElement.scrollHeight <= innerHeight && document.documentElement.scrollWidth <= innerWidth && scrollY === 0 && scrollX === 0), "Page overflow at " + width);
      const details = page.locator(".board-details");
      check(await details.evaluate(el => !(el as HTMLDetailsElement).open), "Connected apps not collapsed");
      await details.locator("summary").click();
      check(await details.getByRole("button", { name: "Remove" }).first().isVisible(), "Remove form unavailable");
      check(await details.evaluate(el => el.clientHeight <= innerHeight * .4 + 1), "Connected apps exceeds max height");
      check(await page.evaluate(() => document.documentElement.scrollHeight <= innerHeight && document.documentElement.scrollWidth <= innerWidth), "Expanded details overflow at " + width);
      const detailsSubject = "Details live update " + randomUUID();
      if (width === 1440) {
        await idCall("start_workstream", { subject: detailsSubject });
        await page.waitForFunction(() => pending && !running);
        check(await details.evaluate(el => (el as HTMLDetailsElement).open), "Refresh closed Connected apps");
        check(await page.getByRole("heading", { name: detailsSubject, exact: true }).count() === 0, "Refresh did not wait for Connected apps");
      }
      await details.locator("summary").click();
      if (width === 1440) {
        await page.getByRole("heading", { name: detailsSubject, exact: true }).waitFor();
      }
      await cards.focus();
      await cards.evaluate(el => { el.scrollTop = 200; });
      const scrollTop = await cards.evaluate(async el => {
        let previous: number;
        await new Promise<number>(requestAnimationFrame);
        do {
          previous = el.scrollTop;
          await new Promise<number>(requestAnimationFrame);
        } while (el.scrollTop !== previous);
        return el.scrollTop;
      });
      const scrollLeft = await page.locator(".board-columns").evaluate(el => el.scrollLeft);
      check(scrollTop > 0, "Expected scroll position before refresh");
      if (width < 900) check(scrollLeft > 0, "Expected horizontal scroll position before refresh");
      const subject = "Scroll live update " + randomUUID();
      await page.evaluate(marker => { Reflect.set(window, "simaScrollMarker", marker); }, subject);
      await idCall("start_workstream", { subject });
      await page.getByRole("heading", { name: subject, exact: true }).waitFor();
      check(await cards.evaluate((el, expected) => Math.abs(el.scrollTop - expected) <= 1, scrollTop), "Refresh lost column scroll position");
      check(await page.locator(".board-columns").evaluate((el, expected) => Math.abs(el.scrollLeft - expected) <= 1, scrollLeft), "Refresh lost horizontal scroll position");
      check(await page.evaluate(marker => Reflect.get(window, "simaScrollMarker") === marker, subject), "Navigation during scroll refresh");
      check(await page.locator("html").getAttribute("data-theme") === "glass", "Live update changed the theme");
    }
    await page.setViewportSize({ width: 1280, height: 720 });
  });
  await step("Live board preserves column keyboard focus", async () => {
    await page.goto(base);
    await page.waitForFunction(() => stream.readyState === EventSource.OPEN && !pending && !running);
    const cards = page.getByRole("region", { name: "In progress cards" });
    await cards.focus();
    const subject = "Keyboard live update " + randomUUID();
    await idCall("start_workstream", { subject });
    await cards.getByRole("heading", { name: subject, exact: true }).waitFor();
    check(await cards.evaluate(el => document.activeElement === el), "Refresh lost column keyboard focus");
    const scrollTop = await cards.evaluate(el => el.scrollTop);
    await page.keyboard.press("PageDown");
    await page.waitForFunction(before => document.querySelector(".column-progress .column-cards")!.scrollTop > before, scrollTop);
  });
  await step("Chrome refreshes bot icon and card border without CSP errors", async () => {
    await page.reload();
    const card = page.locator("article").filter({ hasText: "Chrome smoke test" });
    const before = await card.evaluate(el => getComputedStyle(el).borderLeftColor);
    await call("set_avatar", { name: "SIMA local e2e bot", image_base64: testPng().toString("base64") });
    // The live board refresh reloads the external no-store stylesheet.
    await page.waitForFunction(() => {
      const image = document.querySelector<HTMLImageElement>(".card-footer .avatar-img");
      const connected = document.querySelector<HTMLImageElement>(".board-panel .avatar-img");
      return image && image.naturalWidth > 0 && connected && connected.naturalWidth > 0;
    }, undefined, { timeout: 25000 });
    check(await card.evaluate(el => getComputedStyle(el).borderLeftColor) === "rgb(32, 80, 144)", "Missing bot border color");
    check(before !== "rgb(32, 80, 144)", "Expected a changed border color");
    check(await page.locator(".board-panel .avatar-img").evaluate((img: HTMLImageElement) => img.naturalWidth > 0), "Connected bot image not loaded");
    const dialog = page.locator("#settings-panel");
    await page.locator(".board-details summary").click();
    for (const theme of ["Light", "Dark", "Glass"]) {
      await page.getByRole("button", { name: "Settings", exact: true }).click();
      await dialog.getByRole("button", { name: theme, exact: true }).click();
      await dialog.getByRole("button", { name: "Close settings" }).click();
      await dialog.waitFor({ state: "hidden" });
      await card.hover();
      check(await card.evaluate(el => getComputedStyle(el).borderLeftColor === "rgb(32, 80, 144)" &&
        getComputedStyle(el).borderLeftWidth === "3px"), "Missing avatar border in " + theme);
      for (const [image, size] of [[card.locator(".avatar-img"), "24px"], [page.locator(".board-panel .avatar-img"), "32px"]] as const) {
        check(await image.evaluate((el, expected) => {
          const style = getComputedStyle(el);
          return style.width === expected && style.height === expected && style.objectFit === "cover";
        }, size), "Incorrect avatar size in " + theme);
      }
    }
    await page.locator(".board-details summary").click();
    check(boardErrors === 0, "Signed-in board console or CSP errors");
  });
  await step("Chrome updates an existing avatar color without navigation", async () => {
    const card = page.locator("article").filter({ hasText: "Chrome smoke test" });
    check(await card.evaluate(el => getComputedStyle(el).borderLeftColor) === "rgb(32, 80, 144)", "Missing original bot border color");
    await page.evaluate(() => { document.documentElement.dataset.liveMarker = "avatar-preserved"; });
    await call("set_avatar", { name: "SIMA local e2e bot", image_base64: testPng(160, 48, 80).toString("base64") });
    await page.waitForFunction(() => Array.from(document.querySelectorAll("article")).some(card =>
      card.querySelector("h3")?.textContent === "Chrome smoke test" &&
      getComputedStyle(card).borderLeftColor === "rgb(160, 48, 80)"));
    check(await page.evaluate(() => document.documentElement.dataset.liveMarker === "avatar-preserved" &&
      performance.getEntriesByType("navigation").length === 1), "Navigation during avatar color update");
    check(boardErrors === 0, "Signed-in board console or CSP errors");
  });
  await step("Mobile board layout at 390x844", async () => {
    const { rows } = await pool.query("SELECT bot_id FROM cards WHERE id=$1", [workstream]);
    await seedMobileCards(pool, rows[0].bot_id, 12);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(base);
    const columns = page.locator(".board-column");
    const board = page.locator("main.board-columns");
    for (const theme of ["light", "dark", "glass"]) {
      await page.getByRole("button", { name: "Settings", exact: true }).click();
      await page.locator(`[data-theme-value="${theme}"]`).click();
      check(await page.locator("html").getAttribute("data-theme") === theme, "Wrong theme");
      await page.getByRole("button", { name: "Close settings" }).click();
      await columns.first().scrollIntoViewIfNeeded();
      check(await columns.evaluateAll(els => els.every(el => Math.abs(el.getBoundingClientRect().width - innerWidth) <= 24)), "Mobile column width: " + theme);
      check(await board.evaluate(el => getComputedStyle(el).scrollSnapType === "x mandatory"), "Missing mobile snap");
      check(await page.locator(".board article h3, .board .question").evaluateAll(els => els.length > 0 && els.every(el => parseFloat(getComputedStyle(el).fontSize) >= 16)), "Small card text");
      check(await page.locator(".board :is(.card-footer, .live-line, .creator, .age, .question-context, .bot-name)").evaluateAll(els => els.length > 0 && els.every(el => parseFloat(getComputedStyle(el).fontSize) >= 14)), "Small card metadata");
      check(await page.getByRole("textbox", { name: "Your answer" }).first().isVisible(), "Missing input fixture");
      check(await page.locator(".settings-button, .board article button, .board article input:not([type=hidden])").evaluateAll(els => els.every(el => {
        const { width, height } = el.getBoundingClientRect();
        return width >= 44 && height >= 44;
      })), "Small mobile tap target: " + theme);
      const details = page.locator("details.board-details");
      await details.locator("summary").click();
      await page.getByRole("button", { name: "Settings", exact: true }).click();
      for (const selector of [".header-actions button", ".settings-close", ".theme-option", ".copy-button", ".board-details summary", ".board-details .board-panel button"]) {
        const targets = page.locator(selector + ":visible");
        check(await targets.count() > 0, "Missing visible mobile tap target: " + theme + " " + selector);
        check(await targets.evaluateAll(els => els.every(el => {
          const { width, height } = el.getBoundingClientRect();
          return width >= 44 && height >= 44;
        })), "Small mobile tap target: " + theme + " " + selector);
      }
      await page.getByRole("button", { name: "Close settings" }).click();
      await details.locator("summary").click();
      await columns.nth(1).scrollIntoViewIfNeeded();
      check(await board.evaluate(el => el.scrollLeft > 0 && Math.abs(el.children[1].getBoundingClientRect().left - el.getBoundingClientRect().left) < 1), "Second column did not snap into view");
      for (const width of [320, 390]) {
        await page.setViewportSize({ width, height: 844 });
        check(await page.locator(".column-cards").evaluateAll(els => els.every(el => {
          if (el.scrollHeight <= el.clientHeight) return true;
          const innerRight = el.getBoundingClientRect().left + el.clientLeft + el.clientWidth;
          return Array.from(el.querySelectorAll("article")).every(card => innerRight - card.getBoundingClientRect().right >= 8);
        })), "Mobile scrollbar overlaps cards: " + theme + " at " + width);
        check(await page.locator(".column-cards").evaluateAll(els => els.every(el => {
          el.scrollTop = 0;
          const tops = els.map(other => other.scrollTop);
          el.scrollTop = 100;
          return el.scrollTop > 0 && els.every((other, i) => other === el || other.scrollTop === tops[i]);
        })), "Columns do not scroll independently: " + theme + " at " + width);
      }
      check(await page.evaluate(() => document.documentElement.scrollWidth === innerWidth && scrollX === 0), "Mobile page overflow: " + theme);
    }
    await page.setViewportSize({ width: 320, height: 844 });
    check(await columns.evaluateAll(els => els.every(el => Math.abs(el.getBoundingClientRect().width - innerWidth) <= 24)), "Narrow phone column width");
    await page.setViewportSize({ width: 768, height: 844 });
    check(await columns.evaluateAll(els => els.every(el => Math.abs(el.getBoundingClientRect().width - Math.max(260, innerWidth * .85)) < 1)), "Tablet column width changed");
    await page.setViewportSize({ width: 1280, height: 720 });
  });
  await step("Chrome rejects foreign-origin form submissions", async () => {
    const before = await page.request.get(base + "/api/board");
    check(before.ok(), "Expected signed-in board");
    const board = await before.json();
    const removePath = "/api/bots/" + board.bots.find((b: {name: string}) => b.name === "SIMA local e2e bot").id;
    const foreignBase = "http://localhost:" + await listen(foreign);
    foreign.on("request", (_req, res) => {
      res.writeHead(200, { "Content-Type": "text/html" }).end(
        '<form method="post" action="' + base + removePath + '">' +
        '<input type="hidden" name="csrf" value="' + board.csrf_token + '"><button>Submit remove</button></form>' +
        '<form method="post" action="' + base + '/consent">' +
        '<input name="decision" value="deny"><button>Submit consent</button></form>',
      );
    });
    for (const [path, button] of [
      [removePath, "Submit remove"], ["/consent", "Submit consent"],
    ]) {
      await page.goto(foreignBase);
      const [response] = await Promise.all([
        page.waitForResponse(r => r.url() === base + path && r.request().method() === "POST"),
        page.getByRole("button", { name: button }).click(),
      ]);
      check(await response.request().headerValue("origin") === foreignBase, "Expected browser-generated foreign Origin");
      check(response.status() === 403, "Expected foreign-origin POST to be forbidden");
    }
    const after = await page.request.get(base + "/api/board");
    check(after.ok(), "Expected signed-in board after rejected forms");
    check(JSON.stringify(await after.json()) === JSON.stringify(board), "Board changed after rejected forms");
    await page.goto(base);
  });
  await step("Failed answer shows the banner and matches main's draft behavior", async () => {
    const cardA = await idCall("start_workstream", { subject: "Closed answer fixture" });
    const cardB = await idCall("start_workstream", { subject: "Draft answer fixture" });
    const questionA = await idCall("ask", {
      workstream_id: cardA, question: "Proceed with card A?", options: ["Yes", "No"], context: "Stale answer fixture",
    });
    const questionB = await idCall("ask", {
      workstream_id: cardB, question: "Proceed with card B?", options: ["Yes", "No"], context: "Draft answer fixture",
    });
    const answerPath = "/api/questions/" + questionA + "/answer";
    const draft = page.locator('form[action="/api/questions/' + questionB + '/answer"]')
      .getByRole("textbox", { name: "Your answer" });
    await page.goto(base);
    await page.waitForFunction(() => stream.readyState === EventSource.OPEN && !pending && !running);
    await draft.fill("draft in card B");
    await call("set_status", { workstream_id: cardA, status: "progress" });
    await page.waitForFunction(() => pending && !running);

    const [response] = await Promise.all([
      page.waitForResponse(r => r.url() === base + answerPath && r.request().method() === "POST"),
      page.locator('form[action="' + answerPath + '"]').getByRole("button", { name: "Yes" }).click(),
    ]);
    check(response.status() === 303 && response.request().isNavigationRequest(), "Expected a native POST redirect");
    const banner = page.locator("#answer-banner");
    await banner.waitFor({ state: "visible" });
    await page.waitForLoadState("load");
    check(page.url() === base + "/", "Expected the answer flag to be removed from the URL");
    check(await banner.locator(".answer-banner-text").textContent() ===
      "This question is closed. The bot moved on or asked a newer question.", "Wrong answer banner text");
    // Main loses drafts on any answer submit because the native form POST navigates.
    check(await draft.inputValue() === "", "Expected card B's draft to be empty after navigation");
    await banner.getByRole("button", { name: "Dismiss" }).click();
    check(await banner.isHidden(), "Expected the answer banner to be hidden after dismissal");
  });
  await step("Chrome has no add-todo form and signs out", async () => {
    check(await page.getByPlaceholder("New to-do").count() === 0, "Unexpected new to-do input");
    check(await page.getByRole("button", { name: "Add", exact: true }).count() === 0, "Unexpected Add button");
    await page.getByRole("button", { name: "Sign out" }).click();
    await page.getByRole("link", { name: "Sign in with GitHub" }).waitFor();
    await page.waitForLoadState("load");
    check(await page.locator("html").getAttribute("data-theme") === "glass", "Glass lost on landing");
    check(await page.locator(".landing-card").first().evaluate(el => getComputedStyle(el).backdropFilter !== "none"), "Glass landing card missing backdrop filter");
    check(cspViolations === 0, "Glass landing CSP violations");
    // Submitting the stale answer form adds one POST with a 303 response.
    check(posts.filter(p => p.path === "/api/cards/" + workstream + "/status-request" && p.status === 200).length === 1, "Expected one status request");
    for (const path of ["/api/cards/" + legacy + "/messages", "/api/tasks"])
      check(posts.filter(p => p.path === path && p.status === 200).length === 4, "Expected two successful POSTs per screen size");
    check(posts.length === 18 && posts.filter(p => p.status === 303).length === 6 && posts.filter(p => p.path === "/api/cards/" + workstream + "/context-request" && p.status === 303).length === 3 && posts.filter(p => p.path === "/consent" && p.status === 200).length === 1 && posts.filter(p => p.status === 403).length === 2, "Unexpected form response counts");
    console.log("Form responses: " + posts.map(p => p.path.replace(questionId, ":id").replace(workstream, ":id").replace(legacy, ":id") + " " + p.status).join(", "));
  });

}

try {
  await main();
} catch (error) {
  console.error("FAIL unexpected:", error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
} finally {
  try {
    await chrome?.close();
    await client?.close();
    await transport?.close();
  } finally {
    await app?.boardEvents.close();
    await Promise.all([close(appServer), close(mock), close(foreign)]);
    await pool.end();
  }
}
