/**
 * L1 in-process auth user cache — avoids MongoDB on every protected API call.
 * Tuned for 1GB Oracle free tier: bounded RAM, short TTL, no function removal.
 */

import User from "../models/userModel.js";
import redis, { REDIS_CONFIG, isRedisReady } from "../config/redis.js";

const TTL_SEC = Number(process.env.AUTH_USER_CACHE_TTL_SEC) || 60;
const L1_MAX = Number(process.env.AUTH_USER_L1_MAX) || 200;
const L1 = new Map(); // userId -> { user, exp }

// Lean projection — excludes transactions/loginHistory (saves ~30KB/doc in L1 at 50k users)
const AUTH_USER_SELECT =
    "_id userId name email role adminPermissions isBanned accountDeletedAt blockedDeviceIds phone studentId isPremium goldBalance silverBalance";
const redisKey = (userId) => `${REDIS_CONFIG.PREFIXES.AUTH}user:${userId}`;

const l1Evict = () => {
    const drop = Math.ceil(L1_MAX * 0.2);
    let n = 0;
    for (const k of L1.keys()) {
        L1.delete(k);
        if (++n >= drop) break;
    }
};

export const invalidateAuthUserCache = (userId) => {
    const id = String(userId || "");
    if (!id) return;
    L1.delete(id);
    if (isRedisReady()) {
        redis.del(redisKey(id)).catch(() => {});
    }
};

export async function loadAuthUser(userId) {
    const id = String(userId || "");
    if (!id) return null;

    const now = Date.now();
    const l1Hit = L1.get(id);
    if (l1Hit && l1Hit.exp > now) return l1Hit.user;

    if (isRedisReady()) {
        try {
            const raw = await redis.get(redisKey(id));
            if (raw) {
                const user = JSON.parse(raw);
                const idStr = String(user._id || user.id || id);
                user.id = idStr;
                user._id = idStr;
                L1.set(id, { user, exp: now + TTL_SEC * 1000 });
                return user;
            }
        } catch (_) {
            /* Redis optional */
        }
    }

    const user = await User.findById(id).select(AUTH_USER_SELECT).lean();
    if (!user) return null;

    const idStr = String(user._id);
    user.id = idStr;
    user._id = idStr;

    if (L1.size >= L1_MAX) l1Evict();
    L1.set(id, { user, exp: now + TTL_SEC * 1000 });

    if (isRedisReady()) {
        redis.setex(redisKey(id), TTL_SEC, JSON.stringify(user)).catch(() => {});
    }

    return user;
}

// Sweep expired L1 entries every 2 minutes
setInterval(() => {
    const now = Date.now();
    for (const [k, v] of L1) {
        if (v.exp <= now) L1.delete(k);
    }
}, 120_000).unref();
