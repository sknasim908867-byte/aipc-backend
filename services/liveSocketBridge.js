/**
 * services/liveSocketBridge.js
 * ──────────────────────────────────────────────────────────────────────────
 * Main Backend → aipc-live-server bridge via Redis pub/sub.
 *
 * CHANNELS:
 *   "aipc:live:broadcast"   ← THIS server PUBLISHES here
 *                             aipc-live-server subscribes and forwards
 *                             events to Socket.io rooms.
 *
 *   "aipc:backend:push"     ← THIS server PUBLISHES targeted socket pushes
 *                             The live server can deliver to specific socket IDs.
 *
 *   "aipc:live:events"      → aipc-live-server PUBLISHES here
 *                             THIS server subscribes via liveBridgeSubscriber.js
 *
 * BROADCAST CHANNEL MESSAGE SHAPE:
 *   { room, event, data }
 *     room  — Socket.io room name, or "*" for global broadcast
 *     event — Socket.io event name
 *     data  — Arbitrary JSON payload
 *
 * PUSH CHANNEL MESSAGE SHAPE:
 *   { sockets: ["sid1","sid2"], event, data }  → per-socket targeting
 *   { room, event, data }                      → room targeting
 *
 * USAGE IN CONTROLLERS:
 *   import { publishLiveEvent, pushToRoom } from "../services/liveSocketBridge.js";
 *
 *   // Notify a live room when an exam result is ready:
 *   await publishLiveEvent({ room: `exam:${examId}`, event: "result-ready", data: { examId, score } });
 *
 *   // Tell specific sockets that their submission was received:
 *   await pushToSockets(["socketId1", "socketId2"], "submission-ack", { ok: true });
 */

// localRedis handles all Socket.io pub/sub — high-frequency, low-latency
import { localRedis as redisClient, isLocalRedisReady as isRedisReady } from "../config/redis.js";

const LIVE_BROADCAST_CH = process.env.LIVE_BROADCAST_CHANNEL || "aipc:live:broadcast";
const LIVE_PUSH_CH      = "aipc:backend:push";

// ── Low-level publish ─────────────────────────────────────────────────────

const _publish = async (channel, payload) => {
    if (!isRedisReady() || typeof redisClient?.publish !== "function") {
        return false;
    }
    try {
        await redisClient.publish(channel, JSON.stringify(payload));
        return true;
    } catch (err) {
        console.warn("[LiveBridge] publish failed:", err.message);
        return false;
    }
};

// ── publishLiveEvent ──────────────────────────────────────────────────────

/**
 * Publish any event to a live room (or globally).
 *
 * @param {{ room: string, event: string, data?: any }} payload
 * @returns {Promise<boolean>}
 */
export const publishLiveEvent = async ({ room, event, data = {} } = {}) => {
    if (!room || !event) return false;
    return _publish(LIVE_BROADCAST_CH, { room, event, data });
};

// ── pushToRoom ────────────────────────────────────────────────────────────

/**
 * Push a rich event to a specific live room via the high-priority push channel.
 * Equivalent to publishLiveEvent but uses the dedicated push channel,
 * allowing finer monitoring/filtering on the live server side.
 *
 * @param {string} room
 * @param {string} event
 * @param {any}    [data]
 * @returns {Promise<boolean>}
 */
export const pushToRoom = async (room, event, data = {}) => {
    if (!room || !event) return false;
    return _publish(LIVE_PUSH_CH, { room, event, data });
};

// ── pushToSockets ─────────────────────────────────────────────────────────

/**
 * Push an event directly to specific Socket.io socket IDs.
 * Useful for per-user notifications when you have the socketId stored in session.
 *
 * @param {string[]} socketIds
 * @param {string}   event
 * @param {any}      [data]
 * @returns {Promise<boolean>}
 */
export const pushToSockets = async (socketIds, event, data = {}) => {
    if (!Array.isArray(socketIds) || socketIds.length === 0 || !event) return false;
    return _publish(LIVE_PUSH_CH, { sockets: socketIds, event, data });
};

// ── publishLiveSystemMessage ──────────────────────────────────────────────

/**
 * Broadcast a system-message to a specific room or to ALL connected clients.
 *
 * Overloads:
 *   publishLiveSystemMessage("Hello everyone!")          → global (room: "*")
 *   publishLiveSystemMessage({ room, message })          → targeted room
 *
 * @param {string | { room?: string, message: string }} payload
 * @returns {Promise<boolean>}
 */
export const publishLiveSystemMessage = async (payload = {}) => {
    let room, message;

    if (typeof payload === "string") {
        room    = "*";
        message = payload;
    } else {
        room    = payload.room || "*";
        message = payload.message;
    }

    if (!message) return false;

    return publishLiveEvent({
        room,
        event: "system-message",
        data:  { message, timestamp: Date.now() },
    });
};

// ── notifyExamStarted ─────────────────────────────────────────────────────

/**
 * Notify all students in an exam room that the exam has started.
 * Call from examController when exam status changes to LIVE_EVENT.
 *
 * @param {string} examId
 * @param {{ title, startTime, duration }} meta
 */
export const notifyExamStarted = (examId, meta = {}) =>
    publishLiveEvent({
        room:  `exam:${examId}`,
        event: "exam:started",
        data:  { examId, ...meta, ts: Date.now() },
    });

// ── notifyResultReady ─────────────────────────────────────────────────────

/**
 * Notify students in an exam room that their result is now available.
 * Call from resultController after grading completes.
 *
 * @param {string} examId
 * @param {{ topScore, totalStudents }} summary
 */
export const notifyResultReady = (examId, summary = {}) =>
    publishLiveEvent({
        room:  `exam:${examId}`,
        event: "result-ready",
        data:  { examId, ...summary, ts: Date.now() },
    });

// ── notifyLeaderboardUpdate ───────────────────────────────────────────────

/**
 * Push a leaderboard update to an exam room.
 *
 * @param {string} examId
 * @param {Array}  leaderboard
 */
export const notifyLeaderboardUpdate = (examId, leaderboard = []) =>
    publishLiveEvent({
        room:  `exam:${examId}`,
        event: "leaderboard:update",
        data:  { examId, leaderboard, ts: Date.now() },
    });
