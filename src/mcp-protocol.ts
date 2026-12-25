import type { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import {
  type ClientCapabilities, ClientCapabilitiesSchema, ImplementationSchema, isJSONRPCRequest, LoggingLevelSchema, SUPPORTED_PROTOCOL_VERSIONS,
} from "@modelcontextprotocol/sdk/types.js";
import type { Request, Response } from "express";

const version = "2026-07-28";
const supportedVersions = [version, ...SUPPORTED_PROTOCOL_VERSIONS];
const versionKey = "io.modelcontextprotocol/protocolVersion";
const clientKey = "io.modelcontextprotocol/clientCapabilities";
const cacheFields = { ttlMs: 0, cacheScope: "private" };
const cacheableMethods = ["tools/list", "resources/list", "resources/templates/list", "resources/read", "prompts/list"];
export const serverInfo = { name: "sima", version: "1.0.0" };
export const capabilities = {
  tools: {}, prompts: {}, resources: {},
  extensions: { "io.modelcontextprotocol/events": {} },
  events: {},
};
export const eventMethods = ["events/list", "events/poll", "events/stream", "events/subscribe", "events/unsubscribe"];

export function completeResult(result: Record<string, unknown>) {
  return {
    ...result, resultType: "complete",
    _meta: { ...result._meta as object, "io.modelcontextprotocol/serverInfo": serverInfo },
  };
}

export function isModern(req: Request) {
  const header = req.get("MCP-Protocol-Version");
  const meta = req.body?.params?._meta;
  return req.body?.method === "server/discover" || meta?.[versionKey] !== undefined || meta?.[clientKey] !== undefined ||
    (header !== undefined && !SUPPORTED_PROTOCOL_VERSIONS.includes(header) && req.body?.method !== "initialize");
}

function matchesName(header: string | undefined, name: unknown) {
  if (typeof name !== "string" || header === undefined) return false;
  if (header.startsWith("=?base64?") && header.endsWith("?="))
    return header === "=?base64?" + Buffer.from(name).toString("base64") + "?=";
  return /^[\x20-\x7e]*$/.test(header) && header === name;
}

// The SDK handles legacy traffic. Check the single-request envelope before
// dispatching any new method or passing a modern tool call to that same SDK.
export function validateRequest(req: Request, res: Response) {
  const id = req.body?.id;
  function reject(status: number, code: number, message: string, data?: object) {
    res.status(status).json({
      jsonrpc: "2.0", id: typeof id === "string" || Number.isSafeInteger(id) ? id : null,
      error: { code, message, data },
    });
    return false;
  }
  if (req.method !== "POST") {
    res.set("Allow", "POST");
    return reject(405, -32000, "Method not allowed");
  }
  if (!req.is("application/json")) return reject(415, -32000, "Expected application/json");
  const accepts = req.accepts();
  if (!accepts.includes("application/json") || !accepts.includes("text/event-stream"))
    return reject(406, -32000, "Expected application/json and text/event-stream");
  if (!isJSONRPCRequest(req.body)) return reject(400, -32600, "Invalid request");
  const { method, params } = req.body;
  const methodHeader = req.get("Mcp-Method");
  const name = req.get("Mcp-Name");
  if (!isModern(req)) {
    if ((methodHeader !== undefined && methodHeader !== method) || (name !== undefined && !matchesName(name, params?.name)))
      return reject(400, -32020, "HeaderMismatch");
    return true;
  }

  const requested = params?._meta?.[versionKey];
  const client = params?._meta?.[clientKey];
  if (typeof requested !== "string" || !ClientCapabilitiesSchema.safeParse(client).success)
    return reject(400, -32602, "Expected protocol version and client capabilities in _meta");
  // The SDK accepts arrays as objects and skips some keys when parsing records.
  const { extensions, experimental, sampling, elicitation, tasks } = client as ClientCapabilities;
  const settings = [
    ...Object.values(extensions ?? {}), ...Object.values(experimental ?? {}),
    sampling?.context, sampling?.tools, elicitation?.url, tasks?.list, tasks?.cancel,
    tasks?.requests?.sampling?.createMessage, tasks?.requests?.elicitation?.create,
  ];
  if (settings.some(v => v !== undefined && (!v || typeof v !== "object" || Array.isArray(v))))
    return reject(400, -32602, "Expected objects for capability settings in _meta");
  const clientInfo = params?._meta?.["io.modelcontextprotocol/clientInfo"];
  const logLevel = params?._meta?.["io.modelcontextprotocol/logLevel"];
  if (clientInfo !== undefined && !ImplementationSchema.safeParse(clientInfo).success)
    return reject(400, -32602, "Invalid clientInfo in _meta");
  if (logLevel !== undefined && !LoggingLevelSchema.safeParse(logLevel).success)
    return reject(400, -32602, "Invalid logLevel in _meta");
  const named = method === "tools/call" || method === "prompts/get" || method === "resources/read" ||
    (eventMethods.includes(method) && method !== "events/list");
  if (req.get("MCP-Protocol-Version") !== requested || methodHeader !== method ||
      (named ? !matchesName(name, method === "resources/read" ? params?.uri : params?.name) : name !== undefined))
    return reject(400, -32020, "HeaderMismatch");
  if (requested !== version)
    return reject(400, -32022, "Unsupported protocol version", { requested, supported: supportedVersions });
  return true;
}

export function discover(res: Response, id: string | number, instructions: string) {
  res.json({ jsonrpc: "2.0", id, result: completeResult({ supportedVersions, capabilities, instructions, ...cacheFields }) });
}

// Use the SDK's underlying web transport with the already authenticated,
// parsed request. Its legacy version check cannot negotiate per-request versions.
export async function handleModern(transport: WebStandardStreamableHTTPServerTransport, resource: URL, req: Request, res: Response) {
  const request = new globalThis.Request(resource, {
    method: "POST", headers: { Accept: "application/json, text/event-stream", "Content-Type": "application/json" },
  });
  const response = await transport.handleRequest(request, { parsedBody: req.body, authInfo: req.auth });
  const body = await response.json();
  if (body.result) {
    if (cacheableMethods.includes(req.body.method)) Object.assign(body.result, cacheFields);
    body.result = completeResult(body.result);
  }
  res.status(body.error?.code === -32601 ? 404 : response.status).json(body);
}
