import { randomUUID } from "node:crypto";
import type { Request, Response } from "express";

export function logFailure(err: unknown, status: number, req?: Request, res?: Response, route = "background", reason?: string) {
  const e = err instanceof Error ? err : new Error("Unknown error");
  const { code, syscall } = e as Error & { code?: unknown; syscall?: unknown };
  const pgCode = typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) && /[0-9]/.test(code);
  const pattern = !reason && typeof req?.route?.path === "string" ? req.route.path : route;
  const request_id = res?.locals.request_id ?? randomUUID();
  console.error(JSON.stringify({
    level: "error", request_id, method: req?.method ?? "JOB",
    route: pattern,
    status, ...(reason ? { reason } : {}), err_name: /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(e.name) ? e.name : "Error",
    ...(pgCode ? { pg_code: code } : {}),
    ...(!pgCode && typeof code === "string" && /^[A-Z][A-Z0-9_]{1,30}$/.test(code) ? { err_code: code } : {}),
    ...(typeof syscall === "string" && /^[a-zA-Z][a-zA-Z0-9_]{0,30}$/.test(syscall) ? { err_syscall: syscall } : {}),
  }));
  return request_id;
}

export function logInfo(event: string, fields: Record<string, unknown>, req?: Request, res?: Response) {
  console.log(JSON.stringify({
    level: "info", event, request_id: res?.locals.request_id ?? randomUUID(),
    route: req?.route?.path ?? req?.path ?? "background",
    status: res?.statusCode ?? 200, ...fields,
  }));
}
