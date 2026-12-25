import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type pg from "pg";
import { hash, notifyBoard, token, tx, type DB } from "./db.js";
import { logInfo, logFailure } from "./log.js";
import { pushKeySchema } from "./config.js";
import { stalePredicate } from "./stale.js";

const prefix = "https://api2.cursor.sh/automations/webhook/";
const keyError = "Set SIMA_PUSH_KEY to a base64-encoded 32-byte key.";
export function pushKey() {
  const raw = pushKeySchema.safeParse(process.env.SIMA_PUSH_KEY);
  if (raw.success) return Buffer.from(raw.data, "base64");
}

function deliveryKey() {
  return process.env.SIMA_PUSH_DISABLED === "1" ? undefined : pushKey();
}

function validUrl(url: string) {
  return url.startsWith(prefix) && URL.parse(url)?.href === url &&
    /^[^/?#]+$/.test(url.slice(prefix.length)) && !/%2f/i.test(url);
}

export async function setWebhook(db: DB, workspace: string, base: string, url: string | null, owners?: string[]) {
  if (url === null) {
    await db.query("DELETE FROM push_webhooks WHERE workspace_id=$1", [workspace]);
    return { active: false, url: null, owners: [] };
  }
  if (!pushKey()) return keyError;
  if (!validUrl(url)) return "Use a Grok Bot routine URL that starts with " + prefix;
  if (!owners) return "Supply the Grok Bot names in owners.";
  const code = token();
  await db.query(
    `INSERT INTO push_webhooks(workspace_id,pending_url,pending_owners,code_hash,expires_at)
     VALUES($1,$2,$3,$4,now()+interval '10 minutes')
     ON CONFLICT(workspace_id) DO UPDATE SET pending_url=excluded.pending_url,
       pending_owners=excluded.pending_owners,code_hash=excluded.code_hash,expires_at=excluded.expires_at`,
    [workspace, url, [...new Set(owners)], hash(code)],
  );
  // Keep the secret out of curl's arguments and shell history.
  const command = `(set +x; printf '{"code":"${code}","secret":"%s"}' "$ROUTINE_WEBHOOK_SECRET_XXXX" | curl -fsS -X POST ${base}/push/register -H 'Content-Type: application/json' --data-binary @-)`;
  return { code, command };
}

export async function getWebhook(db: DB, workspace: string) {
  const { rows } = await db.query(
    "SELECT url,push_owners AS owners FROM push_webhooks WHERE workspace_id=$1 AND secret IS NOT NULL",
    [workspace],
  );
  return rows[0] ? { ...rows[0], active: !!deliveryKey() } : { active: false, url: null, owners: [] };
}

export async function setOwners(db: DB, workspace: string, owners: string[]) {
  const { rows } = await db.query(
    `UPDATE push_webhooks SET push_owners=$2 WHERE workspace_id=$1 AND secret IS NOT NULL
     RETURNING push_owners AS owners`,
    [workspace, [...new Set(owners)]],
  );
  return rows[0] ?? "Set up a push webhook first.";
}

export async function registerPush(db: DB, code: unknown, secret: unknown) {
  const key = pushKey();
  if (!key || typeof code !== "string" || typeof secret !== "string" || !/^[!-~]+$/.test(secret)) return false;
  const encrypted = encryptSecret(key, secret);
  const result = await db.query(
    `UPDATE push_webhooks SET url=pending_url,push_owners=pending_owners,secret=$2,
       pending_url=NULL,pending_owners=NULL,code_hash=NULL,expires_at=NULL
     WHERE code_hash=$1 AND expires_at>clock_timestamp()`,
    [hash(code), encrypted],
  );
  return result.rowCount === 1;
}

type Push = {
  workspace_id: string; card_id: string; title: string; owner: string;
  kind: string; url: string | null; secret: Buffer | null;
};

export function encryptSecret(key: Buffer, secret: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  return Buffer.concat([iv, cipher.update(secret), cipher.final(), cipher.getAuthTag()]);
}

export function decryptSecret(key: Buffer, secret: Buffer) {
  const decipher = createDecipheriv("aes-256-gcm", key, secret.subarray(0, 12));
  decipher.setAuthTag(secret.subarray(-16));
  return Buffer.concat([decipher.update(secret.subarray(12, -16)), decipher.final()]).toString();
}

function pushBearer(key: Buffer, { url, secret }: Push) {
  if (!url || !secret || !validUrl(url)) return;
  try {
    return decryptSecret(key, secret);
  } catch { return; }
}

function retryable(status: number) {
  return status === 408 || status === 429 || status >= 500;
}

type CardEvent = "answer" | "message" | "task_assigned";

async function deliver(event: CardEvent | "stale" | "status_request", row: Push, bearer: string | undefined) {
  const { workspace_id, card_id, owner, url } = row;
  const ownerInput = event === "message" || event === "task_assigned";
  const title = ownerInput ? "" : row.title;
  let status: number | null = null;
  let uncertain = false;
  const fields = { workspace_id, card_id, push_event: event };
  const hint = event === "status_request" ? "The board owner asked for a status update. Call update on this card with the current status and stage progress."
    : event === "stale" ? "Update the card or set its status."
    : ownerInput ? "Call check_answers with your name and read owner_messages and new_tasks."
    : row.kind === "item" ? "Call get_decisions with your name and act on the decision."
    : "Call check_answers with your name and act on the answer.";
  const body = JSON.stringify({ event, workspace_id, card_id, title, owner, at: new Date(), hint });
  if (url && bearer) {
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt) await delay(500 * attempt);
      try {
        const response = await fetch(url, {
          method: "POST", redirect: "error", signal: AbortSignal.timeout(10_000),
          headers: { Authorization: "Bearer " + bearer, "Content-Type": "application/json" },
          body,
        });
        void response.body?.cancel().catch(() => {});
        if (response.ok) {
          logInfo("push_sent", fields);
          return true;
        }
        status = response.status;
      } catch { status = null; }
      if (status !== null && !retryable(status)) {
        if (status < 400) uncertain = true;
        break;
      }
      uncertain = true;
    }
  }
  logInfo("push_failed", { ...fields, status });
  return event === "status_request" && uncertain ? "uncertain" : false;
}

