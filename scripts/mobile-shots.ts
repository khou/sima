import { chromium, type Browser, type Page } from "playwright";
import { createServer } from "node:http";
import { mkdir } from "node:fs/promises";
import pg from "pg";
import { CheckError, check, close, startLocalApp, seedMobileCards } from "./browser-support.js";
import type { createApp } from "../src/app.js";
import { migrate } from "../src/db.js";

async function scrollIntoView(page: Page, selector: string) {
  for (let attempt = 1; ; attempt++) {
    try {
      await page.locator(selector).scrollIntoViewIfNeeded();
      return;
    } catch (error) {
      if (attempt === 3) throw error;
    }
  }
}

async function main() {
  const database = process.env.DATABASE_URL;
  check(database && decodeURIComponent(new URL(database).pathname.slice(1)).endsWith("_test"), "Expected DATABASE_URL for a test database");
  const pool = new pg.Pool({ connectionString: database });
  const appServer = createServer(), mock = createServer();
  const dir = process.env.SHOTS_DIR ?? "shots";
  let app: ReturnType<typeof createApp> | undefined;
  let chrome: Browser | undefined;
  try {
    await mkdir(dir, { recursive: true });
    await migrate(pool);
    const id = Date.now();
    const { base, app: localApp } = await startLocalApp(pool, database, appServer, mock, async () => ({ id, login: "mobile-demo" }));
    app = localApp;
    chrome = await chromium.launch({ channel: "chrome", executablePath: "/usr/bin/google-chrome", headless: true });
    const page = await chrome.newPage({ viewport: { width: 390, height: 844 } });
    await page.goto(base);
    await page.getByRole("link", { name: "Sign in with GitHub" }).click();
    await page.getByRole("button", { name: "Sign out" }).waitFor();
    const { rows } = await pool.query("INSERT INTO bots(workspace_id,client_id,name) SELECT w.id,'mobile-demo','Release bot' FROM workspaces w JOIN users u ON u.id=w.user_id WHERE u.github_id=$1 RETURNING bots.id", [String(id)]);
    await seedMobileCards(pool, rows[0].id, 3);
    for (const theme of ["light", "dark", "glass"]) {
      await page.goto(base);
      await scrollIntoView(page, ".column-input");
      await page.getByRole("button", { name: "Settings", exact: true }).click();
      await page.locator(`[data-theme-value="${theme}"]`).click();
      await page.screenshot({ path: `${dir}/${theme}-settings.png`, animations: "disabled" });
      await page.getByRole("button", { name: "Close settings" }).click();
      await page.screenshot({ path: `${dir}/${theme}-board.png`, animations: "disabled" });
      await scrollIntoView(page, ".column-progress");
      await page.screenshot({ path: `${dir}/${theme}-board-col2.png`, animations: "disabled" });
    }
  } finally {
    try {
      await chrome?.close();
    } finally {
      await app?.boardEvents.close();
      await Promise.all([close(appServer), close(mock), pool.end()]);
    }
  }
}
await main().catch(error => { console.error("Mobile screenshots failed: " + (error instanceof CheckError ? error.message : error instanceof Error ? error.name : "unknown")); process.exitCode = 1; });
