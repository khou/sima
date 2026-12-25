import { createHmac } from "node:crypto";
import type pg from "pg";
import { hash, tx } from "./db.js";
import { postCallback, validateCallback, verifyCallback } from "./event-callback.js";
import { cursor, EventError, position, readEvents, type Selection } from "./event-log.js";
import { decryptSecret, encryptSecret, pushKey } from "./push.js";
import { logFailure } from "./log.js";

type Destination = Selection & { resource: string; delivery: { url: string } };
type Subscription = Selection & {
  id: string; url: Buffer; secret: Buffer; sep: boolean; position: string;
  grant_id: string; expires_at: Date; generation: string; renewal_hash: string | null; renewal_truncated: boolean;
  pending_message: string | null; attempts: number; lease: string; live_server: string | null; termination_id: string | null;
};

function subscriptionId({ resource, workspace_id, bot_id, delivery, name, arguments: args }: Destination) {
  return "sub_" + hash(JSON.stringify([resource, workspace_id, bot_id, delivery.url, name, args]));
}

const authorized = `EXISTS (
  SELECT 1 FROM oauth_tokens t JOIN bots b ON b.id=t.bot_id AND b.workspace_id=t.workspace_id
  WHERE t.workspace_id=s.workspace_id AND t.bot_id=s.bot_id AND t.grant_id=s.grant_id
    AND t.resource=s.resource AND NOT b.removed AND NOT t.used
    AND t.expires_at>clock_timestamp() AND t.grant_expires_at>clock_timestamp()
)`;
const active = `s.termination_id IS NULL AND s.expires_at>clock_timestamp() AND ${authorized}`;
export { active as activeSubscription };
// Serialize subscribe and unsubscribe even when there is no subscription row to lock.
const lockSubscription = "SELECT pg_advisory_xact_lock(hashtextextended($1,0))";

// Even the final write can wait for a lock. Roll back if access ended while waiting.
async function checkAccess(db: pg.PoolClient, request: Destination, access: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const valid = await db.query(
    `SELECT 1 FROM oauth_tokens WHERE workspace_id=$1 AND bot_id=$2 AND hash=$3 AND kind='access'
       AND resource=$4 AND expires_at>clock_timestamp() AND grant_expires_at>clock_timestamp()`,
    [request.workspace_id, request.bot_id, access, request.resource],
  );
  signal.throwIfAborted();
  if (!valid.rowCount) throw new EventError(-32024, "Forbidden");
}

