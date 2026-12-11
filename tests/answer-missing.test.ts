import { randomUUID } from "node:crypto";
import { beforeAll, expect, test } from "vitest";
import { call, fixture, question, type Human } from "./helpers.js";

const f = fixture();
const htmlAccept = "text/html,application/xhtml+xml";
const answerPath = (id: string) => "/api/questions/" + id + "/answer";
const missing = randomUUID();
let h: Human;
let open: string;
let closed: string;
let answered: string;
let foreign: string;

beforeAll(async () => {
  h = await f.human(1);
  const { client } = await f.bot(h);
  const workstream = (await call(client, "start_workstream", { subject: "Work" })).result.id;
  const ask = async () => (await call(client, "ask", question(workstream))).result.id;

  closed = await ask();
  await call(client, "set_status", { workstream_id: workstream, status: "progress" });
  answered = await ask();
  const answer = await f.api(h, "/questions/" + answered + "/answer", { answer: "yes" });
  expect(answer.status).toBe(200);
  expect(await answer.json()).toEqual({ ok: true });
  open = await ask();
  expect((await call(client, "ask", { ...question(workstream), question: "Still proceeding?" })).result.id).toBe(open);

  const other = await f.bot(await f.human(2));
  const otherWorkstream = (await call(other.client, "start_workstream", { subject: "Other work" })).result.id;
  foreign = (await call(other.client, "ask", question(otherWorkstream))).result.id;
});

async function expectRedirect(response: Response, location: string) {
  expect(response.status).toBe(303);
  expect(response.headers.get("location")).toBe(location);
  expect(response.headers.get("content-type") ?? "").not.toContain("application/json");
}

async function postForm(id: string, accept: string) {
  return f.req(answerPath(id), {
    method: "POST",
    headers: { cookie: h.cookie, origin: f.base, accept },
    body: new URLSearchParams({ csrf: h.csrf, answer: "yes" }),
  });
}

test("browser GET redirects to the board with the question's workspace-scoped state", async () => {
  for (const [id, reason] of [
    [open, ""], [closed, "closed"], [answered, "answered"],
    [missing, "missing"], ["invalid", "missing"], [foreign, "missing"],
  ]) {
    await expectRedirect(await f.req(answerPath(id), {
      headers: { cookie: h.cookie, accept: htmlAccept },
    }), reason ? "/?answer=" + reason : "/");
  }
});

test("non-browser GET falls through to the default 404 body", async () => {
  const headers = { cookie: h.cookie, accept: "application/json" };
  const unknownPath = "/api/unknown";
  const baseline = await f.req(unknownPath, { headers });
  const response = await f.req(answerPath(open), { headers });
  expect(response.status).toBe(404);
  expect(response.headers.get("content-type")).toBe(baseline.headers.get("content-type"));
  expect(await response.text()).toBe((await baseline.text()).replace(unknownPath, answerPath(open)));
});

test("failed answer POSTs report the reason only for browser navigation and board fetch", async () => {
  for (const [id, reason] of [
    [closed, "closed"], [answered, "answered"], [missing, "missing"], [foreign, "missing"],
  ]) {
    await expectRedirect(await postForm(id, htmlAccept), "/?answer=" + reason);

    const boardFetch = await postForm(id, "application/json");
    expect(boardFetch.status).toBe(404);
    expect(await boardFetch.json()).toEqual({ error: "not found", reason });

    const form = await f.form(h, answerPath(id), { answer: "yes" });
    const api = await f.api(h, "/questions/" + id + "/answer", { answer: "yes" });
    for (const response of [form, api]) {
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: "not found" });
    }
  }

  await expectRedirect(await postForm("invalid", htmlAccept), "/?answer=missing");
  expect((await postForm("invalid", "application/json")).status).toBe(400);
  expect((await f.api(h, "/questions/invalid/answer", { answer: "yes" })).status).toBe(400);
  expect((await f.api(h, "/questions/" + open + "/answer", { answer: "" })).status).toBe(400);
  await expectRedirect(await postForm(open, "application/json"), "/");
});

test("the board has a dismissible warning outside the live refresh area", async () => {
  const response = await f.req("/?answer=closed", { headers: { cookie: h.cookie } });
  expect(response.status).toBe(200);
  expect(await response.text()).toMatch(
    /<\/header><div id="answer-banner" class="answer-banner" role="alert" hidden>.*aria-label="Dismiss".*<\/div><main class="board-columns"/,
  );
  const script = await (await f.req("/refresh.js")).text();
  for (const text of [
    "This question is closed. The bot moved on or asked a newer question.",
    "You already answered this question.",
    "We cannot find this question. It may have been removed.",
    "history.replaceState",
    "banner.hidden = true",
  ]) {
    expect(script).toContain(text);
  }
});
