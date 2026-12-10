import { get } from "node:http";
import { expect, test, vi } from "vitest";
import { fixture, redirect } from "./helpers.js";
import { hash } from "../src/db.js";
const f = fixture();

test("bearer challenges and OAuth discovery", async () => {
  const response = await f.req("/mcp");
  expect(response.status).toBe(401);
  const metadata = f.base + "/.well-known/oauth-protected-resource/mcp";
  expect(response.headers.get("www-authenticate")).toContain(
    'resource_metadata="' + metadata + '"',
  );
  expect(
    (await f.req("/mcp", { headers: { authorization: "Bearer garbage" } }))
      .status,
  ).toBe(401);
  const resource = await f.req("/.well-known/oauth-protected-resource/mcp");
  expect(resource.status).toBe(200);
  expect(await resource.json()).toMatchObject({
    resource: f.base + "/mcp",
    authorization_servers: [f.base + "/"],
  });
  const as = await f.req("/.well-known/oauth-authorization-server");
  expect(as.status).toBe(200);
  expect(await as.json()).toMatchObject({
    code_challenge_methods_supported: ["S256"],
    registration_endpoint: f.base + "/register",
    authorization_endpoint: f.base + "/authorize",
    token_endpoint: f.base + "/token",
    client_id_metadata_document_supported: true,
  });
});

test("authorization requires S256 and registered redirect", async () => {
  const h = await f.human(10),
    id = await f.register();
  for (const overrides of [
    { code_challenge: null },
    { code_challenge_method: "plain" },
  ] as Record<string, string | null>[]) {
    const response = await f.authorize(id, h, overrides);
    if (response.status === 302 || response.status === 303) {
      const location = new URL(response.headers.get("location")!);
      expect(location.searchParams.get("error")).toBeTruthy();
      expect(location.searchParams.has("code")).toBe(false);
    } else expect(response.status).toBe(400);
  }
  expect(
    (await f.authorize(id, h, { redirect_uri: "https://example.com/other" }))
      .status,
  ).toBe(400);
});

test("codes are bound to verifier, client and redirect, and are single-use", async () => {
  const h = await f.human(11),
    x = await f.register("X"),
    y = await f.register("Y");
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
  const h = await f.human(12),
    client = await f.register();
  const id = await f.consentId(client, h);
  expect(
    (await f.form(h, "/consent", { id, decision: "approve" }, false)).status,
  ).toBe(403);
  expect(
    (
      await f.form(
        h,
        "/consent",
        { id, decision: "approve" },
        true,
        "https://evil.example",
      )
    ).status,
  ).toBe(403);
  const denied = await f.form(h, "/consent", { id, decision: "deny" });
  expect(denied.status).toBe(303);
  const url = new URL(denied.headers.get("location")!);
  expect(url.searchParams.get("error")).toBe("access_denied");
  expect(url.searchParams.get("state")).toBe("client-state");
  expect(url.searchParams.has("code")).toBe(false);
  expect((await f.board(h)).bots).toEqual([]);
});

test("refresh rotates, expired access is rejected, removal revokes access and refresh", async () => {
  const h = await f.human(13),
    bot = await f.bot(h);
  const access = (token: string) =>
    f.req("/mcp", { headers: { authorization: "Bearer " + token } });
  const r = await f.refresh(bot.client_id, bot.tokens.refresh_token);
  expect(r.status).toBe(200);
  const fresh = await r.json();
  expect(fresh.refresh_token).not.toBe(bot.tokens.refresh_token);
  expect(fresh.access_token).not.toBe(bot.tokens.access_token);
  expect((await access(fresh.access_token)).status).not.toBe(401);
  expect((await access(bot.tokens.access_token)).status).not.toBe(401);
  expect(
    (
      await f.pool.query(
        "UPDATE oauth_tokens SET expires_at=now()-interval '1 minute' WHERE hash=$1",
        [hash(bot.tokens.access_token)],
      )
    ).rowCount,
  ).toBe(1);
  expect((await access(bot.tokens.access_token)).status).toBe(401);
  expect(
    (await f.refresh(bot.client_id, bot.tokens.refresh_token)).status,
  ).toBe(400);
  expect((await access(fresh.access_token)).status).toBe(401);
  expect((await f.api(h, "/bots/" + bot.id, {}, "POST")).status).toBe(200);
  expect((await access(fresh.access_token)).status).toBe(401);
  expect((await f.refresh(bot.client_id, fresh.refresh_token)).status).toBe(
    400,
  );
  expect((await f.board(h)).bots).toEqual([]);
});

