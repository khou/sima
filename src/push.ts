import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { hash, token, type DB } from "./db.js";
import { logInfo, logFailure } from "./log.js";
import { pushKeySchema } from "./config.js";
import { stalePredicate } from "./stale.js";

const prefix = "https://api2.cursor.sh/automations/webhook/";
const keyError = "Set SIMA_PUSH_KEY to a base64-encoded 32-byte key.";
function pushKey() {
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
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([iv, cipher.update(secret), cipher.final(), cipher.getAuthTag()]);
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
  kind: string; url: string; secret: Buffer;
};

async function deliver(key: Buffer, event: "answer" | "stale", row: Push) {
  const { workspace_id, card_id, title, owner, url, secret } = row;
  let status: number | null = null;
  const fields = { workspace_id, card_id, push_event: event };
  const hint = event === "stale" ? "Update the card or set its status."
    : row.kind === "item" ? "Call get_decisions with your name and act on the decision."
    : "Call check_answers with your name and act on the answer.";
  const body = JSON.stringify({ event, workspace_id, card_id, title, owner, at: new Date(), hint });
  try {
    if (!validUrl(url)) throw new Error();
    const decipher = createDecipheriv("aes-256-gcm", key, secret.subarray(0, 12));
    decipher.setAuthTag(secret.subarray(-16));
    const bearer = Buffer.concat([decipher.update(secret.subarray(12, -16)), decipher.final()]).toString();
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
        if (status !== 408 && status !== 429 && status < 500) break;
      } catch { status = null; }
    }
  } catch { /* Invalid destination or authentication tag. */ }
  logInfo("push_failed", { ...fields, status });
  return false;
}

const columns = `c.workspace_id,c.id AS card_id,c.subject AS title,c.kind,
  COALESCE(c.bot_name,b.name) AS owner,p.url,p.secret`;
const eligible = `p.workspace_id=c.workspace_id AND p.secret IS NOT NULL
  AND b.id=c.bot_id AND b.workspace_id=c.workspace_id AND NOT b.removed
  AND COALESCE(c.bot_name,b.name)=ANY(p.push_owners)`;

export async function pushAnswer(db: DB, workspace: string, question: string) {
  const key = deliveryKey();
  if (!key) return;
  try {
    const { rows } = await db.query<Push>(
      `SELECT ${columns} FROM questions q JOIN cards c ON c.id=q.card_id, bots b, push_webhooks p
       WHERE q.workspace_id=$1 AND q.id=$2 AND ${eligible}`, [workspace, question],
    );
    if (rows[0]) await deliver(key, "answer", rows[0]);
  } catch {
    logInfo("push_failed", { status: null, workspace_id: workspace, push_event: "answer" });
  }
}

export async function pushStale(db: DB) {
  const key = deliveryKey();
  if (!key) return;
  // Keep PostgreSQL microseconds intact so a failed delivery can only undo its own claim.
  const { rows } = await db.query<Push & { previous: string | null; claimed: string }>(
    `UPDATE cards c SET last_stale_push_for=c.updated_at FROM cards prior,bots b,push_webhooks p
     WHERE prior.id=c.id AND ${eligible} AND ${stalePredicate}
       AND c.last_stale_push_for IS DISTINCT FROM c.updated_at
     RETURNING ${columns},prior.last_stale_push_for::text AS previous,c.updated_at::text AS claimed`,
  );
  await Promise.all(rows.map(async row => {
    if (!await deliver(key, "stale", row)) {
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