export async function subscribe(pool: pg.Pool, request: Destination & {
  delivery: { secret: string }; cursor?: string | null; ttlMs?: number | null; maxAgeMs?: number;
}, access: string, sep: boolean, serverId: string, signal: AbortSignal) {
  const { resource, workspace_id, bot_id, name, arguments: args, delivery: { url, secret }, ttlMs } = request;
  const key = pushKey();
  validateCallback(url, secret);
  if (!key) throw new EventError(-32026, "Unsupported", { feature: "webhook", reason: "Set SIMA_PUSH_KEY" });
  const after = position(request.cursor);
  const ttl = Math.max(60_000, Math.min(86_400_000, ttlMs === null ? 86_400_000 : ttlMs ?? 3_600_000));
  const id = subscriptionId(request);
  const renewalHash = hash(JSON.stringify([ttl, after, after === null ? null : request.maxAgeMs]));
  // Each subscribe write changes the generation. Only unsubscribe changes
  // the cancellation marker. Read both before verification without holding locks.
  const { rows: [initial] } = await pool.query(
    `SELECT (SELECT generation FROM mcp_subscriptions WHERE id=$1) AS generation,
            (SELECT revision FROM mcp_webhook_cancellations WHERE id=$1) AS cancellation`, [id],
  );
  signal.throwIfAborted();
  await verifyCallback(bot_id, url, secret, id);
  signal.throwIfAborted();
  return tx(pool, async db => {
    signal.throwIfAborted();
    const { rows: [grant] } = await db.query(
      `SELECT t.grant_id FROM bots b JOIN oauth_tokens t ON t.bot_id=b.id AND t.workspace_id=b.workspace_id
       WHERE b.workspace_id=$1 AND b.id=$2 AND NOT b.removed AND t.hash=$3 AND t.kind='access'
         AND t.resource=$4 AND t.expires_at>clock_timestamp() FOR UPDATE OF b`, [workspace_id, bot_id, access, resource],
    );
    signal.throwIfAborted();
    if (!grant) throw new EventError(-32024, "Forbidden");
    // Take this lock after the bot lock so unsubscribe can still cancel a queued refresh.
    await db.query(lockSubscription, [id]);
    signal.throwIfAborted();
    const cancelled = await db.query(
      "SELECT 1 FROM mcp_webhook_cancellations WHERE id=$1 AND revision IS DISTINCT FROM $2",
      [id, initial.cancellation],
    );
    signal.throwIfAborted();
    if (cancelled.rowCount) throw new EventError(-32023, "NotFound", { kind: "subscription" });
    // Revocation can precede the worker's termination notice. Only a live
    // grant can carry a lease, queued events or signing keys across a refresh.
    const { rows: [current] } = await db.query<Subscription & { active: boolean }>(
      `WITH locked AS (SELECT * FROM mcp_subscriptions WHERE id=$1 FOR UPDATE)
       SELECT s.*, (${active}) AS active FROM locked s`, [id],
    );
    signal.throwIfAborted();
    if (current && initial.generation !== current.generation) {
      // Another subscribe finished first. Recheck access and retention at the
      // log head without restarting replay or skipping pending deliveries.
      const { grantId, discarded } = await readEvents(db, request, null, 1, undefined, access);
      signal.throwIfAborted();
      if (!current.active || current.grant_id !== grantId || current.sep !== sep ||
          current.renewal_hash !== renewalHash || decryptSecret(key, current.secret) !== secret)
        throw new EventError(-32023, "NotFound", { kind: "subscription" });
      return {
        id, refreshBefore: current.expires_at.toISOString(), cursor: cursor(current.position),
        truncated: current.renewal_truncated || (after !== null && BigInt(after) < BigInt(discarded)),
      };
    }

    async function deliveryStart(old?: Subscription) {
      // Live refreshes keep pending work. Recovery without a cursor starts now.
      // A supplied cursor cannot skip an unacknowledged event within maxAgeMs.
      const replay = old?.live_server !== serverId;
      const start = !old || (replay && (after === null || BigInt(after) < BigInt(old.position))) ? after : old.position;
      const page = await readEvents(db, request, start, 1, replay ? request.maxAgeMs : undefined, access);
      signal.throwIfAborted();
      const safe = page.events.length ? page.start : page.next;
      const expiry = new Date(Date.now() + ttl);
      // A draft receiver's cursor may predate retention even if the worker has caught up.
      const truncated = after === null ? page.truncated : BigInt(after) < BigInt(replay ? page.start : page.discarded);
      return { safe, expiry, result: { id, refreshBefore: expiry.toISOString(), cursor: cursor(safe), truncated } };
    }

    if (current?.active) {
      const { safe, expiry, result } = await deliveryStart(current);
      const changed = decryptSecret(key, current.secret) !== secret;
      // A worker holding the old cursor or envelope must not consume the replay.
      const requeue = safe !== current.position || sep !== current.sep;
      const refreshed = await db.query(
        `UPDATE mcp_subscriptions s SET grant_id=$2,expires_at=$3,position=$4,sep=$7,live_server=$8,
           generation=DEFAULT,renewal_hash=$10,renewal_truncated=$11,
           lease=CASE WHEN $9 THEN NULL ELSE lease END,
           next_attempt_at=CASE WHEN $9 THEN statement_timestamp() ELSE next_attempt_at END,
           previous_secret=CASE WHEN $5 THEN secret ELSE previous_secret END,
           rotate_until=CASE WHEN $5 THEN statement_timestamp()+interval '5 minutes' ELSE rotate_until END,secret=$6
         WHERE id=$1 AND ${active}`,
        [id, grant.grant_id, expiry, safe, changed, encryptSecret(key, secret), sep, serverId, requeue, renewalHash, result.truncated],
      );
      await checkAccess(db, request, access, signal);
      if (refreshed.rowCount) return result;
    }

    // A subscription or grant can expire during the event read. In that case
    // the guarded update changed nothing and we must use the caller's cursor.
    const { safe, expiry, result } = await deliveryStart();
    const { rows: [quota] } = await db.query(
      `SELECT count(*)::int AS n FROM mcp_subscriptions s WHERE workspace_id=$1 AND bot_id=$2 AND ${active}`,
      [workspace_id, bot_id],
    );
    signal.throwIfAborted();
    if (quota.n >= 100) throw new EventError(-32025, "ResourceExhausted", { limit: "subscriptions", max: 100 });
    if (current) await db.query("DELETE FROM mcp_subscriptions WHERE id=$1", [id]);
    signal.throwIfAborted();
    await db.query(
      `INSERT INTO mcp_subscriptions(id,workspace_id,bot_id,grant_id,resource,name,arguments,url,secret,sep,expires_at,position,
         live_server,renewal_hash,renewal_truncated)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
      [id, workspace_id, bot_id, grant.grant_id, resource, name, args, encryptSecret(key, url), encryptSecret(key, secret),
        sep, expiry, safe, serverId, renewalHash, result.truncated],
    );
    await checkAccess(db, request, access, signal);
    return result;
  });
}

export async function unsubscribe(pool: pg.Pool, request: Destination, access: string, sep: boolean, signal: AbortSignal) {
  validateCallback(request.delivery.url);
  const id = subscriptionId(request);
  const removed = await tx(pool, async db => {
    // Do not wait behind a refresh on the bot lock.
    await db.query(lockSubscription, [id]);
    signal.throwIfAborted();
    // An ended subscription can still have a termination notice awaiting retry.
    const { rows: [deleted] } = await db.query(
      `DELETE FROM mcp_subscriptions s WHERE id=$1 RETURNING (${active}) AS active`, [id],
    );
    signal.throwIfAborted();
    // Cancel pending refreshes even if cleanup already removed the row.
    await db.query(
      `INSERT INTO mcp_webhook_cancellations(id) VALUES($1)
       ON CONFLICT(id) DO UPDATE SET revision=DEFAULT,cancelled_at=DEFAULT`, [id],
    );
    await checkAccess(db, request, access, signal);
    return deleted?.active;
  });
  // SEP reports an absent or ended subscription without rolling back the cancellation.
  if (!removed && sep) throw new EventError(-32023, "NotFound", { kind: "subscription" });
}

// The event log is the queue. Keep one delivery in flight per subscription,
// and advance only on acknowledgement or final failure. Expired leases let
// another process resume after a crash without holding a DB lock across HTTPS.
export async function deliverWebhooks(pool: pg.Pool, publicUrl: string) {
  const key = pushKey();
  if (!key) return;
  const { rows } = await pool.query<Subscription>(
    `WITH due AS (
       SELECT s.id, revoked
       FROM mcp_subscriptions s LEFT JOIN mcp_event_heads h USING(workspace_id,bot_id)
       CROSS JOIN LATERAL (SELECT s.termination_id IS NULL AND NOT ${authorized} AS revoked) auth
       WHERE s.resource=$1 AND s.expires_at>now()
         AND (revoked OR (s.next_attempt_at<=now() AND (s.termination_id IS NOT NULL OR s.position<h.position)))
       ORDER BY revoked DESC, CASE WHEN revoked THEN s.expires_at ELSE s.next_attempt_at END
       LIMIT 8 FOR UPDATE OF s SKIP LOCKED
     )
     UPDATE mcp_subscriptions s SET lease=gen_random_uuid(),next_attempt_at=now()+interval '30 seconds',
       termination_id=CASE WHEN due.revoked THEN 'msg_terminated_' || gen_random_uuid() ELSE s.termination_id END
     FROM due WHERE s.id=due.id RETURNING s.*`, [new URL("/mcp", publicUrl).href],
  );
  await Promise.all(rows.map(async row => {
    try { await deliver(pool, row, key); }
    catch (err) { logFailure(err, 500, undefined, undefined, "events/webhook"); }
  }));
}

type Secrets = { secret: Buffer; previous_secret: Buffer | null; rotate_until: Date | null };

function signingKeys(key: Buffer, row: Secrets) {
  const secrets = [decryptSecret(key, row.secret)];
  if (row.previous_secret && row.rotate_until && row.rotate_until.getTime() > Date.now())
    secrets.push(decryptSecret(key, row.previous_secret));
  return secrets;
}

async function deliver(pool: pg.Pool, row: Subscription, key: Buffer) {
  const { id, lease, sep, termination_id } = row;
  let next = row.position;
  let message = termination_id;
  let body;
  if (termination_id) {
    if (sep) body = { type: "terminated", error: { code: -32024, message: "Forbidden", data: { reason: "Access revoked" } } };
  } else {
    const page = await readEvents(pool, row, row.position, 1);
    const event = page.events[0];
    const gap = sep && page.truncated;
    next = gap ? page.start : page.next;
    if (gap || event) {
      // The draft also uses this stable message ID in the body. SEP keeps the log's UUID.
      const prefix = gap ? "msg_gap_" : "msg_";
      message = prefix + createHmac("sha256", key).update(id + "." + (gap ? next : event.position)).digest("base64url");
      body = gap ? { type: "gap", cursor: cursor(next) } : {
        ...event.occurrence, eventId: sep ? event.occurrence.eventId : message, cursor: cursor(next),
      };
    }
  }
  let status = 204;
  if (body && message) {
    status = await postCallback(decryptSecret(key, row.url), async () => {
      const { rows: [keys] } = await pool.query<Secrets>(
        `SELECT secret,previous_secret,rotate_until FROM mcp_subscriptions s
         WHERE id=$1 AND lease=$2 AND expires_at>clock_timestamp()
           AND termination_id IS NOT DISTINCT FROM $3 AND ($3::text IS NOT NULL OR ${authorized})`,
        [id, lease, termination_id],
      );
      return keys && signingKeys(key, keys);
    }, id, message, body).catch(() => 0);
  }
  const attempts = row.pending_message === message ? row.attempts : 0;
  const retryable = (status < 200 || status >= 300) && status !== 410 && status !== 413;
  const retry = retryable && attempts < 4;
  if (termination_id && !retry) {
    await pool.query("DELETE FROM mcp_subscriptions WHERE id=$1 AND lease=$2", [id, lease]);
    return;
  }
  await pool.query(
    `UPDATE mcp_subscriptions SET position=$3,attempts=$4,lease=NULL,next_attempt_at=now()+$5*interval '1 second',pending_message=$6,
       live_server=CASE WHEN $7 THEN NULL ELSE live_server END
     WHERE id=$1 AND lease=$2`,
    [id, lease, retry ? row.position : next, retry ? attempts + 1 : 0, retry ? 5 * 2 ** attempts : 0, retry ? message : null,
      retryable && !retry],
  );
}
