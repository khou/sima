import { z } from "zod";
import type { DB } from "./db.js";
import { stalePredicate } from "./stale.js";

export class EventError extends Error {
  constructor(readonly code: number, message: string, readonly data?: Record<string, unknown>) {
    super(message);
  }
}

const names = {
  "card.answered": "The board owner answered a question or decided an item.",
  "card.context_requested": "The board owner asked for more context.",
  "card.message_added": "The board owner sent a follow-up note. Call check_answers to read it.",
  "card.task_assigned": "The board owner assigned a new task. Call check_answers for details.",
  "card.status_requested": "The board owner requested a status update.",
  "card.stale": "A card in progress had no update for 30 minutes.",
};

// Strict, flat fields in canonical key order, also used for subscription identity.
export const filters = z.strictObject({
  owner: z.string().min(1).max(100).regex(/^[^\s\0](?:[^\0]*[^\s\0])?$/).refine(s => !/\p{Surrogate}/u.test(s))
    .describe("Exact bot name on this connection. Omit for unnamed cards only.").optional(),
  workstream_id: z.uuid().describe("Limit events to this workstream or item ID.").optional(),
});
const payload = z.strictObject({
  workspace_id: z.uuid(), card_id: z.uuid(), kind: z.enum(["workstream", "item"]),
  title: z.string(), owner: z.string(), status: z.enum(["progress", "input", "review", "done"]), at: z.iso.datetime(),
});
export const catalog = Object.entries(names).map(([name, description]) => ({
  name, description,
  inputSchema: z.toJSONSchema(filters), payloadSchema: z.toJSONSchema(payload),
}));

export type Scope = { workspace_id: string; bot_id: string };
export type Selection = Scope & { name: string; arguments: z.infer<typeof filters> };

export function cursor(position: string) {
  return Buffer.from("v1:" + position).toString("base64url");
}

export function position(value?: string | null) {
  if (value == null) return null;
  const n = Buffer.from(value, "base64url").toString().slice(3);
  if (!/^(0|[1-9][0-9]{0,17})$/.test(n) || cursor(n) !== value)
    throw new EventError(-32602, "InvalidParams");
  return n;
}

type Row = {
  position: string; event_id: string; name: string; occurred_at: Date;
  card_id: string; kind: string; title: string; owner: string; status: string;
};

// Read the high-water mark and its events in one snapshot. Even an empty
// filtered page advances, but a partial page stops at the last returned row.
export async function readEvents(db: DB, selection: Selection, after: string | null, limit: number,
  maxAgeMs?: number, accessHash?: string) {
  const { workspace_id, bot_id, name, arguments: args } = selection;
  const { rows } = await db.query<Row & { head: string; start: string; discarded: string; grant_id: string | null }>(
    `WITH bounds AS (
       SELECT t.grant_id,coalesce(h.position,0) AS head,coalesce(h.discarded,0) AS discarded,
         greatest(coalesce($3::bigint,h.position,0),h.discarded,
           CASE WHEN $3 IS NOT NULL AND $4::bigint IS NOT NULL THEN
             (SELECT max(position) FROM mcp_events WHERE workspace_id=$1 AND bot_id=$2
              AND position>$3 AND statement_timestamp()-occurred_at>$4*interval '1 millisecond')
           END) AS start
       FROM bots b LEFT JOIN mcp_event_heads h ON h.workspace_id=b.workspace_id AND h.bot_id=b.id
       LEFT JOIN oauth_tokens t ON t.hash=$9 AND t.kind='access' AND t.workspace_id=b.workspace_id AND t.bot_id=b.id
       WHERE b.workspace_id=$1 AND b.id=$2 AND NOT b.removed
         AND ($9::text IS NULL OR (t.expires_at>clock_timestamp() AND t.grant_expires_at>clock_timestamp()))
     )
     SELECT bounds.*,e.* FROM bounds LEFT JOIN LATERAL (
       SELECT * FROM mcp_events WHERE workspace_id=$1 AND bot_id=$2 AND position>bounds.start AND name=$5
         AND status=ANY($10::text[])
         AND (CASE WHEN $6::text IS NULL THEN unnamed ELSE owner=$6 END)
         AND ($7::uuid IS NULL OR card_id=$7)
       ORDER BY position LIMIT $8
     ) e ON true ORDER BY e.position`,
    [workspace_id, bot_id, after, maxAgeMs,
      name, args.owner, args.workstream_id, limit + 1, accessHash, payload.shape.status.options],
  );
  if (!rows.length) throw new EventError(-32024, "Forbidden", { reason: "Access revoked" });
  const { head, start, discarded } = rows[0];
  if (BigInt(start) > BigInt(head)) throw new EventError(-32602, "InvalidParams");
  const hasMore = rows.length > limit;
  const events = rows[0].position == null ? [] : rows.slice(0, limit).map(row => ({
    position: row.position,
    occurrence: {
      eventId: row.event_id, name, timestamp: row.occurred_at.toISOString(),
      data: {
        workspace_id, card_id: row.card_id, kind: row.kind === "item" ? "item" : "workstream",
        title: row.title, owner: row.owner, status: row.status, at: row.occurred_at.toISOString(),
      },
    },
  }));
  return { events, hasMore, start, discarded, grantId: rows[0].grant_id,
    next: hasMore ? events.at(-1)!.position : head, truncated: after !== null && start !== after };
}

export async function recordStale(db: DB) {
  // Claim each revision independently of Grok delivery and its retry state.
  const batchSize = 100;
  const { rowCount } = await db.query(
    `WITH stale AS (
       SELECT c.id FROM cards c JOIN bots b ON b.id=c.bot_id AND b.workspace_id=c.workspace_id
       WHERE c.kind='thread' AND NOT b.removed AND ${stalePredicate}
         AND c.last_stale_event_for IS DISTINCT FROM c.updated_at
       ORDER BY c.updated_at,c.id LIMIT $1 FOR UPDATE OF c SKIP LOCKED
     ), claimed AS (
       UPDATE cards c SET last_stale_event_for=c.updated_at FROM stale WHERE c.id=stale.id RETURNING c AS card
     )
     SELECT record_mcp_event(card,'card.stale') FROM claimed ORDER BY (card).bot_id,(card).id`, [batchSize],
  );
  return rowCount === batchSize;
}
