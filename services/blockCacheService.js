/**
 * ===================================================================================
 * 🚫 REDIS BLOCK CACHE SERVICE — WhatsApp Architecture Pattern
 * ===================================================================================
 * TWO complementary caching strategies:
 *
 *  1. JSON list cache (getCachedBlockedUsers / invalidateBlockCache)
 *     Used for bulk-filtering feeds & stories. Cold-miss fetches from Mongo.
 *     TTL: 5 minutes. Key: aipc:cache:blocked:<userId>
 *
 *  2. Redis Set cache (addToBlockSet / removeFromBlockSet / isBlockedByCache)
 *     Used for O(1) synchronous block checks before emitting Socket DM events.
 *     Written on every block/unblock action — no Mongo reads required.
 *     TTL: 24 hours. Key: user:blocklist:<userId>
 *
 * This eliminates MongoDB queries from the hot-path socket event path,
 * which is critical for 50K concurrent users on a 1GB VPS.
 * ===================================================================================
 */
import User from "../models/userModel.js";
import { getRedisClient, REDIS_CONFIG } from "../config/redis.js";

const BLOCK_CACHE_TTL_SEC = 300;       // 5 min — JSON list cache
const BLOCK_SET_TTL_SEC   = 86_400;   // 24 h  — Redis Set cache

function blockCacheKey(userId) {
    return `${REDIS_CONFIG.PREFIXES.CACHE}blocked:${String(userId)}`;
}

function blockSetKey(userId) {
    return `user:blocklist:${String(userId)}`;
}

/**
 * Return the blocked-user ID array for `userId`, served from Redis when warm.
 * Falls back to a single Mongo read on cold miss and re-warms the cache.
 * @param {string|import("mongoose").Types.ObjectId} userId
 * @returns {Promise<string[]>}
 */
export async function getCachedBlockedUsers(userId) {
    const uid = String(userId);
    const key = blockCacheKey(uid);
    const r = getRedisClient("high_frequency");
    if (!r) {
        const user = await User.findById(userId).select("blockedUsers").lean();
        return (user?.blockedUsers || []).map(String);
    }

    try {
        const cached = await r.get(key);
        if (cached) return JSON.parse(cached);
    } catch { /* cache miss — fall through */ }

    const user = await User.findById(userId).select("blockedUsers").lean();
    const blocked = (user?.blockedUsers || []).map(String);

    try {
        await r.setex(key, BLOCK_CACHE_TTL_SEC, JSON.stringify(blocked));
    } catch { /* non-fatal — cache write failed */ }

    return blocked;
}

/**
 * Invalidate the JSON list cache for a user (call on block / unblock actions).
 * @param {string|import("mongoose").Types.ObjectId} userId
 */
export async function invalidateBlockCache(userId) {
    const key = blockCacheKey(String(userId));
    const r = getRedisClient("high_frequency");
    try {
        await r.del(key);
    } catch { /* non-fatal */ }
}

// ===================================================================================
// Redis Set operations — O(1) block checks for socket hot-path
// ===================================================================================

/**
 * Write block relationship into a Redis Set when User A blocks User B.
 * Called after the MongoDB update so the cache reflects the DB state.
 *
 * @param {string|ObjectId} userA - the user who is blocking
 * @param {string|ObjectId} userB - the user being blocked
 */
export async function addToBlockSet(userA, userB) {
    const r = getRedisClient("high_frequency");
    const key = blockSetKey(userA);
    try {
        await r.sadd(key, String(userB));
        await r.expire(key, BLOCK_SET_TTL_SEC);
    } catch { /* non-fatal — cache write failed; DB is source of truth */ }
}

/**
 * Remove a block relationship from the Redis Set when User A unblocks User B.
 *
 * @param {string|ObjectId} userA - the user who is unblocking
 * @param {string|ObjectId} userB - the user being unblocked
 */
export async function removeFromBlockSet(userA, userB) {
    const r = getRedisClient("high_frequency");
    const key = blockSetKey(userA);
    try {
        await r.srem(key, String(userB));
    } catch { /* non-fatal */ }
}

/**
 * O(1) synchronous block check using Redis SISMEMBER.
 * Returns null on cache miss so callers can fall back to a DB lookup.
 *
 * @param {string|ObjectId} userA - the potential blocker
 * @param {string|ObjectId} userB - the potentially blocked user
 * @returns {Promise<boolean|null>} true = blocked, false = not blocked, null = cache miss
 */
export async function isBlockedByCache(userA, userB) {
    const r = getRedisClient("high_frequency");
    const key = blockSetKey(userA);
    try {
        const result = await r.sismember(key, String(userB));
        return result === 1;
    } catch {
        return null; // Cache miss — caller should fall back to DB check
    }
}

