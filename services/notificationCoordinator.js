/**
 * Prevents multiple automated pushes stacking on the same user within a short window.
 */
import { getRedisClient, REDIS_CONFIG } from "../config/redis.js";

const MIN_GAP_SEC = Number(process.env.PUSH_MIN_GAP_SEC || 5400); // 90 min default

function gapKey(userId) {
    return `${REDIS_CONFIG.KEY_PREFIX}push:gap:${String(userId)}`;
}

/** @returns {Promise<boolean>} true if push is allowed */
export async function canSendAutomatedPush(userId) {
    if (!userId) return false;
    try {
        const r = getRedisClient("high_frequency");
        if (!r || r.status !== "ready") return true;
        const exists = await r.get(gapKey(userId));
        return !exists;
    } catch {
        return true;
    }
}

export async function markAutomatedPushSent(userId) {
    if (!userId) return;
    try {
        const r = getRedisClient("high_frequency");
        if (!r || r.status !== "ready") return;
        await r.setex(gapKey(userId), MIN_GAP_SEC, "1");
    } catch { /* ignore */ }
}
