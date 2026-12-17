/**
 * ======================================================================================
 * 📊 AIPC Activity Tracker — Redis-Backed Per-User Tracking
 * ======================================================================================
 * Every user action is stored in Redis as a sorted set (score = timestamp).
 * Wallet balances are cached as Redis hashes for fast admin access.
 * Global stats are maintained as atomic Redis hash counters.
 *
 * Redis Key Patterns:
 *   user:{id}:activity  → Sorted Set  — last 200 activities, 7d TTL
 *   user:{id}:wallet    → Hash        — gold, silver, adsToday, lastCheckin, 24h TTL
 *   user:{id}:meta      → Hash        — name, email, lastSeen, plan, isBanned, 1h TTL
 *   admin:stats         → Hash        — global counters (atomic)
 *   admin:online        → Sorted Set  — users active in last 5 min
 * ======================================================================================
 */

import redis from '../config/redis.js';

// ─── Constants ────────────────────────────────────────────────────────────────
const MAX_ACTIVITIES = 200;       // max activity entries per user
const ACTIVITY_TTL   = 7 * 86400; // 7 days
const WALLET_TTL     = 86400;     // 24 hours
const META_TTL       = 3600;      // 1 hour
const ONLINE_TTL     = 300;       // 5 minutes (considered "online")

// ─── Activity Types ───────────────────────────────────────────────────────────
export const ACT = {
    LOGIN:            'LOGIN',
    LOGOUT:           'LOGOUT',
    EXAM_START:       'EXAM_START',
    EXAM_COMPLETE:    'EXAM_COMPLETE',
    AD_WATCH:         'AD_WATCH',
    DAILY_CHECKIN:    'DAILY_CHECKIN',
    COIN_SPEND:       'COIN_SPEND',
    FEATURE_UNLOCK:   'FEATURE_UNLOCK',
    PROFILE_UPDATE:   'PROFILE_UPDATE',
    SUBSCRIPTION:     'SUBSCRIPTION',
    BAN:              'BAN',
    UNBAN:            'UNBAN',
    WALLET_EDIT:      'WALLET_EDIT',
    GOOGLE_PLAY_PURCHASE: 'GOOGLE_PLAY_PURCHASE',
    CASHFREE_PURCHASE: 'CASHFREE_PURCHASE',
    GOLD_TO_SILVER_SWAP: 'GOLD_TO_SILVER_SWAP',
};

// ─── Safe Redis helper (never crashes the main app) ──────────────────────────
async function safeRedis(fn) {
    try { return await fn(); }
    catch (e) { console.warn('[ActivityTracker] Redis op failed:', e?.message); return null; }
}

// ======================================================================================
// ACTIVITY LOG
// ======================================================================================

/**
 * Log a user activity to Redis.
 * @param {string} userId  - MongoDB _id as string
 * @param {string} type    - ACT.* constant
 * @param {object} data    - Extra payload (score, amount, ip, etc.)
 */
export async function logActivity(userId, type, data = {}) {
    if (!userId || !type) return;
    const key   = `user:${userId}:activity`;
    const now   = Date.now();
    const entry = JSON.stringify({ type, data, ts: now });

    await safeRedis(async () => {
        const pipe = redis.pipeline();
        pipe.zadd(key, now, entry);
        pipe.expire(key, ACTIVITY_TTL);
        // Trim to last MAX_ACTIVITIES (remove oldest)
        pipe.zremrangebyrank(key, 0, -(MAX_ACTIVITIES + 1));
        await pipe.exec();
    });

    // Update "online" tracker
    await safeRedis(async () => {
        const pipe = redis.pipeline();
        pipe.zadd('admin:online', now, userId);
        // Remove users not seen in last 5 min from online set
        pipe.zremrangebyscore('admin:online', '-inf', now - ONLINE_TTL * 1000);
        await pipe.exec();
    });

    // Increment global stat counters
    await safeRedis(() =>
        redis.hincrby('admin:stats', `total_${type.toLowerCase()}`, 1)
    );
}

/**
 * Get a user's activity log (newest first).
 * @param {string} userId
 * @param {number} limit  - max entries to return
 * @param {number} offset - pagination offset
 */
