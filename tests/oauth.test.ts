import { expect, test } from "vitest";
import { fixture, redirect } from "./helpers.js";
import { hash } from "../src/db.js";
const f = fixture();

test("bearer challenges and OAuth discovery", async () => {
  const response = await f.req("/mcp");
  expect(response.status).toBe(401);
  const metadata = f.base + "/.well-known/oauth-protected-resource/mcp";
  expect(response.headers.get("www-authenticate")).toContain('resource_metadata="' + metadata + '"');
  expect((await f.req("/mcp", { headers: { authorization: "Bearer garbage" } })).status).toBe(401);
  const resource = await f.req("/.well-known/oauth-protected-resource/mcp");
  expect(resource.status).toBe(200);
  expect(await resource.json()).toMatchObject({ resource: f.base + "/mcp", authorization_servers: [f.base + "/"] });
  const as = await f.req("/.well-known/oauth-authorization-server");
  expect(as.status).toBe(200);
  expect(await as.json()).toMatchObject({
    code_challenge_methods_supported: ["S256"], registration_endpoint: f.base + "/register",
    authorization_endpoint: f.base + "/authorize", token_endpoint: f.base + "/token",
    client_id_metadata_document_supported: true,
  });
});

test("authorization requires S256 and registered redirect", async () => {
  const h = await f.human(10), id = await f.register();
  for (const overrides of [{ code_challenge: null }, { code_challenge_method: "plain" }] as Record<string, string | null>[]) {
    const response = await f.authorize(id, h, overrides);
    if (response.status === 302 || response.status === 303) {
      const location = new URL(response.headers.get("location")!);
      expect(location.searchParams.get("error")).toBeTruthy();
      expect(location.searchParams.has("code")).toBe(false);
    } else expect(response.status).toBe(400);
  }
  expect((await f.authorize(id, h, { redirect_uri: "https://example.com/other" })).status).toBe(400);
});

test("codes are bound to verifier, client and redirect, and are single-use", async () => {
  const h = await f.human(11), x = await f.register("X"), y = await f.register("Y");
  const code = await f.code(x, h);
  for (const [client, overrides] of [
    [x, { code_verifier: null }],
    [x, { code_verifier: "b".repeat(43) }],
    [y, {}],
    [x, { redirect_uri: "https://example.com/other" }],
  ] as const) {
    const r = await f.exchange(client, code, overrides);
    expect(r.status).toBe(400);
    expect(await r.json()).toHaveProperty("error");
  }
  expect((await f.exchange(x, code)).status).toBe(200);
  expect((await f.exchange(x, code)).status).toBe(400);
});

test("unauthenticated authorization redirects to login with same-site return", async () => {
  const id = await f.register();
  const response = await f.authorize(id);
  expect(response.status).toBe(302);
  const location = new URL(response.headers.get("location")!, f.base);
  expect(location.origin).toBe(f.base);
  expect(location.pathname).toBe("/login");
  const path = location.searchParams.get("return")!;
  expect(path).toMatch(/^\/authorize\?/);
  const target = new URL(path, f.base);
  expect(target.origin).toBe(f.base);
  expect(target.searchParams.get("client_id")).toBe(id);
  expect(target.searchParams.get("redirect_uri")).toBe(redirect);
});

test("consent requires CSRF and denial returns access_denied without a code", async () => {
  const h = await f.human(12), client = await f.register();
  const id = await f.consentId(client, h);
  expect((await f.form(h, "/consent", { id, decision: "approve" }, false)).status).toBe(403);
  expect((await f.form(h, "/consent", { id, decision: "approve" }, true, "https://evil.example")).status).toBe(403);
  const denied = await f.form(h, "/consent", { id, decision: "deny" });
  expect(denied.status).toBe(303);
  const url = new URL(denied.headers.get("location")!);
  expect(url.searchParams.get("error")).toBe("access_denied");
  expect(url.searchParams.get("state")).toBe("client-state");
  expect(url.searchParams.has("code")).toBe(false);
  expect((await f.board(h)).bots).toEqual([]);
});

test("refresh rotates, expired access is rejected, removal revokes access and refresh", async () => {
  const h = await f.human(13), bot = await f.bot(h);
  const access = (token: string) => f.req("/mcp", { headers: { authorization: "Bearer " + token } });
  const r = await f.refresh(bot.client_id, bot.tokens.refresh_token);
  expect(r.status).toBe(200);
  const fresh = await r.json();
  expect(fresh.refresh_token).not.toBe(bot.tokens.refresh_token);
  expect(fresh.access_token).not.toBe(bot.tokens.access_token);
  expect((await f.refresh(bot.client_id, bot.tokens.refresh_token)).status).toBe(400);
  expect((await access(fresh.access_token)).status).not.toBe(401);
  expect((await access(bot.tokens.access_token)).status).not.toBe(401);
  expect((await f.pool.query("UPDATE oauth_tokens SET expires_at=now()-interval '1 minute' WHERE hash=$1", [hash(bot.tokens.access_token)])).rowCount).toBe(1);
  expect((await access(bot.tokens.access_token)).status).toBe(401);
  expect((await f.api(h, "/bots/" + bot.id, {}, "DELETE")).status).toBe(200);
  expect((await access(fresh.access_token)).status).toBe(401);
  expect((await f.refresh(bot.client_id, fresh.refresh_token)).status).toBe(400);
  expect((await f.board(h)).bots).toEqual([]);
});
