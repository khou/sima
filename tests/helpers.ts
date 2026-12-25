import { beforeAll, afterAll, expect } from "vitest";
import pg from "pg";
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createApp } from "../src/app.js";
import { migrate } from "../src/db.js";
import type { Limits } from "../src/limits.js";

export const database =
  process.env.DATABASE_URL_TEST ?? "postgres://sima@localhost:55432/sima_test";
if (!decodeURIComponent(new URL(database).pathname.slice(1)).endsWith("_test")) throw new Error("Test database name must end in _test");
export const expectedCsp = "default-src 'none'; style-src 'self'; script-src 'self'; img-src 'self'; media-src 'self'; font-src 'self'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";
export const verifier = "a".repeat(43);
export const challenge = createHash("sha256")
  .update(verifier)
  .digest("base64url");
export const redirect = "https://example.com/callback";
export type Human = { cookie: string; csrf: string };
export type Tokens = {
  access_token: string;
  refresh_token: string;
  token_type: string;
};

export function fixture(publicUrl?: string, limits?: Partial<Limits>) {
  const pool = new pg.Pool({ connectionString: database });
  let server: ReturnType<typeof createServer>;
  let base: string;
  let app: ReturnType<typeof createApp>;
  const clients: Client[] = [];
  const gh = {
    url: (state: string) => "https://github.example/?state=" + state,
    user: async (code: string) => ({ id: Number(code), login: "human" + code }),
  };
  beforeAll(async () => {
    await pool.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public");
    await migrate(pool);
    server = createServer();
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    base = "http://127.0.0.1:" + (server.address() as { port: number }).port;
    startApp();
  });
  function startApp() {
    app = createApp(
      pool,
      {
        DATABASE_URL: database,
        PUBLIC_URL: publicUrl ?? base,
        GITHUB_CLIENT_ID: "test",
        GITHUB_CLIENT_SECRET: "test",
        SIMA_COOKIE_KEY: Buffer.from("Fixed public SIMA test fixture: 0123456789 ABCDE").toString("base64"),
        PORT: 8080,
      },
      gh,
      { limits },
    );
    server.on("request", app);
  }
  afterAll(async () => {
    try {
      await Promise.all(clients.map((c) => c.close()));
    } finally {
      await app?.boardEvents.close();
      server?.closeAllConnections();
      server?.close();
      await pool.end();
    }
  });
  const req = (path: string, init: RequestInit = {}) =>
    fetch(base + path, { redirect: "manual", ...init });
  const board = async (h: Pick<Human, "cookie">) => {
    const response = await req("/api/board", { headers: { cookie: h.cookie } });
    expect(response.status).toBe(200);
    return response.json();
  };
  async function login(n: number, returnPath = "/", previousCookie = "") {
    const l = await req(
      "/login?" + new URLSearchParams({ return: returnPath }),
    );
    expect(l.status).toBe(302);
    const state = new URL(l.headers.get("location")!).searchParams.get(
      "state",
    )!;
    return req(
      "/auth/github/callback?" +
        new URLSearchParams({ state, code: String(n) }),
      {
        headers: {
          cookie:
            l.headers.get("set-cookie")!.split(";")[0] +
            (previousCookie ? "; " + previousCookie : ""),
        },
      },
    );
  }
  async function human(n: number): Promise<Human> {
    const cb = await login(n);
    expect(cb.status).toBe(302);
    const cookie = cb.headers
      .getSetCookie()
      .find((x) =>
        x.startsWith(
          publicUrl?.startsWith("https:") ? "__Host-session=" : "session=",
        ),
      )!
      .split(";")[0];
    return { cookie, csrf: (await board({ cookie })).csrf_token };
  }
  async function register(name = "Bot", uri: string | string[] = redirect): Promise<string> {
    const response = await req("/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        redirect_uris: Array.isArray(uri) ? uri : [uri],
        token_endpoint_auth_method: "none",
        client_name: name,
      }),
    });
    expect(response.status).toBe(201);
    return (await response.json()).client_id;
  }
  function authorize(
    client_id: string,
    h?: Human,
    overrides: Record<string, string | null> = {},
  ) {
    const params = new URLSearchParams({
      client_id,
      redirect_uri: redirect,
      response_type: "code",
      code_challenge: challenge,
      code_challenge_method: "S256",
      resource: base + "/mcp",
      state: "client-state",
    });
    for (const [key, value] of Object.entries(overrides)) {
      if (value === null) params.delete(key);
      else params.set(key, value);
    }
    return req("/authorize?" + params, {
      headers: h ? { cookie: h.cookie } : {},
    });
  }
  async function consentId(clientId: string, h: Human) {
    const response = await authorize(clientId, h);
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain('name="csrf" value="' + h.csrf + '"');
    return html.match(/name="id" value="([^"]+)"/)![1];
  }
  function form(
    h: Human,
    path: string,
    body: Record<string, string>,
    csrf = true,
    origin = base,
  ) {
    return req(path, {
      method: "POST",
      headers: {
        cookie: h.cookie,
        origin,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ ...body, ...(csrf ? { csrf: h.csrf } : {}) }),
    });
  }
  async function code(clientId: string, h: Human) {
    const response = await form(h, "/consent", {
      id: await consentId(clientId, h),
      decision: "approve",
    });
    const location = await consentCallback(response);
    expect(location.searchParams.get("state")).toBe("client-state");
    const code = location.searchParams.get("code");
    expect(code).toBeTruthy();
    return code!;
  }
  const token = (params: Record<string, string>) =>
    req("/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(params),
    });
  function exchange(
    client_id: string,
    code: string,
    overrides: Record<string, string | null> = {},
  ) {
    const params: Record<string, string> = {
      grant_type: "authorization_code",
      client_id,
      code,
      redirect_uri: redirect,
      code_verifier: verifier,
    };
    for (const [key, value] of Object.entries(overrides)) {
      if (value === null) delete params[key];
      else params[key] = value;
    }
    return token(params);
  }
  const refresh = (client_id: string, refresh_token: string) =>
    token({ grant_type: "refresh_token", client_id, refresh_token });
  async function bot(h: Human, name = "Bot") {
    const client_id = await register(name);
    const response = await exchange(client_id, await code(client_id, h));
    expect(response.status).toBe(200);
    const tokens: Tokens = await response.json();
    const client = new Client({ name: "test", version: "1" });
    clients.push(client);
    await client.connect(
      new StreamableHTTPClientTransport(new URL(base + "/mcp"), {
        requestInit: {
          headers: { authorization: "Bearer " + tokens.access_token },
        },
      }),
    );
    const id = (await board(h)).bots.find(
      (b: { name: string; id: string }) => b.name === name,
    ).id as string;
    return { client, tokens, client_id, id };
  }
  function api(
    h: Human,
    path: string,
    body: unknown = {},
    method = "POST",
    csrf = true,
    origin = base,
  ) {
    return req("/api" + path, {
      method,
      headers: {
        cookie: h.cookie,
        origin,
        "content-type": "application/json",
        ...(csrf ? { "x-csrf-token": h.csrf } : {}),
      },
      body: JSON.stringify(body),
    });
  }
  return {
    pool,
    gh,
    async restartApp() {
      server.off("request", app);
      await app.boardEvents.close();
      startApp();
    },
    get events() { return app.boardEvents; },
    get base() {
      return base;
    },
    req,
    board,
    login,
    human,
    register,
    authorize,
    consentId,
    form,
    code,
    exchange,
    refresh,
    bot,
    api,
  };
}

