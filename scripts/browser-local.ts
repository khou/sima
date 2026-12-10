import { chromium, type Browser } from "playwright";
import { createServer, type Server } from "node:http";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { UnauthorizedError, type OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { OAuthClientInformationMixed, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import { createApp } from "../src/app.js";
import { migrate } from "../src/db.js";

class CheckError extends Error {}
function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new CheckError(message);
}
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
async function listen(server: Server) {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "localhost", resolve);
  });
  const address = server.address();
  check(address && typeof address !== "string", "Missing listener");
  return address.port;
}
async function close(server: Server) {
  if (!server.listening) return;
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}
const database = process.env.DATABASE_URL ?? process.env.DATABASE_URL_TEST ?? "postgres://sima@localhost:55432/sima_browser_test";
if (!decodeURIComponent(new URL(database).pathname.slice(1)).endsWith("_test")) throw new Error("Test database name must end in _test");
const pool = new pg.Pool({ connectionString: database });
const appServer = createServer();
const mock = createServer();
const foreign = createServer();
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
    appServer.on("request", createApp(pool, {
      DATABASE_URL: database, PUBLIC_URL: base, PORT: port,
      GITHUB_CLIENT_ID: "local-test", GITHUB_CLIENT_SECRET: "local-test",
      SIMA_COOKIE_KEY: Buffer.from("Fixed public SIMA test fixture: 0123456789 ABCDE").toString("base64"),
    }, {
      url: (state) => mockBase + "/login/oauth/authorize?" + new URLSearchParams({ state }),
      user: async () => ({ id: Date.now(), login: "e2e-human" }),
    }));
    return { base, port };
  });

  chrome = await step("Launch installed Chrome", () => chromium.launch({ channel: "chrome", executablePath: "/usr/bin/google-chrome", headless: true }));
  const page = await chrome.newPage();
  page.setDefaultTimeout(10000);
  const posts: { path: string; status: number }[] = [];
  page.on("response", response => {
    if (response.request().method() === "POST") posts.push({
      path: new URL(response.url()).pathname, status: response.status(),
    });
  });
  await step("Chrome GitHub sign-in", async () => {
    await page.goto(base);
    await page.getByRole("link", { name: "Sign in with GitHub" }).click();
    await page.getByRole("button", { name: "Sign out" }).waitFor();
  });
  await step("Board copy setup text and responsive layout", async () => {
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: base });
    const setup = await page.locator("#setup-text").textContent();
    check(!!setup && setup.includes(base + "/mcp"), "Missing local setup text");
    check(setup.includes("Start one workstream for each separate task or goal."), "Missing setup purpose");
    await page.getByRole("button", { name: "Copy setup text" }).click();
    await page.locator(".copy-button.copied").waitFor();
    const copied = await page.evaluate(() => navigator.clipboard.readText());
    check(copied === setup, "Clipboard text differs from setup");
    check(copied === copied.trim(), "Clipboard text has surrounding whitespace");
    check(await page.locator(".setup-block [role=status]").textContent() === "Copied", "Missing copied announcement");
    for (const width of [320, 390, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      const layout = await page.locator("#setup-text").evaluate(code => {
        const pre = code.closest("pre")!.getBoundingClientRect();
        const button = document.querySelector(".copy-button")!.getBoundingClientRect();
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
      check(await page.locator(".board-columns").evaluate(el => el.scrollWidth > el.clientWidth) === (width < 760), "Unexpected board scrolling at " + width);
      check(await page.locator(".board-column + .board-column").evaluateAll(columns =>
        columns.every(column => getComputedStyle(column).borderLeftWidth === "1px")), "Missing column dividers");
    }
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
        check(await page.getByRole("heading", { name: "Connect SIMA local e2e bot to your Sima board?" }).isVisible(), "Missing consent title");
        for (const width of [320, 390, 1440]) {
          await page.setViewportSize({ width, height: 900 });
          check(await page.evaluate(() => document.documentElement.scrollWidth === innerWidth), "Consent overflow at " + width);
          check(await page.getByRole("button", { name: "Approve" }).isVisible(), "Missing approve button");
        }
        await page.goto(base + "/consent");
        check(await page.getByText("Try connecting again from your bot.").isVisible(), "Missing friendly error");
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
  type ToolData = { result: { id: string } | { id: string }[] | null; unread_answers: { id: string; answer: string }[] };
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
  const workstream = await step("start_workstream", () => idCall("start_workstream", { subject: "Chrome smoke test" }));
  const questionId = await step("ask", () => idCall("ask", {
    workstream_id: workstream, question: "Proceed?", options: ["Yes", "No"], context: "Browser decision",
  }));
  await step("Chrome answers question", async () => {
    await page.goto(base);
    await page.locator('form[action="/api/questions/' + questionId + '/answer"]').getByRole("button", { name: "Yes" }).click();
    await page.waitForURL(base + "/");
    const data = await call("check_answers");
    check(data.unread_answers.some(a => a.id === questionId && a.answer === "Yes"), "Missing answer");
  });
  await step("Chrome rejects foreign-origin form submissions", async () => {
    const before = await page.request.get(base + "/api/board");
    check(before.ok(), "Expected signed-in board");
    const board = await before.json();
    const removePath = "/api/bots/" + board.bots[0].id;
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
  await step("Chrome has no add-todo form and signs out", async () => {
    check(await page.getByPlaceholder("New to-do").count() === 0, "Unexpected new to-do input");
    check(await page.getByRole("button", { name: "Add", exact: true }).count() === 0, "Unexpected Add button");
    await page.getByRole("button", { name: "Sign out" }).click();
    await page.getByRole("link", { name: "Sign in with GitHub" }).waitFor();
    check(posts.length === 5 && posts.filter(p => p.status === 303).length === 3 && posts.filter(p => p.status === 403).length === 2, "Expected three 303 and two 403 form responses");
    console.log("Form responses: " + posts.map(p => p.path.replace(questionId, ":id").replace(workstream, ":id") + " " + p.status).join(", "));
  });

}

try {
  await main();
} catch {
  process.exitCode = 1;
} finally {
  try {
    await chrome?.close();
    await client?.close();
    await transport?.close();
  } finally {
    await Promise.all([close(appServer), close(mock), close(foreign)]);
    await pool.end();
  }
}
