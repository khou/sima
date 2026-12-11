import { EventEmitter } from "node:events";
import { beforeEach, expect, test, vi } from "vitest";
import { consentCallback, fixture } from "./helpers.js";
import { redirectRegistered } from "../src/cimd.js";

const mocks = vi.hoisted(() => ({ lookup: vi.fn(), get: vi.fn() }));
vi.mock("node:dns/promises", () => ({ lookup: mocks.lookup }));
vi.mock("node:https", () => ({ default: { get: mocks.get } }));

// The document ChatGPT's Codex publishes (fetched Dec 10, 2026), reduced to its fields.
const codex = "https://chatgpt.com/oauth/codex/client.json";
const doc = {
  client_id: codex, client_uri: "https://chatgpt.com/codex", application_type: "native",
  redirect_uris: ["http://127.0.0.1/callback", "http://localhost/callback"],
  token_endpoint_auth_method: "none", token_endpoint_auth_methods_supported: ["none"],
  grant_types: ["authorization_code", "refresh_token"], response_types: ["code"],
  client_name: "Codex", logo_uri: "https://persistent.oaistatic.com/sonic/misc/openai-logo.png",
};
const f = fixture();

beforeEach(() => {
  vi.resetAllMocks();
  mocks.lookup.mockResolvedValue([{ address: "8.8.8.8", family: 4 }]);
  mocks.get.mockImplementation((url: URL, _options, callback) => {
    const req = Object.assign(new EventEmitter(), { destroy(err: Error) { req.emit("error", err); } });
    const res = Object.assign(new EventEmitter(), {
      statusCode: 200, headers: { "content-type": "application/json" }, destroy() {},
    });
    queueMicrotask(() => {
      callback(res);
      res.emit("data", Buffer.from(JSON.stringify(url.href === codex ? doc : {})));
      res.emit("end");
    });
    return req;
  });
});

test("a URL client_id with a loopback redirect on a random port completes OAuth", async () => {
  const h = await f.human(70);
  for (const redirect_uri of ["http://127.0.0.1:43817/callback", "http://127.0.0.1/callback", "http://localhost:51234/callback"]) {
    const page = await f.authorize(codex, h, { redirect_uri });
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain("Connect Codex to your sima board?");
    const id = html.match(/name="id" value="([^"]+)"/)![1];
    const callback = await consentCallback(await f.form(h, "/consent", { id, decision: "approve" }));
    expect(callback.origin + callback.pathname).toBe(new URL(redirect_uri).origin + "/callback");
    expect(callback.searchParams.get("state")).toBe("client-state");
    expect(callback.searchParams.get("iss")).toBe(f.base + "/");
    const exchanged = await f.exchange(codex, callback.searchParams.get("code")!, { redirect_uri });
    expect(exchanged.status).toBe(200);
    expect((await exchanged.json()).access_token).toBeTruthy();
  }
});

test("the loopback port is the only part that may differ", async () => {
  const h = await f.human(71);
  for (const redirect_uri of [
    "http://127.0.0.1:43817/other", "http://127.0.0.1:43817/callback?x=1", "http://localhost.evil.example:43817/callback",
    "http://[::1]:43817/callback", "https://127.0.0.1:43817/callback", "http://user@127.0.0.1:43817/callback",
    "http://127.0.0.1:43817/callback#frag", "http://localhost:43817/callback/",
  ]) expect((await f.authorize(codex, h, { redirect_uri })).status, redirect_uri).toBe(400);
});

test("registered ports and non-loopback URIs still need an exact match", () => {
  expect(redirectRegistered("http://127.0.0.1:2/cb", ["http://127.0.0.1:1/cb"])).toBe(false);
  expect(redirectRegistered("http://127.0.0.1:1/cb", ["http://127.0.0.1:1/cb"])).toBe(true);
  expect(redirectRegistered("https://example.com:8443/cb", ["https://example.com/cb"])).toBe(false);
  expect(redirectRegistered("http://example.com:8080/cb", ["http://example.com/cb"])).toBe(false);
  expect(redirectRegistered("http://127.0.0.1:9/cb", ["http://127.0.0.1/cb"])).toBe(true);
  expect(redirectRegistered("http://localhost:9/cb", ["http://127.0.0.1/cb"])).toBe(false);
});
