import { beforeEach, expect, test, vi } from "vitest";
import { EventEmitter } from "node:events";
import { metadata } from "../src/cimd.js";

const mocks = vi.hoisted(() => ({ lookup: vi.fn(), get: vi.fn() }));
vi.mock("node:dns/promises", () => ({ lookup: mocks.lookup }));
vi.mock("node:https", () => ({ default: { get: mocks.get } }));
const id = "https://client.example/metadata";
const doc = { client_id: id, redirect_uris: ["https://client.example/callback"], token_endpoint_auth_method: "none" };

beforeEach(() => {
  vi.resetAllMocks();
  mocks.lookup.mockResolvedValue([{ address: "8.8.8.8", family: 4 }]);
});
function serve(body: string) {
  mocks.get.mockImplementation((_url, _options, callback) => {
    const req = new EventEmitter() as EventEmitter & { destroy: (err: Error) => void };
    req.destroy = (err) => { req.emit("error", err); };
    const res = Object.assign(new EventEmitter(), { statusCode: 200 });
    queueMicrotask(() => {
      callback(res);
      res.emit("data", Buffer.from(body));
      res.emit("end");
    });
    return req;
  });
}

test("rejects HTTP client metadata URLs before DNS or network access", async () => {
  expect(await metadata("http://client.example/metadata")).toBeUndefined();
  expect(mocks.lookup).not.toHaveBeenCalled();
  expect(mocks.get).not.toHaveBeenCalled();
});

test.each(["127.0.0.1", "10.0.0.1", "192.168.1.1", "::1", "169.254.169.254"])("rejects non-public DNS address %s", async (address) => {
  mocks.lookup.mockResolvedValue([{ address, family: address.includes(":") ? 6 : 4 }]);
  expect(await metadata(id)).toBeUndefined();
  expect(mocks.get).not.toHaveBeenCalled();
});

test("accepts a matching public HTTPS metadata document", async () => {
  serve(JSON.stringify(doc));
  expect(await metadata(id)).toMatchObject(doc);
  expect(mocks.get).toHaveBeenCalledOnce();
});

test("rejects mismatched client_id", async () => {
  serve(JSON.stringify({ ...doc, client_id: "https://other.example/metadata" }));
  expect(await metadata(id)).toBeUndefined();
  expect(mocks.get).toHaveBeenCalledOnce();
});

test("rejects oversized metadata", async () => {
  serve(JSON.stringify({ ...doc, client_name: "x".repeat(65536) }));
  expect(await metadata(id)).toBeUndefined();
  expect(mocks.get).toHaveBeenCalledOnce();
});