test("grant expiry and revocation serialize with rotation", async () => {
  const h = await f.human(14),
    b = await f.bot(h);
  const row = (
    await f.pool.query(
      "SELECT grant_id,grant_expires_at FROM oauth_tokens WHERE hash=$1",
      [hash(b.tokens.refresh_token)],
    )
  ).rows[0];
  expect(row.grant_expires_at.getTime() - Date.now()).toBeGreaterThan(
    89 * 86400000,
  );
  const next = await f.refresh(b.client_id, b.tokens.refresh_token);
  expect(next.status).toBe(200);
  const fresh = await next.json();
  expect(
    (
      await f.pool.query(
        "SELECT used,grant_id FROM oauth_tokens WHERE hash=$1",
        [hash(b.tokens.refresh_token)],
      )
    ).rows[0],
  ).toMatchObject({ used: true, grant_id: row.grant_id });
  const revoke = () =>
    f.req("/revoke", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: b.client_id,
        token: b.tokens.refresh_token,
      }),
    });
  await Promise.all([revoke(), f.refresh(b.client_id, fresh.refresh_token)]);
  expect(
    (
      await f.pool.query("SELECT * FROM oauth_tokens WHERE grant_id=$1", [
        row.grant_id,
      ])
    ).rowCount,
  ).toBe(0);
  const c = await f.code(b.client_id, h);
  const t = await (await f.exchange(b.client_id, c)).json();
  await f.pool.query(
    "UPDATE oauth_tokens SET grant_expires_at=now()-interval '1 second' WHERE bot_id=$1",
    [b.id],
  );
  expect((await f.refresh(b.client_id, t.refresh_token)).status).toBe(400);
});

test("DCR limits, secret hashing, consent identity and SDK rate limits", async () => {
  const register = (body: unknown) =>
    f.req("/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  for (const body of [
    { redirect_uris: Array(6).fill(redirect) },
    { redirect_uris: [redirect + "x".repeat(2000)] },
    { redirect_uris: [redirect], client_name: "x".repeat(101) },
  ])
    expect((await register(body)).status).toBe(400);
  const r = await register({
    redirect_uris: [redirect],
    client_name: " Secret bot ",
    token_endpoint_auth_method: "client_secret_post",
    logo_uri: "https://example.com/logo",
  });
  expect(r.status).toBe(201);
  expect(r.headers.get("ratelimit-limit")).toBeTruthy();
  const c = await r.json();
  const stored = (
    await f.pool.query(
      "SELECT metadata FROM oauth_clients WHERE client_id=$1",
      [c.client_id],
    )
  ).rows[0].metadata;
  expect(stored.client_secret).toBe(hash(c.client_secret));
  expect(stored.logo_uri).toBeUndefined();
  const h = await f.human(15);
  const consent = await f.authorize(c.client_id, h);
  expect(consent.headers.get("ratelimit-limit")).toBeTruthy();
  expect(consent.headers.get("content-security-policy")).toContain(
    "form-action 'self' https://example.com;",
  );
  const consentHtml = await consent.text();
  expect(consentHtml).toContain("It can read and update your board cards.");
  expect(consentHtml).toContain("Client id: registered dynamically, unverified");
  const code = await f.code(c.client_id, h);
  expect(
    (await f.exchange(c.client_id, code, { client_secret: "wrong" })).status,
  ).toBe(400);
  const exchanged = await f.exchange(c.client_id, code, {
    client_secret: c.client_secret,
  });
  expect(exchanged.status).toBe(200);
  expect(exchanged.headers.get("ratelimit-limit")).toBeTruthy();
  const tokens = await exchanged.json();
  const revoked = await f.req("/revoke", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: c.client_id,
      client_secret: c.client_secret,
      token: tokens.refresh_token,
    }),
  });
  expect(revoked.status).toBe(200);
  expect(revoked.headers.get("ratelimit-limit")).toBeTruthy();
});

test("MCP rejects foreign origins and hosts before authentication", async () => {
  expect((await f.req("/mcp", { headers: { origin: "https://other.example" } })).status).toBe(403);
  const hostStatus = await new Promise<number | undefined>((resolve, reject) => {
    get(f.base + "/mcp", { headers: { host: "other.example" } }, r => {
      r.resume(); resolve(r.statusCode);
    }).on("error", reject);
  });
  expect(hostStatus).toBe(403);
  expect((await f.req("/mcp", { headers: { origin: f.base } })).status).toBe(401);
});