export async function getActivity(userId, limit = 50, offset = 0) {
    const key = `user:${userId}:activity`;
    return await safeRedis(async () => {
        const entries = await redis.zrevrange(key, offset, offset + limit - 1);
        return (entries || []).map(e => {
            try { return JSON.parse(e); } catch { return null; }
        }).filter(Boolean);
    }) || [];
}

/**
 * Count activities for a user.
 */
export async function countActivity(userId) {
    return await safeRedis(() =>
        redis.zcard(`user:${userId}:activity`)
    ) || 0;
}

/**
 * Clear a user's activity log.
 */
export async function clearActivity(userId) {
    return await safeRedis(() => redis.del(`user:${userId}:activity`));
}

// ======================================================================================
// WALLET CACHE
// ======================================================================================

/**
 * Cache a user's wallet data in Redis (called after every wallet update).
 */
export async function cacheWallet(userId, walletData) {
    const key = `user:${userId}:wallet`;
    return await safeRedis(async () => {
        await redis.hset(key, {
            gold:        String(walletData.goldBalance   || 0),
            silver:      String(walletData.silverBalance || 0),
            adsToday:    String(walletData.adsWatchedToday || 0),
            lastCheckin: walletData.lastDailyCheckin
                ? new Date(walletData.lastDailyCheckin).toISOString()
                : '',
            updatedAt:   new Date().toISOString(),
        });
        await redis.expire(key, WALLET_TTL);
    });
}

/**
 * Get cached wallet (returns null if not cached).
 */
export async function getCachedWallet(userId) {
    const data = await safeRedis(() => redis.hgetall(`user:${userId}:wallet`));
    if (!data || !data.updatedAt) return null;
    return {
        gold:        Number(data.gold)     || 0,
        silver:      Number(data.silver)   || 0,
        adsToday:    Number(data.adsToday) || 0,
        lastCheckin: data.lastCheckin || null,
        updatedAt:   data.updatedAt,
        fromCache:   true,
    };
}

/**
 * Invalidate wallet cache (after admin edit).
 */
export async function invalidateWallet(userId) {
    return await safeRedis(() => redis.del(`user:${userId}:wallet`));
}

// ======================================================================================
// USER META CACHE (admin list fast access)
// ======================================================================================

/**
 * Cache basic user info — used by admin user list for fast access.
 */
export async function cacheUserMeta(userId, user) {
    const key = `user:${userId}:meta`;
    return await safeRedis(async () => {
        await redis.hset(key, {
            _id:      String(user._id || ''),
            name:     user.name          || '',
            email:    user.email         || '',
            plan:     user.subscriptionPlan || 'free',
            premium:  String(user.isPremium || false),
            banned:   String(user.isBanned  || false),
            lastSeen: new Date().toISOString(),
        });
        await redis.expire(key, META_TTL);
    });
}

/**
 * Get cached user meta.
 */
export async function getCachedMeta(userId) {
    return await safeRedis(() => redis.hgetall(`user:${userId}:meta`));
}

/**
 * Remove cached user meta (after permanent admin delete).
 */
export async function invalidateUserMeta(userId) {
    return await safeRedis(() => redis.del(`user:${userId}:meta`));
}

// ======================================================================================
// ONLINE USERS
// ======================================================================================

/**
 * Get count and IDs of users active in last N minutes.
 */
export async function getOnlineUsers(minutes = 5) {
    const since = Date.now() - minutes * 60 * 1000;
    return await safeRedis(async () => {
        const ids = await redis.zrangebyscore('admin:online', since, '+inf');
        return { count: ids.length, userIds: ids };
    }) || { count: 0, userIds: [] };
}

// ======================================================================================
// GLOBAL STATS
// ======================================================================================

/**
 * Get global admin stats from Redis.
 */
export async function getGlobalStats() {
    return await safeRedis(async () => {
        const [stats, onlineInfo] = await Promise.all([
            redis.hgetall('admin:stats'),
            getOnlineUsers(5),
        ]);
        return {
            counters:    stats || {},
            onlineNow:   onlineInfo.count,
            cachedAt:    new Date().toISOString(),
        };
    }) || { counters: {}, onlineNow: 0 };
}

/**
 * Increment a specific global stat counter.
 */
export async function incrementStat(field, by = 1) {
    return await safeRedis(() => redis.hincrby('admin:stats', field, by));
}
