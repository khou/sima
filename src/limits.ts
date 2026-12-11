// Abuse limits. Each value has a default and can be overridden by an environment variable.
export type Limits = {
  /** Avatar rows per workspace (256 KiB each at most). */
  avatarsPerWorkspace: number;
  /** /mcp POST requests in flight (running or queued) per bot. */
  mcpInflightPerBot: number;
  /** /mcp POST requests in flight in this process. */
  mcpInflightTotal: number;
  /** /mcp requests per bot per minute. */
  mcpRequestsPerBotPerMinute: number;
  /** Live board streams per workspace. */
  streamsPerWorkspace: number;
  /** Live board streams in this process. */
  streamsTotal: number;
};
const fromEnv = (name: string, fallback: number) => {
  const value = Number(process.env[name]);
  return Number.isInteger(value) && value > 0 ? value : fallback;
};
export const defaultLimits = (): Limits => ({
  avatarsPerWorkspace: fromEnv("SIMA_MAX_AVATARS_PER_WORKSPACE", 50),
  mcpInflightPerBot: fromEnv("SIMA_MCP_INFLIGHT_PER_BOT", 5),
  mcpInflightTotal: fromEnv("SIMA_MCP_INFLIGHT_TOTAL", 50),
  mcpRequestsPerBotPerMinute: fromEnv("SIMA_MCP_REQUESTS_PER_BOT_PER_MINUTE", 120),
  streamsPerWorkspace: fromEnv("SIMA_STREAMS_PER_WORKSPACE", 10),
  streamsTotal: fromEnv("SIMA_STREAMS_TOTAL", 100),
});
