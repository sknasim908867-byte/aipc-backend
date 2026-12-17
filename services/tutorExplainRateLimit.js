/**
 * Per-user daily cap on cache-miss AI tutor calls (protects API quotas).
 * Set TUTOR_EXPLAIN_DAILY_AI_LIMIT>0 to enable hard daily AI ceiling. Unset or 0 = no limit.
 *
 * Free daily quota: first `freeTutorDailyLimit` fresh explanations per calendar day are
 * silver-free — value comes from SystemConfig + Redis cache (systemTutorConfig), not .env.
 */
import { getRedisClient, REDIS_CONFIG } from '../config/redis.js';
import { getTutorEconomyConfig } from './systemTutorConfig.js';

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
 * Consume one free daily explanation slot (silver-free tier).
 * @param {string} userId
 * @returns {Promise<{ free: boolean, remaining: number }>}
 */
export async function reserveFreeTutorSlot(userId) {
    const { freeTutorDailyLimit: freeDailyLimit } = await getTutorEconomyConfig();

    if (freeDailyLimit <= 0) return { free: false, remaining: 0 };

    const redis = getRedisClient('high_frequency');
    if (!redis || redis.status !== 'ready') {
        return { free: true, remaining: freeDailyLimit };
    }

    try {
        const key = freeKey(userId);
        const used = await redis.incr(key);
        if (used === 1) await redis.expire(key, 172800); // 48 h safety TTL
        if (used > freeDailyLimit) {
            await redis.decr(key);
            return { free: false, remaining: 0 };
        }
        return { free: true, remaining: Math.max(0, freeDailyLimit - used) };
    } catch (e) {
        console.warn('[tutorExplainRateLimit] free-slot reserve skipped:', e?.message || e);
        return { free: true, remaining: freeDailyLimit };
    }
}

/**
 * Undo one free-slot increment when no AI explanation was delivered (429, AI error, etc.).
 * @param {string} userId
 */
export async function releaseFreeTutorSlot(userId) {
    const { freeTutorDailyLimit: freeDailyLimit } = await getTutorEconomyConfig();
    if (freeDailyLimit <= 0) return;

    const redis = getRedisClient('high_frequency');
    if (!redis || redis.status !== 'ready') return;

    try {
        const key = freeKey(userId);
        const v = await redis.decr(key);
        if (v < 0) await redis.incr(key);
    } catch (e) {
        console.warn('[tutorExplainRateLimit] free-slot release skipped:', e?.message || e);
    }
}

/**
 * Return how many free explanation slots remain for today (read-only, no decrement).
 * @param {string} userId
 * @returns {Promise<number>}
 */
export async function getFreeTutorRemaining(userId) {
    const { freeTutorDailyLimit: freeDailyLimit } = await getTutorEconomyConfig();
    if (freeDailyLimit <= 0) return 0;

    const redis = getRedisClient('high_frequency');
    if (!redis || redis.status !== 'ready') return freeDailyLimit;

    try {
        const val = await redis.get(freeKey(userId));
        return Math.max(0, freeDailyLimit - (Number(val) || 0));
    } catch (e) {
        return freeDailyLimit;
    }
}
