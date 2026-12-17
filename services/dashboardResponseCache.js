/**
 * Response-level Redis cache for high-traffic dashboard GETs (60s TTL).
 * Keys: cache:dashboard:study-journey:{userId}
 *       cache:dashboard:results:{userId}:{lang}
 */
import redis, { isRedisReady } from "../config/redis.js";

const TTL_SEC = Number(process.env.DASHBOARD_CACHE_TTL_SEC) || 60;

const RESULT_LANGS = ["hi", "bn", "ta", "te"];

export function studyJourneyDashboardKey(userId) {
    return `cache:dashboard:study-journey:${String(userId)}`;
}

export function resultsDashboardKey(userId, langCode) {
    return `cache:dashboard:results:${String(userId)}:${String(langCode || "hi")}`;
}

export async function getCachedStudyJourneyDashboard(userId) {
    if (!isRedisReady()) return null;
    try {
        const raw = await redis.get(studyJourneyDashboardKey(userId));
        if (!raw) return null;
        return JSON.parse(raw);
    } catch {
        return null;
    }
}

export async function setCachedStudyJourneyDashboard(userId, data) {
    if (!isRedisReady()) return;
    try {
        await redis.setex(
            studyJourneyDashboardKey(userId),
            TTL_SEC,
            JSON.stringify(data),
        );
    } catch {
        /* best-effort */
    }
}

export async function invalidateStudyJourneyDashboard(userId) {
    if (!isRedisReady()) return;
    try {
        await redis.del(studyJourneyDashboardKey(userId));
    } catch {
        /* best-effort */
    }
}

export async function getCachedResultsDashboard(userId, langCode) {
    if (!isRedisReady()) return null;
    try {
        const raw = await redis.get(resultsDashboardKey(userId, langCode));
        if (!raw) return null;
        return JSON.parse(raw);
    } catch {
        return null;
    }
}

export async function setCachedResultsDashboard(userId, langCode, payload) {
    if (!isRedisReady()) return;
    try {
        await redis.setex(
            resultsDashboardKey(userId, langCode),
            TTL_SEC,
            JSON.stringify(payload),
        );
    } catch {
        /* best-effort */
    }
}

/** Bust all language variants for this user (motivation quotes vary by lang). */
export async function invalidateResultsDashboard(userId) {
    if (!isRedisReady()) return;
    const id = String(userId);
    try {
        const keys = RESULT_LANGS.map((lang) => resultsDashboardKey(id, lang));
        if (keys.length) await redis.del(...keys);
    } catch {
        /* best-effort */
    }
}
