import { randomUUID } from "node:crypto";
import type { Request, Response } from "express";

export function redact(message: string) {
  return message
    .replace(/\b(?:authorization|cookie|set-cookie):[^\r\n]*/gi, "[redacted header]")
    .replace(/postgres(?:ql)?:\/\/[^\s"'<>]+/gi, "[redacted database URL]")
    .replace(/\bBearer\s+[^\s,;"']+/gi, "Bearer [redacted]")
    .replace(/\b(?:code|state|token|client_secret|authorization|cookie)=([^\s&;"']*)/gi, "[redacted]")
    .replace(/\b[A-Za-z0-9_-]{40,}\b/g, "[redacted]")
    .replace(/"[^"\r\n]*"|'[^'\r\n]*'/g, "[redacted]")
    .replace(/https?:\/\/[^\s<>]+/gi, "[redacted URL]");
}
export function logFailure(err: unknown, status: number, req?: Request, res?: Response, route = "background") {
  const e = err instanceof Error ? err : new Error("Unknown error");
  const code = (e as Error & { code?: string }).code;
  const pattern = typeof req?.route?.path === "string" ? req.route.path : route;
  const request_id = res?.locals.request_id ?? randomUUID();
  console.error(JSON.stringify({
    level: "error", request_id, method: req?.method ?? "JOB",
    route: pattern,
    status, err_name: redact(e.name), err_message: status === 400 || status === 413 ? "Invalid request payload" : redact(e.message),
    ...(typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) ? { pg_code: code } : {}),
  }));
  return request_id;
}
