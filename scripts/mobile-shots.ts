import { chromium, type Browser } from "playwright";
import { createServer } from "node:http";
import { mkdir } from "node:fs/promises";
import pg from "pg";
import { CheckError, check, close, startLocalApp, seedMobileCards } from "./browser-support.js";
import { migrate } from "../src/db.js";

async function main() {
  const database = process.env.DATABASE_URL;
  check(database && decodeURIComponent(new URL(database).pathname.slice(1)).endsWith("_test"), "Expected DATABASE_URL for a test database");
  const pool = new pg.Pool({ connectionString: database });
  const app = createServer(), mock = createServer();
  const dir = process.env.SHOTS_DIR ?? "shots";
  let chrome: Browser | undefined;
  try {
    await mkdir(dir, { recursive: true });
    await migrate(pool);
    const id = Date.now();
    const { base } = await startLocalApp(pool, database, app, mock, async () => ({ id, login: "mobile-demo" }));
    chrome = await chromium.launch({ channel: "chrome", executablePath: "/usr/bin/google-chrome", headless: true });
    const page = await chrome.newPage({ viewport: { width: 390, height: 844 } });
    await page.goto(base);
    await page.getByRole("link", { name: "Sign in with GitHub" }).click();
    await page.getByRole("button", { name: "Sign out" }).waitFor();
    const { rows } = await pool.query("INSERT INTO bots(workspace_id,client_id,name) SELECT w.id,'mobile-demo','Release bot' FROM workspaces w JOIN users u ON u.id=w.user_id WHERE u.github_id=$1 RETURNING bots.id", [String(id)]);
    await seedMobileCards(pool, rows[0].id, 3);
    for (const theme of ["light", "dark", "glass"]) {
      await page.goto(base);
      await page.locator(".column-input").scrollIntoViewIfNeeded();
      await page.getByRole("button", { name: "Settings", exact: true }).click();
      await page.locator(`[data-theme-value="${theme}"]`).click();
      await page.screenshot({ path: `${dir}/${theme}-settings.png`, animations: "disabled" });
      await page.getByRole("button", { name: "Close settings" }).click();
      await page.screenshot({ path: `${dir}/${theme}-board.png`, animations: "disabled" });
      await page.locator(".column-progress").scrollIntoViewIfNeeded();
      await page.screenshot({ path: `${dir}/${theme}-board-col2.png`, animations: "disabled" });
    }
  } finally {
    await chrome?.close();
    await Promise.all([close(app), close(mock), pool.end()]);
  }
}
await main().catch(error => { console.error("Mobile screenshots failed: " + (error instanceof CheckError ? error.message : error instanceof Error ? error.name : "unknown")); process.exitCode = 1; });
