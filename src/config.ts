import { z } from "zod";
export const pushKeySchema = z.string().refine(value => {
  const key = Buffer.from(value, "base64");
  return key.length === 32 && key.toString("base64") === value;
}, "Expected a base64-encoded 32-byte key");

export const configSchema = z.object({
  DATABASE_URL: z.string().min(1),
  DATABASE_SSL: z.enum(["verify-full", "disable"]).optional(),
  PUBLIC_URL: z
    .url()
    .refine((v) => {
      const u = URL.parse(v);
      if (!u) return false;
      return (
        (u.protocol === "https:" ||
          (u.protocol === "http:" &&
            ["localhost", "127.0.0.1"].includes(u.hostname))) &&
        !u.username &&
        !u.password &&
        !u.search &&
        !u.hash &&
        u.pathname === "/"
      );
    }, "Expected a public base URL")
    .transform((v) => new URL(v).origin),
  GITHUB_CLIENT_ID: z.string().min(1),
  GITHUB_CLIENT_SECRET: z.string().min(1),
  SIMA_COOKIE_KEY: z.string().refine((value) => {
    const decoded = Buffer.from(value, "base64");
    return (
      decoded.toString("base64") === value &&
      decoded.length >= 32 &&
      new Set(value).size >= 16
    );
  }, "Expected a strong base64 key"),
  SIMA_PUSH_KEY: z.preprocess(value => value === "" ? undefined : value, pushKeySchema.optional()),
  PORT: z.coerce.number().int().min(1).max(65535).default(8080),
});
export type Config = z.infer<typeof configSchema>;