export async function call(
  client: Client,
  name: string,
  args: Record<string, unknown> = {},
) {
  const response = await client.callTool({ name, arguments: args });
  const data = JSON.parse((response.content as { text: string }[])[0].text);
  expect(data.unread_answers).toBeInstanceOf(Array);
  expect(response.isError ?? false).toBe(Boolean(data.error));
  return data;
}

export async function callSweepTool(
  client: Client,
  tool: "list_stale_cards" | "list_unhandled_answers",
  name?: string,
) {
  const response = await client.callTool({
    name: tool,
    ...(name ? { arguments: { name } } : {}),
  });
  expect(response.isError).toBeFalsy();
  return JSON.parse((response.content as { text: string }[])[0].text);
}

export const question = (workstream_id: string) => ({
  workstream_id,
  question: "Proceed?",
  options: ["yes", "no"],
  context: "Context",
});

export async function consentCallback(response: Response) {
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  const html = await response.text();
  const href = html.match(/<a class="primary" href="([^"]+)">Continue<\/a>/)?.[1];
  expect(!!href).toBe(true);
  expect(html.includes('<meta http-equiv="refresh" content="0;url=' + href + '">')).toBe(true);
  return new URL(href!.replaceAll("&amp;", "&").replaceAll("&#39;", "'"));
}
