/**
 * One push per topic per user per IST calendar day (until midnight IST).
 * If the user already received OR acted on a topic today, skip further pushes.
 */
import { getRedisClient } from "../config/redis.js";

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

function istDateKey(now = Date.now()) {
    const d = new Date(now + IST_OFFSET_MS);
    const y = d.getUTCFullYear();
    const m = String(d.getUTCMonth() + 1).padStart(2, "0");
    const day = String(d.getUTCDate()).padStart(2, "0");
    return `${y}-${m}-${day}`;
}

/** Seconds until next midnight IST (for Redis TTL). */
export function secondsUntilMidnightIST(now = Date.now()) {
    const d = new Date(now + IST_OFFSET_MS);
    const nextMidnightUtcMs =
        Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1) - IST_OFFSET_MS;
    return Math.max(60, Math.ceil((nextMidnightUtcMs - now) / 1000));
}

function redisKey(userId, topicKey, dateKey = istDateKey()) {
    const uid = String(userId || "").trim();
    const topic = String(topicKey || "").trim().slice(0, 120);
    if (!uid || !topic) return null;
    return `push:topic:day:${dateKey}:${uid}:${topic}`;
}

function getRedis() {
    return getRedisClient("critical") || getRedisClient("high_frequency");
}

/** Personal / social — never daily-dedupe (show every time). */
export const PERSONAL_NOTIFICATION_TYPES = new Set([
    "like",
    "comment",
    "follow",
    "message",
    "competitor_suggest",
    "yolo_live",
    "pk_battle",
    "pk_room_live",
    "room_created",
    "classroom_live",
    "challenge_created",
    "challenge_joined",
    "challenge_completed",
    "challenge_result",
    "friend_activity",
    "bank_publish",
    "new_post",
    "post_created",
    "prize_received",
]);

/** Cron / marketing / system — once per topic per user per IST day. */
export const BROADCAST_NOTIFICATION_TYPES = new Set([
    "inactivity",
    "job_alert",
    "battle_alert",
    "admin_promo",
    "silver_daily",
    "gold_loot",
    "daily_reward",
    "study_journey_engagement",
    "study_journey_sprint",
    "study_journey_morning",
    "study_journey_rescue",
    "study_journey_friend_beat",
    "study_journey_timetable_slot",
    "focus_guard_slot_block",
    "focus_guard_waste",
    "exam_alert",
    "exam_daily_update",
    "exam_countdown",
    "promo_video",
    "marketing",
    "system",
]);

export function isPersonalNotificationType(type) {
    return PERSONAL_NOTIFICATION_TYPES.has(String(type || "").toLowerCase());
}

export function isBroadcastNotificationType(type) {
    const t = String(type || "system").toLowerCase();
    if (isPersonalNotificationType(t)) return false;
    if (BROADCAST_NOTIFICATION_TYPES.has(t)) return true;
    return true;
}

/**
 * Build a stable daily topic key for live / engagement pushes.
 * Personal live events include roomId so each room is its own topic.
 * @param {{ type?: string, senderId?: string, hostUserId?: string, userId?: string, roomId?: string, promoId?: string, meta?: object }} p
 */
export function buildPushTopicKey(p = {}) {
    const type = String(p.type || "system").toLowerCase();
    const promoId = String(p.promoId || p.meta?.promoId || "").trim();
    if (promoId) return `${type}:promo:${promoId}`;
    const roomId = String(p.roomId || p.meta?.roomId || "").trim();
    if (isPersonalNotificationType(type) && roomId) return `${type}:room:${roomId}`;
    const actor = String(p.senderId || p.hostUserId || p.userId || "").trim();
    if (actor && isPersonalNotificationType(type)) return `${type}:${actor}:${roomId || "any"}`;
    if (actor) return `${type}:${actor}`;
    if (roomId) return `${type}:room:${roomId}`;
    return type;
}

/** Inbox dedupe key — broadcast once per topic per IST day (hourly promos once per hour). */
export function buildInboxTopicKey(p = {}, now = Date.now()) {
    const type = String(p.type || "system").toLowerCase();
    const day = istDateKey(now);
    const promoId = String(p.promoId || p.meta?.promoId || "").trim();
    if (type === "study_journey_engagement" && promoId) {
        const d = new Date(now + IST_OFFSET_MS);
        const hour = String(d.getUTCHours()).padStart(2, "0");
        return `inbox:${type}:${promoId}:${day}:${hour}`;
    }
    if (promoId) return `inbox:${type}:${promoId}:${day}`;
    return `inbox:${buildPushTopicKey(p)}:${day}`;
}

/** @returns {Promise<boolean>} true if push may be sent */
export async function canSendPushTopicToday(userId, topicKey) {
    const key = redisKey(userId, topicKey);
    if (!key) return false;
    const redis = getRedis();
    if (!redis || redis.status !== "ready") return true;
    try {
        const v = await redis.get(key);
        return v == null;
    } catch {
        return true;
    }
}

/** Mark topic as used for today (sent or user acted). */
export async function markPushTopicToday(userId, topicKey, reason = "sent") {
    const key = redisKey(userId, topicKey);
    if (!key) return;
    const redis = getRedis();
    if (!redis || redis.status !== "ready") return;
    const ttl = secondsUntilMidnightIST();
    try {
        await redis.set(key, String(reason).slice(0, 16), "EX", ttl, "NX");
    } catch {
        /* best-effort */
    }
}

/** Filter user docs to those who can still receive this topic today. */
export async function filterUsersForPushTopicToday(users, topicKey) {
    const list = Array.isArray(users) ? users : [];
    if (!list.length) return [];
    const out = [];
    for (const u of list) {
        const uid = u?._id ? String(u._id) : u?.userId ? String(u.userId) : "";
        if (!uid) continue;
        if (await canSendPushTopicToday(uid, topicKey)) out.push(u);
    }
    return out;
}
