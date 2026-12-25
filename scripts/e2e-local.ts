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
const database = process.env.DATABASE_URL ?? process.env.DATABASE_URL_TEST ?? "postgres://sima@localhost:55432/sima_e2e_test";
if (!decodeURIComponent(new URL(database).pathname.slice(1)).endsWith("_test")) throw new Error("Test database name must end in _test");
const pool = new pg.Pool({ connectionString: database });
const appServer = createServer();
const mock = createServer();
let client: Client | undefined;
let transport: StreamableHTTPClientTransport | undefined;

async function main() {
  await step("Migrate database", () => migrate(pool));
  const { base, mockBase, port } = await step("Start local app and mock GitHub", async () => {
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
      user: async () => ({ id: 4242, login: "e2e-human" }),
    }));
    return { base, mockBase, port };
  });

  const cookies = new Map<string, string>();
  async function browser(path: string | URL, init: RequestInit = {}) {
    const url = new URL(path, base);
    check([base, mockBase].includes(url.origin), "Unexpected browser destination");
    const headers = new Headers(init.headers);
    if (url.origin === base && cookies.size) {
      headers.set("cookie", [...cookies].map(([k, v]) => k + "=" + v).join("; "));
    }
    const response = await fetch(url, { ...init, headers, redirect: "manual" });
    if (url.origin === base) {
      for (const cookie of response.headers.getSetCookie()) {
        const pair = cookie.split(";")[0];
        const eq = pair.indexOf("=");
        const key = pair.slice(0, eq), value = pair.slice(eq + 1);
        if (value) cookies.set(key, value);
        else cookies.delete(key);
      }
    }
    return response;
  }
  async function follow(path: string | URL) {
    let url = new URL(path, base);
    for (let i = 0; i < 10; i++) {
      const response = await browser(url);
      if (response.status < 300 || response.status >= 400) return response;
      const location = response.headers.get("location");
      check(location, "Missing redirect");
      await response.arrayBuffer();
      url = new URL(location, url);
    }
    throw new Error("Too many redirects");
  }
  async function board() {
    const response = await browser("/api/board");
    check(response.ok, "Board request failed");
    return await response.json() as {
      csrf_token: string;
      cards: { id: string; bot_id: string; status: string; subject: string; live_line: string; question_id: string | null; question: string; options: string[]; context: string; context_requested_at: string | null; context_text: string | null; context_added_at: string | null }[];
      bots: { name: string }[];
    };
  }
  await step("Unauthenticated MCP and OAuth discovery", async () => {
    const response = await browser("/mcp");
    check(response.status === 401, "Expected 401");
    const metadata = response.headers.get("www-authenticate")?.match(/resource_metadata="([^"]+)"/)?.[1];
    check(metadata, "Missing resource metadata");
    const resource = await browser(metadata);
    check(resource.ok, "Resource discovery failed");
    const data = await resource.json();
    check(data.resource === base + "/mcp" && data.authorization_servers?.some((issuer: string) => new URL(issuer).origin === base), "Incorrect resource metadata");
    const as = await browser(new URL("/.well-known/oauth-authorization-server", data.authorization_servers[0]));
    check(as.ok, "AS discovery failed");
    const auth = await as.json();
    check(new URL(auth.issuer).origin === base && auth.registration_endpoint && auth.code_challenge_methods_supported.includes("S256"), "Incorrect AS metadata");
  });
  await step("Human GitHub sign-in", async () => {
    const response = await follow("/login");
    check(response.ok && cookies.has("session"), "Missing session");
    check(response.headers.get("content-security-policy") === "default-src 'none'; style-src 'self'; script-src 'self'; img-src 'self'; media-src 'self'; font-src 'self'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'", "Unexpected board CSP");
    await response.arrayBuffer();
    check((await board()).csrf_token, "Missing board CSRF");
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
        const response = await follow(url);
        check(response.ok, "Consent page failed");
        const html = await response.text();
        const action = html.match(/<form method="post" action="([^"]+)"/)?.[1];
        const csrf = html.match(/name="csrf" value="([^"]+)"/)?.[1];
        const id = html.match(/name="id" value="([^"]+)"/)?.[1];
        check(action && csrf && id, "Missing consent form");
        const approval = await browser(action, {
          method: "POST",
          headers: { origin: base, "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ csrf, id, decision: "approve" }),
        });
        check(approval.status === 200, "Consent failed");
        const location = (await approval.text()).match(/<a class="primary" href="([^"]+)">Continue<\/a>/)?.[1]?.replaceAll("&amp;", "&");
        check(location, "Missing callback");
        const callback = new URL(location);
        check(callback.origin + callback.pathname === redirectUrl && callback.searchParams.get("state") === state, "Invalid callback");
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
  await step("Server instructions, tools, schema and setup prompt", async () => {
    const instructions = bot.getInstructions();
    check(instructions?.includes("check_answers"), "Missing instructions");
    const names = (await bot.listTools()).tools.map(t => t.name).sort();
    check(names.join(",") === "ack_decision,add_context,ask,check_answers,get_decisions,get_push_webhook,list_stale_cards,list_unhandled_answers,post_item,set_avatar,set_board_theme,set_push_owners,set_push_webhook,set_status,start_workstream,update", "Unexpected tools");
    const schema = await bot.readResource({ uri: "sima://schema" });
    check(schema.contents.some(c => "text" in c && c.text.includes("Cards:")), "Missing schema");
    const prompt = await bot.getPrompt({ name: "sima_setup" });
    check(prompt.messages.some(m => m.content.type === "text" && m.content.text.includes("check_answers")), "Missing setup rules");
    console.log("Server instructions:\n" + instructions);
    console.log("Tools: " + names.join(", "));
  });
  type ToolData = {
    result: { id?: string; item_id?: string } | {
      item_id: string; decision: string | null; note: string | null; decided_at: string;
      decision_kind?: string; decision_action?: string | null; edited_text?: string | null;
    }[] | null;
    unread_answers: { id: string; answer: string }[];
    context_requests: { workstream_id: string; subject: string }[];
    owner_messages: { message_id: string; workstream_id: string; kind: string; body: string }[];
    new_tasks: { workstream_id: string; subject: string; goal: string | null }[];
    hint?: string;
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
  const workstream = await step("start_workstream", () => idCall("start_workstream", { subject: "Local smoke test" }));
  const line = "Preparing work";
  await step("update", async () => { check(await idCall("update", { workstream_id: workstream, line }) === workstream, "Wrong card"); });
  await step("set_status progress", async () => { check(await idCall("set_status", { workstream_id: workstream, status: "progress" }) === workstream, "Wrong card"); });
  await step("set_status input", async () => { const q = await idCall("set_status", { workstream_id: workstream, status: "input", need: "Approve the draft." }); check((await board()).cards.some(c => c.id === workstream && c.status === "input" && c.question_id === q), "Wrong input card"); });
  const question = "Proceed?", options = ["Yes", "No"], context = "Local smoke test decision";
  const questionId = await step("ask", () => idCall("ask", { workstream_id: workstream, question, options, context }));
  await step("Human sees Needs your input and answers", async () => {
    const data = await board();
    const card = data.cards.find(c => c.id === workstream);
    check(card?.status === "input" && card.question_id === questionId && card.question === question && card.context === context && JSON.stringify(card.options) === JSON.stringify(options) && card.live_line === line, "Wrong question card");
    const response = await browser("/api/questions/" + questionId + "/answer", {
      method: "POST",
      headers: { origin: base, "x-csrf-token": data.csrf_token, "content-type": "application/json" },
      body: JSON.stringify({ answer: "Yes" }),
    });
    check(response.ok && (await response.json()).ok, "Answer failed");
  });
  await step("check_answers delivers answer", async () => {
    const { unread_answers } = await call("check_answers");
    check(unread_answers.length === 1 && unread_answers[0].id === questionId && unread_answers[0].answer === "Yes", "Wrong answer");
  });
  await step("check_answers repeats the answer", async () => {
    check((await call("check_answers")).unread_answers[0]?.id === questionId, "Missing repeated answer");
  });
  await step("check_answers returns none", async () => {
    check((await call("check_answers")).unread_answers.length === 0, "Duplicate answer");
  });
  await step("Human requests context and bot adds it", async () => {
    const data = await board();
    const response = await browser("/api/cards/" + workstream + "/context-request", {
      method: "POST",
      headers: { origin: base, "x-csrf-token": data.csrf_token, "content-type": "application/json" },
      body: "{}",
    });
    check(response.ok && (await response.json()).ok, "Context request failed");
    const requests = await call("check_answers", { name: "SIMA local e2e bot" });
    check(requests.context_requests.some(r => r.workstream_id === workstream && r.subject === "Local smoke test") && requests.hint, "Missing context request");
    const text = "This is a local test.";
    check(await idCall("add_context", { workstream_id: workstream, name: "SIMA local e2e bot", text }) === workstream, "Wrong context card");
    check(!(await call("check_answers", { name: "SIMA local e2e bot" })).context_requests.some(r => r.workstream_id === workstream), "Context request not cleared");
    const card = (await board()).cards.find(c => c.id === workstream);
    check(card?.context_text === text && card.context_added_at && card.context_requested_at === null, "Missing context");
  });
  const followup = await step("start follow-up", () => idCall("start_workstream", { subject: "Follow-up smoke test", name: "Writer", goal: "Draft a guide" }));
  async function cardHtml(id: string) {
    const response = await browser("/");
    check(response.ok, "Board HTML request failed");
    const html = (await response.text()).match(/<article\b.*?<\/article>/gs)?.find(card => card.includes("/api/cards/" + id + "/"));
    check(html, "Card missing from board");
    return html;
  }
  await step("Legacy line and structured Done fallback", async () => {
    const legacy = await cardHtml(workstream);
    check(legacy.includes('<div class="live-line">' + line + '</div>') && legacy.includes(">History<"), "Missing legacy line or history");
    check(!/>(Goal|Done|Next|Result)</.test(legacy), "Unexpected structured section on legacy card");
    await call("update", { workstream_id: followup, line: "Outlined <draft>" });
    const card = await cardHtml(followup);
    check(/>Goal<.*Draft a guide.*>Done<.*Outlined &lt;draft&gt;.*>History</s.test(card), "Missing goal or Done fallback");
  });
  await step("Structured card renders safe Markdown, Result and newest history first", async () => {
    await call("update", {
      workstream_id: followup, line: "Finished draft", goal: "Explain <setup>",
      summary: "**Wrote** <intro> [bad](javascript:alert(1))", next: "Review <steps>",
      deliverable: "[Guide](https://example.org/guide) <script>alert(1)</script> [bad](data:text/html,test)",
    });
    const card = await cardHtml(followup);
    const [fields, panels] = card.split(/<details[^>]*><summary>Result<\/summary>/);
    check(panels, "Missing Result panel");
    const [result, history] = panels.split(/<details[^>]*><summary>History<\/summary>/);
    check(/>Goal<.*Explain &lt;setup&gt;.*>Done<.*<strong>Wrote<\/strong> &lt;intro&gt;.*>Next<.*Review &lt;steps&gt;/s.test(fields), "Incorrect structured fields");
    check(result.includes('href="https://example.org/guide"') && result.includes("&lt;script&gt;alert(1)&lt;/script&gt;"), "Missing rendered result");
    check(history?.split("</details>")[0].includes("Writer") && /Finished draft.*Outlined &lt;draft&gt;/s.test(history), "Incorrect history");
    check(!/<(setup|intro|steps|draft|script)>|href="(javascript|data):/i.test(card), "Unsafe card HTML");
  });
  const { csrf_token, cards } = await board();
  async function post(path: string, body: Record<string, string>) {
    const response = await browser(path, {
      method: "POST",
      headers: { origin: base, "x-csrf-token": csrf_token, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    check(response.ok, "Board post failed: " + response.status);
    const data = await response.json();
    check(data.ok, "Board rejected post");
    return data;
  }
  await step("Owner note shows Sent, reaches the named bot twice and shows Read", async () => {
    const body = "Explain <script>setup</script>";
    await post("/api/cards/" + followup + "/messages", { body });
    const sent = await cardHtml(followup);
    check(sent.includes("Explain &lt;script&gt;setup&lt;/script&gt;") && !sent.includes("<script>"), "Unsafe or missing note");
    check(/>Sent</.test(sent), "Missing Sent");
    const { owner_messages } = await call("check_answers", { name: "Writer" });
    const [note] = owner_messages;
    check(owner_messages.length === 1 && note.message_id && note.workstream_id === followup && note.kind === "follow_up" && note.body === body, "Wrong owner message");
    const read = await cardHtml(followup);
    check(/>Read</.test(read) && !/>Sent</.test(read), "Missing Read");
    check((await call("check_answers", { name: "Writer" })).owner_messages[0]?.message_id === note.message_id, "Missing repeat");
    check(!(await call("check_answers", { name: "Writer" })).owner_messages.length, "Duplicate owner message");
  });
  await step("Owner assigns a task and the bot picks up the same card", async () => {
    const bot_id = cards.find(c => c.id === followup)?.bot_id;
    check(bot_id, "Missing bot connection");
    const title = "Write <script>guide</script>", goal = "Cover <img src=x>";
    const { workstream_id } = await post("/api/tasks", { bot_id, bot_name: "Writer", title, goal });
    check(workstream_id, "Missing task ID");
    const waiting = "Waiting for Writer to pick up";
    const card = await cardHtml(workstream_id);
    check(card.includes(waiting), "Missing waiting status");
    check(card.includes("Write &lt;script&gt;guide&lt;/script&gt;") && card.includes("Cover &lt;img src=x&gt;") && !card.includes(title) && !card.includes(goal), "Unsafe or missing task text");
    const { new_tasks } = await call("check_answers", { name: "Writer" });
    check(new_tasks.length === 1 && new_tasks[0].workstream_id === workstream_id && new_tasks[0].subject === title && new_tasks[0].goal === goal, "Wrong new task");
    check((await cardHtml(workstream_id)).includes(waiting), "Reading the task cleared waiting");
    await call("update", { workstream_id, name: "Writer", line: "Writing the guide" });
    const pickedUp = await cardHtml(workstream_id);
    check(pickedUp.includes("Writing the guide") && !pickedUp.includes(waiting), "Task was not picked up");
  });
  cookies.set("sima_stream", "0"); // Include Done cards after each decision.
  const item = { name: "Writer", routine: "Drafts", ask: "Publish this draft?", artifact: "**Draft** <script>proposal</script>" };
  async function postItem(fields: Record<string, string> = {}) {
    const { result } = await call("post_item", { ...item, ...fields });
    check(result && !Array.isArray(result) && result.item_id, "Missing item ID");
    const card = (await board()).cards.find(c => c.id === result.item_id);
    check(card?.status === "input" && card.question_id, "Missing open item");
    return card;
  }
  async function readDecision(id: string) {
    check((await board()).cards.some(c => c.id === id && c.status === "done"), "Item did not move to Done");
    const { result } = await call("get_decisions", { name: item.name });
    const decision = Array.isArray(result) && result.find(d => d.item_id === id);
    check(decision && decision.decided_at, "Missing item decision");
    return decision;
  }
  await step("Legacy item keeps Okay, Dismiss and its original decision fields", async () => {
    const card = await postItem();
    const html = await cardHtml(card.id);
    check(html.includes('value="Okay"') && html.includes('value="Dismiss"'), "Missing item choices");
    await post("/api/questions/" + card.question_id + "/answer", { answer: "Okay", note: "Use the draft." });
    const result = await readDecision(card.id);
    check(result.decision === "okay" && result.note === "Use the draft.", "Wrong legacy decision");
    check(Object.keys(result).sort().join(",") === "decided_at,decision,item_id,note", "Changed legacy decision shape");
  });
  for (const decision of ["approve", "approve_edited", "reject"]) {
    await step("Approval from board to get_decisions: " + decision, async () => {
      const action = "Publish <img src=x>";
      const card = await postItem({ decision_kind: "approval", action });
      const html = await cardHtml(card.id);
      check(html.includes("<h3>Publish &lt;img src=x&gt;</h3>") && !html.includes(action), "Unsafe or missing action title");
      check(html.includes("<strong>Draft</strong> &lt;script&gt;proposal&lt;/script&gt;") && !html.includes("<script>"), "Unsafe or missing proposal");
      const body: Record<string, string> = { decision };
      if (decision === "approve_edited") body.edited_text = "Use <script>edited</script>.";
      if (decision === "reject") body.reason = "Remove <script>reason</script>.";
      await post("/api/items/" + card.id + "/decision", body);
      const result = await readDecision(card.id);
      check(result.decision_kind === "approval" && result.decision_action === decision && result.decision === null, "Wrong approval decision");
      check(result.edited_text === (body.edited_text ?? null) && result.note === (body.reason ?? null), "Wrong edited text or reason");
      check(!(await cardHtml(card.id)).includes("<script>"), "Unsafe text on completed approval");
    });
  }
  await step("set_status done", async () => { check(await idCall("set_status", { workstream_id: workstream, status: "done" }) === workstream, "Wrong card"); });
  await step("Final board columns", async () => {
    const data = await board();
    const cards = data.cards.filter(c => [workstream, followup].includes(c.id));
    // Filter to this run so repeated runs do not depend on old test cards.
    console.log("Final columns (this run):");
    check(cards.find(c => c.id === workstream)?.status === "done" && cards.find(c => c.id === followup)?.status === "progress", "Wrong final columns");
    for (const [status, label] of [["input", "Needs your input"], ["progress", "In progress"], ["review", "In review / Blocked"], ["done", "Done"]]) {
      console.log(label + ": " + (cards.filter(c => c.status === status).map(c => c.subject).join(", ") || "(empty)"));
    }
  });
}

try {
  await main();
} catch {
  process.exitCode = 1;
} finally {
  try {
    await client?.close();
    await transport?.close();
  } finally {
    await Promise.all([close(appServer), close(mock)]);
    await pool.end();
  }
}