const columns = `c.workspace_id,c.id AS card_id,c.subject AS title,c.kind,
  COALESCE(c.bot_name,b.name) AS owner,p.url,p.secret`;
const activeBot = "b.id=c.bot_id AND b.workspace_id=c.workspace_id AND NOT b.removed";
const relay = `p.workspace_id=c.workspace_id AND p.secret IS NOT NULL
  AND COALESCE(c.bot_name,b.name)=ANY(p.push_owners)`;
const eligible = `${activeBot} AND ${relay}`;
export const STATUS_COOLDOWN_SECONDS = 300;
export const STATUS_PENDING_SECONDS = 35;

export async function requestStatus(pool: pg.Pool, workspace: string, card: string) {
  const key = deliveryKey();
  // Serialize claims for this card, but release the lock before sending the push.
  // Give short replies during delivery. If the final write fails, the claim
  // itself still prevents another push for the full cooldown.
  const claim = await tx(pool, async db => {
    const { rows: [row] } = await db.query<Push & { emit_stale: boolean; pending: boolean | null; retry_after_seconds: number | null }>(
      `SELECT ${columns},${stalePredicate} AND c.last_stale_event_for IS DISTINCT FROM c.updated_at AS emit_stale,
         c.status_request_pending_at > clock_timestamp()-interval '${STATUS_PENDING_SECONDS} seconds' AS pending,
         ceil(extract(epoch FROM COALESCE(c.status_request_pending_at,c.status_requested_at)
           +interval '${STATUS_COOLDOWN_SECONDS} seconds'-clock_timestamp()))::int AS retry_after_seconds
       FROM cards c JOIN bots b ON ${activeBot} LEFT JOIN push_webhooks p ON ${relay}
       WHERE c.workspace_id=$1 AND c.id=$2 AND c.kind='thread' AND c.status IN ('progress','review')
       FOR UPDATE OF c`,
      [workspace, card],
    );
    if (!row) return;
    // The stale scan skips this locked revision, and the bot may update it immediately.
    if (row.emit_stale) await db.query(
      "UPDATE cards c SET last_stale_event_for=c.updated_at WHERE c.id=$1 RETURNING record_mcp_event(c,'card.stale')",
      [card],
    );
    if (row.pending) return { ok: true, result: "cooldown", retry_after_seconds: 3 };
    const { retry_after_seconds } = row;
    if (retry_after_seconds && retry_after_seconds > 0) return { ok: true, result: "cooldown", retry_after_seconds };
    // The card lock serializes clicks even when Grok has no webhook or allows a retry.
    await db.query(
      `SELECT record_mcp_event(c,'card.status_requested') FROM cards c
       WHERE c.workspace_id=$1 AND c.id=$2 AND NOT EXISTS (
         SELECT 1 FROM mcp_events WHERE card_id=c.id AND name='card.status_requested'
           AND occurred_at>statement_timestamp()-interval '${STATUS_COOLDOWN_SECONDS} seconds'
       )`, [workspace, card],
    );
    const bearer = key && pushBearer(key, row);
    if (!bearer) return { ok: true, result: "no_webhook" };
    const { rows: [stamp] } = await db.query(
      "UPDATE cards SET status_request_pending_at=clock_timestamp() WHERE id=$1 RETURNING status_request_pending_at::text AS claimed",
      [card],
    );
    return { row, bearer, claimed: stamp.claimed };
  });
  if (!claim || "result" in claim) return claim;
  const delivered = await deliver("status_request", claim.row, claim.bearer);
  const { rowCount } = await pool.query(
    `UPDATE cards SET status_request_pending_at=NULL,
       status_requested_at=CASE WHEN $1 THEN clock_timestamp() ELSE status_requested_at END
     WHERE id=$2 AND status_request_pending_at=$3`,
    [delivered !== false, card, claim.claimed],
  );
  if (rowCount !== 1) throw new Error("Status request claim lost");
  await notifyBoard(pool, workspace);
  if (delivered === "uncertain") return { ok: true, result: "cooldown", retry_after_seconds: STATUS_COOLDOWN_SECONDS };
  return { ok: delivered, result: "sent" };
}