test("consent rows are bounded per workspace", async () => {
  const h = await f.human(16);
  const client = await f.register();
  const first = await f.consentId(client, h);
  const w = (await f.pool.query("SELECT workspace_id FROM consents WHERE hash=$1", [hash(first)])).rows[0].workspace_id;
  await f.pool.query("UPDATE consents SET expires_at=now()-interval '1 second' WHERE hash=$1", [hash(first)]);
  const oldest = await f.consentId(client, h);
  for (let i = 0; i < 20; i++) await f.consentId(client, h);
  const rows = (await f.pool.query("SELECT hash FROM consents WHERE workspace_id=$1", [w])).rows;
  expect(rows).toHaveLength(20);
  expect(rows.map(r => r.hash)).not.toContain(hash(first));
  expect(rows.map(r => r.hash)).not.toContain(hash(oldest));
});

test("Cursor-like DCR consent survives double submit and reload without issuing another code", async () => {
  const h = await f.human(60);
  const uri = "https://www.cursor.com/callback?source=mcp";
  const client = await f.register("Cursor", uri);
  for (const redirect_uri of [uri + "/", uri.replace("?source=mcp", ""), uri.replace("callback", "callback/")]) {
    const invalid = await f.authorize(client, h, { redirect_uri });
    expect(invalid.status).toBe(400);
    expect(await invalid.text()).toContain("Try connecting again from your bot.");
  }
  const open = () => f.authorize(client, h, { redirect_uri: uri });
  const first = await open();
  expect(first.status).toBe(200);
  expect(first.headers.get("content-security-policy")).toContain("form-action 'self' https://www.cursor.com;");
  const html = await first.text();
  expect(html).toContain("Connect Cursor to your Sima board?");
  const id = html.match(/name="id" value="([^"]+)"/)![1];
  const reloaded = await open();
  expect(reloaded.status).toBe(200);
  const reloadId = (await reloaded.text()).match(/name="id" value="([^"]+)"/)![1];
  const approve = (id: string) => f.form(h, "/consent", { id, decision: "approve" });
  const responses = await Promise.all(Array.from({ length: 4 }, () => approve(reloadId)));
  expect(responses.map(r => r.status).sort()).toEqual([200, 200, 200, 303]);
  for (const response of responses.filter(r => r.status === 200))
    expect(await response.text()).toContain("Connection already approved");
  const codes = await f.pool.query(
    "SELECT count(*) FROM oauth_codes c JOIN bots b ON b.workspace_id=c.workspace_id AND b.id=c.bot_id WHERE b.client_id=$1",
    [client],
  );
  expect(codes.rows[0].count).toBe("1");
  const callback = new URL(responses.find(r => r.status === 303)!.headers.get("location")!);
  expect(callback.origin).toBe("https://www.cursor.com");
  expect(callback.searchParams.get("source")).toBe("mcp");
  expect(callback.searchParams.get("state")).toBe("client-state");
  expect((await approve(reloadId)).status).toBe(200);
  expect((await f.exchange(client, callback.searchParams.get("code")!, { redirect_uri: uri })).status).toBe(200);
  expect((await approve(reloadId)).status).toBe(200);
  expect(id === reloadId).toBe(false);
  for (const exactUri of ["https://www.cursor.com/callback", "https://www.cursor.com/callback/"]) {
    const exactClient = await f.register("Cursor", exactUri);
    const exact = await f.authorize(exactClient, h, { redirect_uri: exactUri });
    expect(exact.status).toBe(200);
    const exactId = (await exact.text()).match(/name="id" value="([^"]+)"/)![1];
    const approved = await approve(exactId);
    expect(approved.status).toBe(303);
    const location = new URL(approved.headers.get("location")!);
    expect(location.pathname).toBe(new URL(exactUri).pathname);
  }
});

test("consent failures are friendly and log only safe reason and request id", async () => {
  const h = await f.human(61);
  const id = await f.consentId(await f.register(), h);
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const response = await f.form(h, "/consent", { id, decision: "invalid-private-value" });
    expect(response.status).toBe(400);
    expect(response.headers.get("content-type")).toContain("text/html");
    expect(await response.text()).toContain("Try connecting again from your bot.");
    expect(log).toHaveBeenCalledTimes(1);
    const entry = JSON.parse(log.mock.calls[0][0]);
    expect(entry).toMatchObject({ route: "/consent", status: 400, reason: "bad_decision", request_id: expect.any(String) });
    for (const secret of [id, h.csrf, h.cookie, "invalid-private-value"])
      expect(String(log.mock.calls[0][0]).includes(secret)).toBe(false);
    const forbidden = await f.form(h, "/consent", { id, decision: "approve" }, false);
    expect(forbidden.status).toBe(403);
    expect(await forbidden.text()).toContain("Try connecting again from your bot.");
  } finally { log.mockRestore(); }
});
