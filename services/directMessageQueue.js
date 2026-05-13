/**
 * Redis-backed write queue for direct messages — batches insertMany to reduce
 * MongoDB write lock churn on a 1GB VPS. Drains via setImmediate (non-blocking)
 * plus a short interval as a safety net.
 */
import mongoose from "mongoose";
import redis from "../config/redis.js";
import Message from "../models/Message.js";

const QUEUE_KEY = "aipc:social:msg:writeq";
const MAX_BATCH = 200;
/** Safety-net sweep only: hot path is setImmediate after enqueue. 250ms idle polling ≈ 4 RPOP/s (~10M cmds/mo); 30s ≈ 2.9k/mo. */
const DRAIN_INTERVAL_MS = 30_000;

let _interval = null;
let _drainPending = false;

async function drainOnce() {
  const r = redis;
  if (!r || r.status !== "ready") return;

  const batch = [];
  for (let i = 0; i < MAX_BATCH; i += 1) {
    let raw;
    try {
      raw = await r.rpop(QUEUE_KEY);
    } catch {
      return;
    }
    if (!raw) break;
    try {
      const doc = JSON.parse(raw);
      if (doc && doc.sender && doc.receiver && doc.content) {
        batch.push({
          _id: new mongoose.Types.ObjectId(String(doc._id)),
          sender: new mongoose.Types.ObjectId(String(doc.sender)),
          receiver: new mongoose.Types.ObjectId(String(doc.receiver)),
          content: doc.content,
          contentEncoding: doc.contentEncoding || "gzip-base64",
          mediaUrl: doc.mediaUrl || "",
          status: doc.status || "sent",
          timestamp: doc.timestamp ? new Date(doc.timestamp) : new Date(),
        });
      }
    } catch {
      /* skip malformed */
    }
  }

  if (!batch.length) return;

  try {
    await Message.insertMany(batch, { ordered: false });
  } catch (err) {
    console.warn("[DirectMessageQueue] insertMany partial failure:", err?.message || err);
  }
}

function scheduleDrain() {
  if (_drainPending) return;
  _drainPending = true;
  setImmediate(() => {
    _drainPending = false;
    drainOnce().catch(() => {});
  });
}

/**
 * Enqueue a message document for batched persistence. Falls back to direct
 * insert if Redis is unavailable.
 *
 * @param {object} doc - Plain object matching Message schema (include _id)
 */
export async function enqueueDirectMessage(doc) {
  const r = redis;
  if (!r || r.status !== "ready") {
    await Message.create(doc);
    return;
  }

  try {
    await r.lpush(QUEUE_KEY, JSON.stringify(doc));
    scheduleDrain();
  } catch {
    await Message.create(doc).catch((e) => {
      console.error("[DirectMessageQueue] Fallback create failed:", e?.message || e);
    });
  }
}

export function startDirectMessageQueueWorker() {
  if (_interval) return;
  drainOnce().catch(() => {});
  _interval = setInterval(() => {
    drainOnce().catch(() => {});
  }, DRAIN_INTERVAL_MS);
  if (typeof _interval.unref === "function") _interval.unref();
  console.log(
    `⚡ [DirectMessageQueue] Worker started (${DRAIN_INTERVAL_MS}ms safety sweep + setImmediate drain on enqueue).`
  );
}

export async function stopDirectMessageQueueWorker() {
  if (_interval) {
    clearInterval(_interval);
    _interval = null;
  }
  await drainOnce();
}