export function pushAnswer(db: DB, workspace: string, question: string) {
  return pushCard(db, workspace, question, "answer");
}

export async function pushCard(db: DB, workspace: string, id: string, event: CardEvent) {
  const key = deliveryKey();
  if (!key) return;
  try {
    const card = event === "answer" ? "(SELECT card_id FROM questions WHERE workspace_id=$1 AND id=$2)" : "$2";
    const { rows } = await db.query<Push>(
      `SELECT ${columns} FROM cards c,bots b,push_webhooks p
       WHERE c.workspace_id=$1 AND c.id=${card} AND ${eligible}`, [workspace, id],
    );
    if (rows[0]) await deliver(event, rows[0], pushBearer(key, rows[0]));
  } catch {
    logInfo("push_failed", { status: null, workspace_id: workspace, push_event: event });
  }
}

export async function pushStale(db: DB) {
  const key = deliveryKey();
  if (!key) return;
  // Check the event marker under the card lock. The MCP scan skips locked
  // rows, and the bot may update the card as soon as it gets this reminder.
  const { rows } = await db.query<Push & { previous: string | null; claimed: string }>(
    `WITH prior AS (
       SELECT ${columns},c.last_stale_push_for::text AS previous,
         c.kind='thread' AND c.last_stale_event_for IS DISTINCT FROM c.updated_at AS emit
       FROM cards c,bots b,push_webhooks p
       WHERE ${eligible} AND ${stalePredicate} AND c.last_stale_push_for IS DISTINCT FROM c.updated_at
       ORDER BY c.updated_at,c.id FOR UPDATE OF c
     ), claimed AS (
       UPDATE cards c SET last_stale_push_for=c.updated_at,
         last_stale_event_for=CASE WHEN prior.emit THEN c.updated_at ELSE c.last_stale_event_for END
       FROM prior WHERE c.id=prior.card_id
       RETURNING prior.*,c.updated_at::text AS claimed,c AS card
     )
     SELECT workspace_id,card_id,title,kind,owner,url,secret,previous,claimed,
       CASE WHEN emit THEN record_mcp_event(card,'card.stale') END
     FROM claimed ORDER BY (card).bot_id,card_id`,
  );
  // Keep PostgreSQL microseconds intact. A failed push only undoes its own claim.
  await Promise.all(rows.map(async row => {
    if (!await deliver("stale", row, pushBearer(key, row))) {
      await db.query("UPDATE cards SET last_stale_push_for=$1 WHERE id=$2 AND last_stale_push_for=$3",
        [row.previous, row.card_id, row.claimed]);
    }
  }));
}

export function startPushTimer(db: DB) {
  if (!deliveryKey()) return;
  return setInterval(() => {
    void pushStale(db).catch(err => logFailure(err, 500, undefined, undefined, "push_stale"));
  }, 60_000).unref();
}
