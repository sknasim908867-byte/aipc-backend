/**
 * Per-user daily cap on cache-miss AI tutor calls (protects free-tier API quotas).
 * Set TUTOR_EXPLAIN_DAILY_AI_LIMIT>0 to enable. Unset or 0 = no limit.
 *
 * Free daily quota: first TUTOR_EXPLAIN_FREE_DAILY (default 10) fresh explanations
 * each calendar day are free (no silver charged). After that, 1 silver per explanation.
 */
import { getRedisClient, REDIS_CONFIG } from '../config/redis.js';

/** Number of free AI explanations a user gets per calendar day (silver-free). */
const FREE_DAILY_LIMIT = Math.max(0, Number(process.env.TUTOR_EXPLAIN_FREE_DAILY ?? 10));

function dailyLimitEnabled() {
    const n = Number(process.env.TUTOR_EXPLAIN_DAILY_AI_LIMIT);
    return Number.isFinite(n) && n > 0;
}

function limitValue() {
    return Math.min(5000, Math.max(1, Number(process.env.TUTOR_EXPLAIN_DAILY_AI_LIMIT) || 0));
}

function calendarDayKey() {
    const tz = process.env.TUTOR_RATE_LIMIT_TZ || 'Asia/Kolkata';
    return new Date().toLocaleDateString('en-CA', { timeZone: tz });
}

function redisKey(userId) {
    const day = calendarDayKey();
    return `${REDIS_CONFIG.KEY_PREFIX}${REDIS_CONFIG.PREFIXES.RATE_LIMIT}tutor:ai:${userId}:${day}`;
}

function freeKey(userId) {
    const day = calendarDayKey();
    return `${REDIS_CONFIG.KEY_PREFIX}${REDIS_CONFIG.PREFIXES.RATE_LIMIT}tutor:free:${userId}:${day}`;
}

/**
 * Reserve one AI explanation slot for today. Call only on cache miss.
 * @param {string} userId
 * @returns {Promise<{ ok: true } | { ok: false, limit: number }>}
 */
export async function reserveTutorAiSlot(userId) {
    if (!dailyLimitEnabled()) return { ok: true };

    const redis = getRedisClient('high_frequency');
    if (!redis || redis.status !== 'ready') return { ok: true };

    const max = limitValue();
    const key = redisKey(userId);

    try {
        const n = await redis.incr(key);
        if (n === 1) {
            await redis.expire(key, 172800);
        }
        if (n > max) {
            await redis.decr(key);
            return { ok: false, limit: max };
        }
        return { ok: true };
    } catch (e) {
        console.warn('[tutorExplainRateLimit] reserve skipped:', e?.message || e);
        return { ok: true };
    }
}

/**
 * Undo one reservation when the AI cascade fails (user should not lose quota on 503).
 * @param {string} userId
 */
export async function releaseTutorAiSlot(userId) {
    if (!dailyLimitEnabled()) return;

    const redis = getRedisClient('high_frequency');
    if (!redis || redis.status !== 'ready') return;

    try {
        const v = await redis.decr(redisKey(userId));
        if (v < 0) await redis.incr(redisKey(userId));
    } catch (e) {
        console.warn('[tutorExplainRateLimit] release skipped:', e?.message || e);
    }
}

/**
 * Consume one free daily explanation slot.
 * The first FREE_DAILY_LIMIT (default 10) fresh explanations per calendar day are
 * silver-free. Returns { free: true, remaining } when a free slot was reserved,
 * or { free: false, remaining: 0 } once the daily allowance is exhausted.
 * Falls back to { free: true } on Redis errors so users are never wrongly blocked.
 *
 * @param {string} userId
 * @returns {Promise<{ free: boolean, remaining: number }>}
 */
export async function reserveFreeTutorSlot(userId) {
    if (FREE_DAILY_LIMIT <= 0) return { free: false, remaining: 0 };

    const redis = getRedisClient('high_frequency');
    if (!redis || redis.status !== 'ready') {
        return { free: true, remaining: FREE_DAILY_LIMIT };
    }

    try {
        const key = freeKey(userId);
        const used = await redis.incr(key);
        if (used === 1) await redis.expire(key, 172800); // 48 h safety TTL
        if (used > FREE_DAILY_LIMIT) {
            await redis.decr(key);
            return { free: false, remaining: 0 };
        }
        return { free: true, remaining: Math.max(0, FREE_DAILY_LIMIT - used) };
    } catch (e) {
        console.warn('[tutorExplainRateLimit] free-slot reserve skipped:', e?.message || e);
        return { free: true, remaining: FREE_DAILY_LIMIT };
    }
}

/**
 * Return how many free explanation slots remain for today (read-only, no decrement).
 * @param {string} userId
 * @returns {Promise<number>}
 */
export async function getFreeTutorRemaining(userId) {
    if (FREE_DAILY_LIMIT <= 0) return 0;

    const redis = getRedisClient('high_frequency');
    if (!redis || redis.status !== 'ready') return FREE_DAILY_LIMIT;

    try {
        const val = await redis.get(freeKey(userId));
        return Math.max(0, FREE_DAILY_LIMIT - (Number(val) || 0));
    } catch (e) {
        return FREE_DAILY_LIMIT;
    }
}
